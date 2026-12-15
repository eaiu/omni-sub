import type { LangCode } from '@omni-sub/protocol';
import type { AsrCallbacks, AsrSession, AsrSessionConfig, IAsrProvider } from './types.js';
import { computePcm16Rms } from './wav-encoder.js';

/**
 * Converts an http(s) oMLX base URL to its ws(s) Realtime STT endpoint:
 * `ws://127.0.0.1:8000/v1/audio/transcriptions/realtime`
 */
export function buildOmlxRealtimeWsUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  const wsBase = normalized.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  return `${wsBase}/v1/audio/transcriptions/realtime`;
}

interface OmlxRealtimeServerEvent {
  type?: string;
  text?: string;
  delta?: string;
  transcript?: string;
  language?: string;
  detail?: string;
  error?: string | { message?: string };
}

/**
 * Zero-hop oMLX Realtime STT WebSocket provider.
 * Protocol verified against jundot/omlx `/v1/audio/transcriptions/realtime`:
 * 1. Connect WS
 * 2. Send JSON `{ type: "start", model, api_key?, language? }`
 * 3. Wait for `{ type: "ready" }`
 * 4. Stream 16 kHz mono Int16 PCM as binary frames
 * 5. Send `{ type: "stop" }` on shutdown
 */
export class OmlxRealtimeWsProvider implements IAsrProvider {
  readonly id = 'omlx-realtime-ws' as const;
  readonly displayName = 'oMLX Realtime WebSocket (16kHz PCM16)';
  readonly supportsCodeSwitching = true;

  async startSession(config: AsrSessionConfig, callbacks: AsrCallbacks): Promise<AsrSession> {
    const wsUrl = buildOmlxRealtimeWsUrl(config.baseUrl);
    let ws: WebSocket | null = null;
    let isReady = false;
    let stopped = false;
    let cueSeq = 0;
    let activeCueId = `omlx-ws-${++cueSeq}`;
    let activeCueStartMs = 0;
    let latestVideoTimeMs = 0;
    let partialBuffer = '';
    const pendingFrames: ArrayBuffer[] = [];
    const MAX_PENDING_FRAMES = 40;

    const mapLang = (raw?: string): LangCode => {
      if (!raw) return config.languageHint;
      const lower = raw.toLowerCase();
      if (lower.startsWith('zh') || lower.includes('chinese')) return 'zh';
      if (lower.startsWith('en') || lower.includes('english')) return 'en';
      return config.languageHint;
    };

    const connect = (): Promise<void> =>
      new Promise((resolve, reject) => {
        let settled = false;
        const socket = new WebSocket(wsUrl);
        socket.binaryType = 'arraybuffer';
        ws = socket;

        const handshakeTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            socket.close();
            reject(new Error(`oMLX Realtime STT 握手超时 (${wsUrl})`));
          }
        }, 8000);

        socket.onopen = () => {
          const startMsg: Record<string, unknown> = {
            type: 'start',
            model: config.model
          };
          if (config.apiKey?.trim()) {
            startMsg.api_key = config.apiKey.trim();
          }
          if (config.languageHint === 'en' || config.languageHint === 'zh') {
            startMsg.language = config.languageHint;
          }
          socket.send(JSON.stringify(startMsg));
        };

        socket.onmessage = (ev) => {
          if (typeof ev.data !== 'string') return;
          let msg: OmlxRealtimeServerEvent;
          try {
            msg = JSON.parse(ev.data) as OmlxRealtimeServerEvent;
          } catch {
            return;
          }

          if (msg.type === 'ready') {
            isReady = true;
            clearTimeout(handshakeTimer);
            // Flush buffered PCM frames captured during handshake
            while (pendingFrames.length > 0 && socket.readyState === WebSocket.OPEN) {
              socket.send(pendingFrames.shift()!);
            }
            if (!settled) {
              settled = true;
              resolve();
            }
            return;
          }

          if (msg.type === 'error') {
            const detail =
              msg.detail ??
              (typeof msg.error === 'string' ? msg.error : msg.error?.message) ??
              'Unknown oMLX realtime STT error';
            const err = new Error(`oMLX Realtime STT 错误: ${detail}`);
            if (!settled) {
              clearTimeout(handshakeTimer);
              settled = true;
              reject(err);
            } else {
              callbacks.onError(err, false);
            }
            return;
          }

          // Handle streaming delta / partial variants across oMLX versions
          if (
            msg.type === 'transcript.delta' ||
            msg.type === 'partial' ||
            msg.type === 'interim'
          ) {
            const text = (msg.text ?? msg.transcript ?? '').trim();
            const delta = msg.delta ?? '';
            if (text) {
              partialBuffer = text;
            } else if (delta) {
              partialBuffer = `${partialBuffer}${delta}`;
            }
            const clean = partialBuffer.trim();
            if (clean) {
              if (activeCueStartMs === 0) activeCueStartMs = latestVideoTimeMs;
              callbacks.onPartial(activeCueId, clean, mapLang(msg.language), activeCueStartMs);
            }
            return;
          }

          // Handle finalized utterance variants
          if (
            msg.type === 'transcript.done' ||
            msg.type === 'transcript.final' ||
            msg.type === 'final' ||
            msg.type === 'done'
          ) {
            const finalText = (msg.text ?? msg.transcript ?? partialBuffer).trim();
            if (finalText) {
              const startMs = activeCueStartMs || Math.max(0, latestVideoTimeMs - 1500);
              const endMs = Math.max(startMs + 500, latestVideoTimeMs);
              callbacks.onFinal(activeCueId, finalText, mapLang(msg.language), startMs, endMs);
            }
            partialBuffer = '';
            activeCueId = `omlx-ws-${++cueSeq}`;
            activeCueStartMs = 0;
          }
        };

        socket.onerror = () => {
          if (!settled) {
            clearTimeout(handshakeTimer);
            settled = true;
            reject(
              new Error(
                `无法连接 oMLX Realtime STT (${wsUrl})，请确认 oMLX 已运行并安装了 audio 扩展。`
              )
            );
          } else if (!stopped) {
            callbacks.onError(new Error('oMLX Realtime WebSocket 连接异常中断'), false);
          }
        };

        socket.onclose = () => {
          isReady = false;
          if (!settled) {
            clearTimeout(handshakeTimer);
            settled = true;
            reject(new Error(`oMLX Realtime STT 连接在就绪前关闭 (${wsUrl})`));
          } else if (!stopped) {
            callbacks.onError(new Error('oMLX Realtime WebSocket 已断开'), true);
          }
        };
      });

    await connect();

    return {
      pushPcm16(pcm16: Int16Array, videoTimeMs: number): void {
        if (stopped) return;
        latestVideoTimeMs = videoTimeMs;

        const rms = computePcm16Rms(pcm16);
        const isSpeech = rms >= config.vadRmsThreshold;
        callbacks.onAudioLevel?.(rms, isSpeech);
        if (isSpeech && activeCueStartMs === 0) {
          activeCueStartMs = videoTimeMs;
        }

        // Copy into exact-sized ArrayBuffer before sending
        const exactBuf = pcm16.buffer.slice(
          pcm16.byteOffset,
          pcm16.byteOffset + pcm16.byteLength
        ) as ArrayBuffer;

        if (isReady && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(exactBuf);
        } else if (pendingFrames.length < MAX_PENDING_FRAMES) {
          pendingFrames.push(exactBuf);
        }
      },

      async flush(): Promise<void> {
        if (partialBuffer.trim()) {
          const startMs = activeCueStartMs || Math.max(0, latestVideoTimeMs - 1000);
          callbacks.onFinal(
            activeCueId,
            partialBuffer.trim(),
            config.languageHint,
            startMs,
            Math.max(startMs + 500, latestVideoTimeMs)
          );
          partialBuffer = '';
          activeCueId = `omlx-ws-${++cueSeq}`;
          activeCueStartMs = 0;
        }
      },

      async stop(): Promise<void> {
        stopped = true;
        pendingFrames.length = 0;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'stop' }));
          } catch {
            // ignore send failure on shutdown
          }
          // Brief grace period for final transcript.done, then close
          await new Promise((r) => setTimeout(r, 120));
          ws.close();
        }
        ws = null;
      }
    };
  }
}
