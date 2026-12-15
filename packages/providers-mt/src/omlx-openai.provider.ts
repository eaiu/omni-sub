import type {
  DiscoveredModel,
  EndpointConfig,
  HealthCheckResult,
  PromptPresetId
} from '@omni-sub/protocol';
import {
  buildPromptPayload,
  cleanTranslatedOutput,
  type TranslationInvokeContext
} from '@omni-sub/core';
import { classifyDiscoveredModel } from './model-classifier.js';
import type { ITranslationProvider } from './types.js';

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (apiKey?.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export async function fetchOmlxModels(endpoint: EndpointConfig): Promise<DiscoveredModel[]> {
  const url = `${normalizeBaseUrl(endpoint.baseUrl)}/v1/models`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: buildAuthHeaders(endpoint.apiKey),
    signal: AbortSignal.timeout(Math.min(endpoint.timeoutMs, 8000))
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`GET /v1/models 失败 (HTTP ${resp.status}): ${body.slice(0, 160)}`);
  }

  const json = (await resp.json()) as {
    data?: Array<{ id?: string; owned_by?: string }>;
  };
  const items = Array.isArray(json.data) ? json.data : [];
  return items
    .filter((m): m is { id: string; owned_by?: string } => typeof m.id === 'string' && m.id.length > 0)
    .map((m) => classifyDiscoveredModel(m.id, m.owned_by));
}

export async function healthCheckOmlx(endpoint: EndpointConfig): Promise<HealthCheckResult> {
  const t0 = performance.now();
  try {
    const models = await fetchOmlxModels(endpoint);
    return {
      ok: true,
      baseUrl: normalizeBaseUrl(endpoint.baseUrl),
      latencyMs: Math.round(performance.now() - t0),
      modelCount: models.length
    };
  } catch (err) {
    return {
      ok: false,
      baseUrl: normalizeBaseUrl(endpoint.baseUrl),
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export interface OmlxMtProviderConfig {
  id?: string;
  tier?: 'fast' | 'quality';
  endpoint: EndpointConfig;
  model: string;
  preset: PromptPresetId;
  customPromptTemplate?: string;
  temperature?: number;
  enableStreaming?: boolean;
}

/**
 * OpenAI-compatible SSE streaming translation provider tailored for oMLX / mlx_lm.server /
 * Ollama / llama.cpp / cloud APIs.
 */
export class OmlxOpenAiCompatProvider implements ITranslationProvider {
  readonly id: string;
  readonly displayName: string;
  readonly tier: 'fast' | 'quality';
  readonly supportsStreaming: boolean;
  readonly supportsBatch = true;

  constructor(private readonly cfg: OmlxMtProviderConfig) {
    this.id = cfg.id ?? `omlx:${cfg.model}`;
    this.displayName = `oMLX (${cfg.model})`;
    this.tier = cfg.tier ?? 'quality';
    this.supportsStreaming = cfg.enableStreaming ?? true;
  }

  async translateStream(
    text: string,
    ctx: TranslationInvokeContext,
    onDelta: (partial: string) => void,
    signal?: AbortSignal
  ): Promise<string> {
    const url = `${normalizeBaseUrl(this.cfg.endpoint.baseUrl)}/v1/chat/completions`;
    const payload = buildPromptPayload({
      preset: this.cfg.preset,
      customTemplate: this.cfg.customPromptTemplate,
      sourceText: text,
      sourceLang: ctx.sourceLang,
      targetLang: ctx.targetLang,
      history: ctx.history,
      glossary: ctx.glossary,
      domainHint: ctx.domainHint
    });

    const stream = this.supportsStreaming;
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages: payload.messages,
      temperature: this.cfg.temperature ?? (this.cfg.preset === 'hy-mt3' ? 0.3 : 0.2),
      max_tokens: payload.maxTokens,
      stream
    };

    // Explicitly suppress reasoning/thinking tokens on Qwen3-class reasoning models
    if (payload.disableThinking && this.cfg.preset === 'qwen-no-think') {
      body.chat_template_kwargs = { enable_thinking: false };
    }

    const timeoutSignal = AbortSignal.timeout(this.cfg.endpoint.timeoutMs);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    const resp = await fetch(url, {
      method: 'POST',
      headers: buildAuthHeaders(this.cfg.endpoint.apiKey),
      body: JSON.stringify(body),
      signal: combinedSignal
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`oMLX 翻译请求失败 (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
    }

    const contentType = resp.headers.get('content-type') ?? '';
    if (!stream || !resp.body || !contentType.includes('text/event-stream')) {
      const json = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = cleanTranslatedOutput(json.choices?.[0]?.message?.content ?? '');
      if (content) onDelta(content);
      return content;
    }

    return this.consumeSseStream(resp.body, onDelta, combinedSignal);
  }

  /**
   * Concurrent batch translation taking advantage of oMLX continuous batching (up to 4 in flight).
   */
  async translateBatch(
    items: Array<{ id: string; text: string }>,
    ctx: TranslationInvokeContext,
    signal?: AbortSignal
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const concurrency = 4;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < items.length) {
        if (signal?.aborted) return;
        const idx = cursor++;
        const item = items[idx]!;
        const translated = await this.translateStream(item.text, ctx, () => {}, signal);
        out[item.id] = translated;
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
    );
    return out;
  }

  private async consumeSseStream(
    body: ReadableStream<Uint8Array>,
    onDelta: (partial: string) => void,
    signal: AbortSignal
  ): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulated = '';

    try {
      while (true) {
        if (signal.aborted) break;
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            return cleanTranslatedOutput(accumulated);
          }
          try {
            const parsed = JSON.parse(data) as {
              choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
            };
            const piece =
              parsed.choices?.[0]?.delta?.content ??
              parsed.choices?.[0]?.message?.content ??
              '';
            if (piece) {
              accumulated += piece;
              const cleaned = cleanTranslatedOutput(accumulated);
              if (cleaned) onDelta(cleaned);
            }
          } catch {
            // Ignore malformed SSE keep-alive/comment frames
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return cleanTranslatedOutput(accumulated);
  }
}
