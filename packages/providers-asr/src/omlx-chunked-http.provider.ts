import type { LangCode } from '@omni-sub/protocol';
import type { AsrCallbacks, AsrSession, AsrSessionConfig, IAsrProvider } from './types.js';
import { encodePcm16ToWav, VadChunker, type VadChunk } from './wav-encoder.js';

/**
 * VAD-Chunked HTTP STT provider targeting OpenAI-compatible `POST /v1/audio/transcriptions`
 * (fully supported by oMLX with Qwen3-ASR / Whisper, including `prompt` vocabulary biasing).
 */
export class OmlxChunkedHttpProvider implements IAsrProvider {
  readonly id = 'omlx-chunked-http' as const;
  readonly displayName = 'oMLX VAD 分片 HTTP (支持热词 prompt 偏置)';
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
    let inFlight = Promise.resolve();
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

    const submitChunk = (chunk: VadChunk): void => {
      const cueId = `omlx-http-${++cueSeq}`;
      const wavBytes = encodePcm16ToWav(chunk.pcmChunks, config.sampleRate);

      inFlight = inFlight.then(async () => {
        if (stopped) return;
        try {
          const form = new FormData();
          const wavBlob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
          form.append('file', wavBlob, `${cueId}.wav`);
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
          if (text) {
            const lang: LangCode = json.language?.toLowerCase().startsWith('zh')
              ? 'zh'
              : json.language?.toLowerCase().startsWith('en')
                ? 'en'
                : config.languageHint;
            callbacks.onFinal(cueId, text, lang, chunk.startMs, chunk.endMs);
          }
        } catch (err) {
          if (abortController.signal.aborted || stopped) return;
          callbacks.onError(
            err instanceof Error ? err : new Error(`oMLX HTTP STT 失败: ${String(err)}`),
            false
          );
        }
      });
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
        await inFlight;
      },

      async stop(): Promise<void> {
        stopped = true;
        abortController.abort();
        chunker.reset();
      }
    };
  }
}
