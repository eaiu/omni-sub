import type { LangCode } from '@omni-sub/protocol';
import type { AsrCallbacks, AsrSession, AsrSessionConfig, IAsrProvider } from './types.js';

interface ChromeSpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  onresult: ((ev: SpeechRecognitionResultEventLike) => void) | null;
  onerror: ((ev: { error?: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(audioTrack?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}

interface SpeechRecognitionResultEventLike {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0?: { transcript?: string };
  }>;
}

type SpeechRecognitionCtor = new () => ChromeSpeechRecognitionLike;

/**
 * Zero-server fallback ASR using Chrome 139+ on-device SpeechRecognition
 * (`processLocally = true` + `start(MediaStreamTrack)`).
 */
export class ChromeLocalSpeechProvider implements IAsrProvider {
  readonly id = 'chrome-local-speech' as const;
  readonly displayName = 'Chrome 139+ 端侧语音识别 (零后端兜底)';
  readonly supportsCodeSwitching = false;

  static isSupported(): boolean {
    const g = globalThis as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return Boolean(g.SpeechRecognition || g.webkitSpeechRecognition);
  }

  async startSession(config: AsrSessionConfig, callbacks: AsrCallbacks): Promise<AsrSession> {
    const g = globalThis as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const Ctor = g.SpeechRecognition || g.webkitSpeechRecognition;
    if (!Ctor) {
      throw new Error('当前浏览器不支持 Web SpeechRecognition API');
    }

    let stopped = false;
    let cueSeq = 0;
    let activeCueId = `chrome-asr-${++cueSeq}`;
    let latestVideoTimeMs = 0;
    let recognition: ChromeSpeechRecognitionLike | null = null;

    const targetLangTag = config.languageHint === 'zh' ? 'zh-CN' : 'en-US';
    const reportedLang: LangCode = config.languageHint === 'zh' ? 'zh' : 'en';

    const spawn = (): void => {
      if (stopped) return;
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = targetLangTag;
      if ('processLocally' in rec) {
        rec.processLocally = true;
      }

      rec.onresult = (ev) => {
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const res = ev.results[i];
          const text = res?.[0]?.transcript?.trim() ?? '';
          if (!text) continue;
          if (res?.isFinal) {
            const startMs = Math.max(0, latestVideoTimeMs - 1500);
            callbacks.onFinal(
              activeCueId,
              text,
              reportedLang,
              startMs,
              Math.max(startMs + 500, latestVideoTimeMs)
            );
            activeCueId = `chrome-asr-${++cueSeq}`;
          } else {
            callbacks.onPartial(activeCueId, text, reportedLang, latestVideoTimeMs);
          }
        }
      };

      rec.onerror = (ev) => {
        if (stopped) return;
        const code = ev.error ?? 'unknown';
        if (code === 'no-speech' || code === 'aborted') return;
        callbacks.onError(new Error(`Chrome 端侧语音识别异常: ${code}`), false);
      };

      rec.onend = () => {
        // Chrome SpeechRecognition periodically ends long sessions; auto-restart seamlessly
        if (!stopped) {
          setTimeout(() => spawn(), 200);
        }
      };

      recognition = rec;
      if (config.audioTrack && config.audioTrack.readyState === 'live') {
        rec.start(config.audioTrack);
      } else {
        rec.start();
      }
    };

    spawn();

    return {
      pushPcm16(_pcm16: Int16Array, videoTimeMs: number): void {
        latestVideoTimeMs = videoTimeMs;
      },
      async flush(): Promise<void> {
        // Handled natively by SpeechRecognition
      },
      async stop(): Promise<void> {
        stopped = true;
        try {
          recognition?.abort();
        } catch {
          // ignore
        }
        recognition = null;
      }
    };
  }
}
