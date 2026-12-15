import type { LangCode } from '@omni-sub/protocol';
import type { AsrCallbacks, AsrSession, AsrSessionConfig, IAsrProvider } from './types.js';
import {
  cleanAsrText,
  extractCompletedSentences,
  splitBatchIntoSubtitleSegments
} from './sentence-segmenter.js';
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
 * Zero-hop oMLX Realtime STT WebSocket provider with client-side incremental sentence segmentation
 * and silence/stall auto-commit.
 *
 * Protocol verified against jundot/omlx `/v1/audio/transcriptions/realtime`:
 * 1. Connect WS
 * 2. Send JSON `{ type: "start", model, api_key?, language? }`
 * 3. Wait for `{ type: "ready" }`
 * 4. Stream 16 kHz mono Int16 PCM as binary frames
 * 5. Send `{ type: "stop" }` on shutdown
 *
 * Because oMLX streams continuous `transcript.delta` events without emitting per-sentence
 * `transcript.done`, this provider incrementally splits completed sentences on `.!?。！？`,
 * soft-splits long clauses, and commits trailing text after brief pauses so every sentence
 * enters the translation pipeline immediately.
 */
export class OmlxRealtimeWsProvider implements IAsrProvider {
  readonly id = 'omlx-realtime-ws' as const;
  readonly displayName = 'oMLX Realtime WebSocket (16kHz PCM16 流式)';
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
    let lastDetectedLang: LangCode = config.languageHint;

    // Track full cumulative server stream (for servers sending full text) & uncommitted tail
    let lastCumulativeRaw = '';
    let uncommittedText = '';
    let trailingSilenceMs = 0;
    let stallCommitTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let isReconnecting = false;
    const MAX_RECONNECT_ATTEMPTS = 5;
    const RECONNECT_DELAYS_MS = [500, 1000, 2000, 3000, 4000];

    const pendingFrames: ArrayBuffer[] = [];
    const MAX_PENDING_FRAMES = 40;

    const mapLang = (raw?: string): LangCode => {
      if (!raw) return config.languageHint;
      const lower = raw.toLowerCase();
      if (lower.startsWith('zh') || lower.includes('chinese')) return 'zh';
      if (lower.startsWith('en') || lower.includes('english')) return 'en';
      return config.languageHint;
    };

    const clearStallTimer = (): void => {
      if (stallCommitTimer) {
        clearTimeout(stallCommitTimer);
        stallCommitTimer = null;
      }
    };

    const clearReconnectTimer = (): void => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const commitSegment = (segmentText: string, lang: LangCode): void => {
      const clean = cleanAsrText(segmentText);
      if (!clean) return;
      const startMs = activeCueStartMs || Math.max(0, latestVideoTimeMs - 1500);
      const endMs = Math.max(startMs + 500, latestVideoTimeMs);
      callbacks.onFinal(activeCueId, clean, lang, startMs, endMs);
      activeCueId = `omlx-ws-${++cueSeq}`;
      activeCueStartMs = latestVideoTimeMs;
    };

    const commitUncommittedTail = (): void => {
      clearStallTimer();
      const tail = cleanAsrText(uncommittedText);
      uncommittedText = '';
      if (!tail) return;
      const segments = splitBatchIntoSubtitleSegments(tail);
      for (const seg of segments) {
        commitSegment(seg, lastDetectedLang);
      }
      activeCueStartMs = 0;
    };

    const armStallCommitTimer = (): void => {
      clearStallTimer();
      if (!uncommittedText.trim() || stopped) return;
      const stallMs = Math.max(1000, Math.min(2200, config.vadSilenceMs * 3));
      stallCommitTimer = setTimeout(() => {
        if (!stopped && uncommittedText.trim()) {
          commitUncommittedTail();
        }
      }, stallMs);
    };

    const processIncomingUncommitted = (lang: LangCode): void => {
      lastDetectedLang = lang;
      const { committed, remainder } = extractCompletedSentences(uncommittedText);
      if (committed.length > 0) {
        for (const sentence of committed) {
          commitSegment(sentence, lang);
        }
        uncommittedText = remainder;
      }

      const cleanRem = cleanAsrText(uncommittedText);
      if (cleanRem) {
        if (activeCueStartMs === 0) activeCueStartMs = latestVideoTimeMs;
        callbacks.onPartial(activeCueId, cleanRem, lang, activeCueStartMs);
        armStallCommitTimer();
      } else {
        clearStallTimer();
      }
    };

    const scheduleReconnect = (): void => {
      if (stopped || isReconnecting) return;
      if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        callbacks.onError(
          new Error(`oMLX Realtime WebSocket 连续重连 ${MAX_RECONNECT_ATTEMPTS} 次失败，请检查服务状态`),
          true
        );
        return;
      }
      isReconnecting = true;
      reconnectAttempts += 1;
      const delayMs = RECONNECT_DELAYS_MS[Math.min(reconnectAttempts - 1, RECONNECT_DELAYS_MS.length - 1)]!;
      callbacks.onError(
        new Error(`oMLX Realtime WebSocket 断开，正在自动重连 (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`),
        false
      );

      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (stopped) return;
        connect()
          .then(() => {
            isReconnecting = false;
            reconnectAttempts = 0;
          })
          .catch(() => {
            isReconnecting = false;
            if (!stopped) {
              scheduleReconnect();
            }
          });
      }, delayMs);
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
            reconnectAttempts = 0;
            clearTimeout(handshakeTimer);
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
            const lang = mapLang(msg.language);
            const rawDelta = msg.delta ?? '';
            const rawFull = (msg.text ?? msg.transcript ?? '').trim();

            if (rawDelta) {
              uncommittedText = `${uncommittedText}${rawDelta}`;
            } else if (rawFull) {
              // Handle servers emitting cumulative text vs per-segment text
              if (lastCumulativeRaw && rawFull.startsWith(lastCumulativeRaw)) {
                const newlyAdded = rawFull.slice(lastCumulativeRaw.length);
                uncommittedText = `${uncommittedText}${newlyAdded}`;
              } else if (rawFull !== lastCumulativeRaw) {
                uncommittedText = rawFull;
              }
              lastCumulativeRaw = rawFull;
            }

            processIncomingUncommitted(lang);
            return;
          }

          // Handle finalized utterance variants
          if (
            msg.type === 'transcript.done' ||
            msg.type === 'transcript.final' ||
            msg.type === 'final' ||
            msg.type === 'done'
          ) {
            clearStallTimer();
            const lang = mapLang(msg.language);
            const rawDone = (msg.text ?? msg.transcript ?? '').trim();
            let toCommit = uncommittedText;

            if (rawDone) {
              if (lastCumulativeRaw && rawDone.startsWith(lastCumulativeRaw)) {
                toCommit = `${uncommittedText}${rawDone.slice(lastCumulativeRaw.length)}`;
              } else if (!lastCumulativeRaw && !uncommittedText) {
                toCommit = rawDone;
              } else if (rawDone.length > 0 && !uncommittedText) {
                toCommit = rawDone;
              }
            }

            uncommittedText = '';
            lastCumulativeRaw = '';
            const segments = splitBatchIntoSubtitleSegments(toCommit);
            for (const seg of segments) {
              commitSegment(seg, lang);
            }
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
          clearStallTimer();
          if (!settled) {
            clearTimeout(handshakeTimer);
            settled = true;
            reject(new Error(`oMLX Realtime STT 连接在就绪前关闭 (${wsUrl})`));
          } else if (!stopped && ws === socket) {
            // Preserve any partial utterance before reconnecting on a fresh server session
            commitUncommittedTail();
            lastCumulativeRaw = '';
            scheduleReconnect();
          }
        };
      });

    await connect();

    return {
      pushPcm16(pcm16: Int16Array, videoTimeMs: number): void {
        if (stopped) return;
        latestVideoTimeMs = videoTimeMs;

        const frameDurationMs = (pcm16.length / (config.sampleRate || 16000)) * 1000;
        const rms = computePcm16Rms(pcm16);
        const isSpeech = rms >= config.vadRmsThreshold;
        callbacks.onAudioLevel?.(rms, isSpeech);

        if (isSpeech) {
          trailingSilenceMs = 0;
          if (activeCueStartMs === 0) {
            activeCueStartMs = videoTimeMs;
          }
        } else if (uncommittedText.trim()) {
          trailingSilenceMs += frameDurationMs;
          const silenceLimit = Math.max(650, config.vadSilenceMs);
          if (trailingSilenceMs >= silenceLimit) {
            trailingSilenceMs = 0;
            commitUncommittedTail();
          }
        }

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
        commitUncommittedTail();
      },

      async stop(): Promise<void> {
        stopped = true;
        clearStallTimer();
        clearReconnectTimer();
        pendingFrames.length = 0;
        const currentWs = ws;
        ws = null;
        if (currentWs && currentWs.readyState === WebSocket.OPEN) {
          try {
            currentWs.send(JSON.stringify({ type: 'stop' }));
          } catch {
            // ignore send failure on shutdown
          }
          await new Promise((r) => setTimeout(r, 120));
          currentWs.close();
        } else if (currentWs && currentWs.readyState === WebSocket.CONNECTING) {
          currentWs.close();
        }
      }
    };
  }
}
