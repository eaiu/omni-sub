import type { DisplayMode, LangCode } from './cue.js';

export type PromptPresetId = 'hy-mt3' | 'translategemma' | 'qwen-no-think' | 'custom';

export type AsrEngineId = 'omlx-realtime-ws' | 'omlx-chunked-http' | 'chrome-local-speech';

export type FastTrackEngineId = 'chrome-translator' | 'omlx-fast' | 'none';

export type QualityMtEngineId = 'omlx-openai' | 'chrome-translator';

export type BilingualPolicy =
  | 'auto-bilingual'
  | 'en-to-zh'
  | 'zh-to-en'
  | 'zh-skip-translation';

export type DomainHint = 'general' | 'tech' | 'gaming' | 'livestream';

export interface OverlayStyleConfig {
  fontSizePx: number;
  targetFontScale: number;
  bgOpacity: number;
  positionYPercent: number;
  order: 'source-top' | 'target-top';
  showDraftBadge: boolean;
  hoverPause: boolean;
  maxWidthPercent: number;
}

export interface EndpointConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
}

export interface AsrSlotConfig {
  engine: AsrEngineId;
  model: string;
  languageHint: LangCode;
  /** Used for oMLX /v1/audio/transcriptions prompt vocabulary biasing */
  hotwords: string[];
  /** VAD RMS speech energy threshold (0.003 ~ 0.05) */
  vadRmsThreshold: number;
  /** Silence pause duration (ms) to commit a chunk in chunked-http mode */
  vadSilenceMs: number;
  /** Max chunk length (ms) before forced flush during continuous fast speech */
  maxChunkMs: number;
}

export interface FastTrackSlotConfig {
  engine: FastTrackEngineId;
  model: string;
  promptPreset: PromptPresetId;
}

export interface QualityMtSlotConfig {
  engine: QualityMtEngineId;
  model: string;
  promptPreset: PromptPresetId;
  customPromptTemplate: string;
  temperature: number;
  contextWindowSize: number;
  domainHint: DomainHint;
  enableStreaming: boolean;
}

export interface SubbedSyncConfig {
  /** Briefly pause on uncached L1/L2/L3-VOD start or seek until lead cues are translated */
  enableBufferLock: boolean;
  /** Seconds ahead required before auto-resuming from buffer lock (default: 8s) */
  bufferLockLeadSec: number;
  /** Max ms buffer lock may pause playback before auto-releasing (safety guard, default: 4500ms) */
  bufferLockTimeoutMs: number;
  /** Enable audio look-ahead pre-subbing for captionless VODs (HLS m3u8 + MSE DASH tap) */
  enableVodAudioLookahead: boolean;
  /** Seconds of future VOD audio to decode, transcribe & translate ahead of playback (default: 45s) */
  vodAudioLookaheadSec: number;
  /** Enable optional synchronized audio+video time-shift on live streams (default: false) */
  enableLiveTimeShift: boolean;
  /** Live stream time-shift delay in seconds (5-12s, default: 7s) */
  liveTimeShiftSec: number;
}

export interface OmniSubSettings {
  version: 3;
  endpoint: EndpointConfig;
  asr: AsrSlotConfig;
  fastTrack: FastTrackSlotConfig;
  qualityMt: QualityMtSlotConfig;
  bilingualPolicy: BilingualPolicy;
  displayMode: DisplayMode;
  overlayStyle: OverlayStyleConfig;
  /** Term -> Preferred translation mapping injected into MT prompts & ASR hotwords */
  glossary: Record<string, string>;
  /** Automatically attempt L1/L2 native subtitle interception before L3 audio capture */
  preferNativeTracks: boolean;
  /** Enable read-only webRequest sniffing for .vtt/.srt/.m3u8 subtitles across all websites */
  enableNetworkSniffer: boolean;
  /** Look-ahead pre-translation window (seconds ahead of current video playback time) */
  pretranslateLookaheadSec: number;
  /** Persist translated cues & full-video snapshots in IndexedDB for instant 0ms replay */
  enablePersistentCache: boolean;
  /** Pack multiple L1/L2 cues per LLM request to boost throughput 4x-8x */
  enableBatchTranslation: boolean;
  /** Number of cues packed per batch request (2-12, default 6) */
  batchSize: number;
  /** Gently pre-translate remaining VOD cues in background once look-ahead window is ready */
  enableBackgroundPrefetch: boolean;
  /** Send a 1-token silent warmup when a video loads so the local model stays hot in memory */
  enableModelWarmup: boolean;
  /** Raw-to-subbed synchronization controls (buffer lock, VOD audio look-ahead, live time-shift) */
  subbedSync: SubbedSyncConfig;
  /** Idle minutes before automatically releasing audio capture */
  idleReleaseMinutes: number;
}

export interface DiscoveredModel {
  id: string;
  category: 'asr' | 'mt-llm' | 'unknown';
  ownedBy?: string;
  recommendedPreset?: PromptPresetId;
}

export const DEFAULT_CUSTOM_PROMPT_TEMPLATE = [
  'Translate the following subtitle text into {{target_lang_name}}.',
  'Preserve technical terms accurately and sound natural for spoken video subtitles.',
  'Output ONLY the translation without explanation.',
  '{{glossary_block}}',
  '{{context_block}}',
  'Text: {{source_text}}'
].join('\n');

export const DEFAULT_SETTINGS: OmniSubSettings = {
  version: 3,
  endpoint: {
    baseUrl: 'http://127.0.0.1:8000',
    apiKey: '',
    timeoutMs: 15000
  },
  asr: {
    engine: 'omlx-chunked-http',
    model: 'Qwen3-ASR-1.7B',
    languageHint: 'auto',
    hotwords: [],
    vadRmsThreshold: 0.012,
    vadSilenceMs: 320,
    maxChunkMs: 3600
  },
  fastTrack: {
    engine: 'chrome-translator',
    model: 'Hy-MT3-1.8B',
    promptPreset: 'hy-mt3'
  },
  qualityMt: {
    engine: 'omlx-openai',
    model: 'Hy-MT3-7B-MLX-6bit',
    promptPreset: 'hy-mt3',
    customPromptTemplate: DEFAULT_CUSTOM_PROMPT_TEMPLATE,
    temperature: 0.25,
    contextWindowSize: 4,
    domainHint: 'general',
    enableStreaming: true
  },
  bilingualPolicy: 'auto-bilingual',
  displayMode: 'bilingual',
  overlayStyle: {
    fontSizePx: 20,
    targetFontScale: 1.05,
    bgOpacity: 0.72,
    positionYPercent: 86,
    order: 'source-top',
    showDraftBadge: true,
    hoverPause: false,
    maxWidthPercent: 82
  },
  glossary: {
    'KV cache': 'KV 缓存',
    'jungler': '打野',
    'push mid': '推中路'
  },
  preferNativeTracks: true,
  enableNetworkSniffer: true,
  pretranslateLookaheadSec: 60,
  enablePersistentCache: true,
  enableBatchTranslation: true,
  batchSize: 6,
  enableBackgroundPrefetch: true,
  enableModelWarmup: true,
  subbedSync: {
    enableBufferLock: true,
    bufferLockLeadSec: 8,
    bufferLockTimeoutMs: 4500,
    enableVodAudioLookahead: true,
    vodAudioLookaheadSec: 45,
    enableLiveTimeShift: false,
    liveTimeShiftSec: 7
  },
  idleReleaseMinutes: 10
};
