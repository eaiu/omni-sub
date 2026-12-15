import type { AsrEngineId, LangCode } from '@omni-sub/protocol';

export interface AsrSessionConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  languageHint: LangCode;
  sampleRate: 16000;
  hotwords?: string[];
  vadRmsThreshold: number;
  vadSilenceMs: number;
  maxChunkMs: number;
  /** Optional raw MediaStreamTrack for browser-native SpeechRecognition.start(audioTrack) */
  audioTrack?: MediaStreamTrack;
}

export interface AsrCallbacks {
  onPartial: (cueId: string, text: string, lang: LangCode, timestampMs: number) => void;
  onFinal: (
    cueId: string,
    text: string,
    lang: LangCode,
    startMs: number,
    endMs: number
  ) => void;
  onError: (err: Error, fatal: boolean) => void;
  onAudioLevel?: (rms: number, isSpeech: boolean) => void;
}

export interface AsrSession {
  pushPcm16(pcm16: Int16Array, videoTimeMs: number): void;
  flush(): Promise<void>;
  stop(): Promise<void>;
}

export interface IAsrProvider {
  readonly id: AsrEngineId;
  readonly displayName: string;
  readonly supportsCodeSwitching: boolean;
  startSession(config: AsrSessionConfig, callbacks: AsrCallbacks): Promise<AsrSession>;
}

export class AsrProviderRegistry {
  private readonly providers = new Map<AsrEngineId, IAsrProvider>();

  register(provider: IAsrProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id: AsrEngineId): IAsrProvider | undefined {
    return this.providers.get(id);
  }

  list(): IAsrProvider[] {
    return Array.from(this.providers.values());
  }
}
