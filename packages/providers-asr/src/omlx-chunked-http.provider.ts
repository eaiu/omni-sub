import type { LangCode } from '@omni-sub/protocol';
import type { AsrCallbacks, AsrSession, AsrSessionConfig, IAsrProvider } from './types.js';
import {
  deduplicateBoundaryOverlap,
  splitBatchIntoSubtitleSegments
} from './sentence-segmenter.js';
import { encodePcm16ToWav, VadChunker, type VadChunk } from './wav-encoder.js';

function isRetryableAsrError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof DOMException && err.name === 'AbortError') return false;
  if (/abort/i.test(msg)) return false;
  if (/memory ceiling|out of memory|insufficient memory|oom/i.test(msg)) return false;
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    return status === 408 || status === 429 || status >= 500;
  }
  return true;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * VAD-Chunked HTTP STT provider targeting OpenAI-compatible `POST /v1/audio/transcriptions`
 * (fully supported by oMLX with Qwen3-ASR / Whisper / Parakeet, including `prompt` vocabulary biasing).
 *
 * Features:
 * - Adaptive VAD with soft breath-dip splitting and guaranteed hard maxChunkMs segmentation.
 * - Acoustic overlap + boundary text deduplication so hard cuts never chop or double words.
 * - Up to 2 concurrent pipelined transcription requests with strictly ordered cue emission.
 * - Bounded exponential backoff retry on transient HTTP 5xx/network glitches.
 */
export class OmlxChunkedHttpProvider implements IAsrProvider {
  readonly id = 'omlx-chunked-http' as const;
  readonly displayName = 'oMLX VAD 智能分片 HTTP（推荐：硬断句 + 热词偏置）';
  readonly supportsCodeSwitching = true;

  async startSession(config: AsrSessionConfig, callbacks: AsrCallbacks): Promise<AsrSession> {
    const endpoint = `${config.baseUrl.trim().replace(/\/+$/, '')}/v1/audio/transcriptions`;
    const chunker = new VadChunker({
      sampleRate: config.sampleRate,
      rmsThreshold: config.vadRmsThreshold,
      silenceMs: config.vadSilenceMs,
      maxChunkMs: config.maxChunkMs
    });

    let stopped = false;
    let cueSeq = 0;
    let latestVideoTimeMs = 0;
    let lastCommittedText = '';
    let emitChain = Promise.resolve();
    let activeRequests = 0;
    const MAX_CONCURRENT_REQUESTS = 2;
    const queuedChunks: VadChunk[] = [];
    const abortController = new AbortController();

    const buildPromptBias = (): string | undefined => {
      if (!config.hotwords || config.hotwords.length === 0) return undefined;
      const list = config.hotwords
        .map((w) => w.trim())
        .filter(Boolean)
        .slice(0, 40);
      if (list.length === 0) return undefined;
      return `Vocabulary: ${list.join(', ')}.`;
    };

    const transcribeChunkOnce = async (
      chunkId: string,
      wavBytes: Uint8Array
    ): Promise<{ text: string; lang: LangCode } | null> => {
      const form = new FormData();
      const wavBlob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
      form.append('file', wavBlob, `${chunkId}.wav`);
      form.append('model', config.model);
      form.append('response_format', 'json');
      if (config.languageHint === 'en' || config.languageHint === 'zh') {
        form.append('language', config.languageHint);
      }
      const biasPrompt = buildPromptBias();
      if (biasPrompt) {
        form.append('prompt', biasPrompt);
      }

      const headers: Record<string, string> = {};
      if (config.apiKey?.trim()) {
        headers['Authorization'] = `Bearer ${config.apiKey.trim()}`;
      }

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal: abortController.signal
      });

      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}: ${body.slice(0, 180)}`);
      }

      const json = (await resp.json()) as { text?: string; language?: string };
      const text = (json.text ?? '').trim();
      if (!text) return null;

      const lang: LangCode = json.language?.toLowerCase().startsWith('zh')
        ? 'zh'
        : json.language?.toLowerCase().startsWith('en')
          ? 'en'
          : config.languageHint;
      return { text, lang };
    };

    const transcribeChunk = async (
      chunkId: string,
      chunk: VadChunk
    ): Promise<{ text: string; lang: LangCode } | null> => {
      const wavBytes = encodePcm16ToWav(chunk.pcmChunks, config.sampleRate);
      let lastErr: unknown;
      for (let attempt = 0; attempt <= 2; attempt++) {
        if (stopped || abortController.signal.aborted) return null;
        try {
          return await transcribeChunkOnce(chunkId, wavBytes);
        } catch (err) {
          lastErr = err;
          if (attempt >= 2 || !isRetryableAsrError(err) || stopped || abortController.signal.aborted) {
            throw err;
          }
          await sleepAbortable(250 * 2 ** attempt, abortController.signal);
        }
      }
      throw lastErr;
    };

    const pumpQueue = (): void => {
      while (!stopped && activeRequests < MAX_CONCURRENT_REQUESTS && queuedChunks.length > 0) {
        const chunk = queuedChunks.shift()!;
        const chunkBaseId = `omlx-http-${++cueSeq}`;
        activeRequests += 1;

        // Kick off HTTP request immediately (up to 2 in-flight), but serialize emission order
        const reqPromise = transcribeChunk(chunkBaseId, chunk)
          .catch((err) => {
            if (!abortController.signal.aborted && !stopped) {
              callbacks.onError(
                err instanceof Error ? err : new Error(`oMLX HTTP STT 失败: ${String(err)}`),
                false
              );
            }
            return null;
          })
          .finally(() => {
            activeRequests = Math.max(0, activeRequests - 1);
            pumpQueue();
          });

        emitChain = emitChain.then(async () => {
          const result = await reqPromise;
          if (stopped || !result) return;

          const dedupedText = lastCommittedText
            ? deduplicateBoundaryOverlap(lastCommittedText, result.text)
            : result.text;
          if (!dedupedText) return;

          const segments = splitBatchIntoSubtitleSegments(dedupedText);
          if (segments.length === 0) return;

          const totalSpan = Math.max(500, chunk.endMs - chunk.startMs);
          const sliceMs = Math.round(totalSpan / segments.length);
          segments.forEach((seg, idx) => {
            const segId = segments.length === 1 ? chunkBaseId : `${chunkBaseId}-${idx + 1}`;
            const segStart = chunk.startMs + idx * sliceMs;
            const segEnd =
              idx === segments.length - 1 ? chunk.endMs : segStart + Math.max(400, sliceMs);
            lastCommittedText = seg;
            callbacks.onFinal(segId, seg, result.lang, segStart, segEnd);
          });
        });
      }
    };

    const submitChunk = (chunk: VadChunk): void => {
      // Drop oldest unstarted audio chunk if local ASR ever falls behind live speech
      if (queuedChunks.length >= 3) {
        queuedChunks.shift();
      }
      queuedChunks.push(chunk);
      pumpQueue();
    };

    return {
      pushPcm16(pcm16: Int16Array, videoTimeMs: number): void {
        if (stopped) return;
        latestVideoTimeMs = videoTimeMs;
        const { rms, isSpeech, committed } = chunker.push(pcm16, videoTimeMs);
        callbacks.onAudioLevel?.(rms, isSpeech);
        if (committed) {
          submitChunk(committed);
        }
      },

      async flush(): Promise<void> {
        const trailing = chunker.flush(latestVideoTimeMs);
        if (trailing) submitChunk(trailing);
        while (queuedChunks.length > 0 || activeRequests > 0) {
          await new Promise((r) => setTimeout(r, 15));
        }
        await emitChain;
      },

      async stop(): Promise<void> {
        stopped = true;
        queuedChunks.length = 0;
        lastCommittedText = '';
        emitChain = Promise.resolve();
        abortController.abort();
        chunker.reset();
      }
    };
  }
}
