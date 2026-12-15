import type {
  ActiveSessionState,
  CacheStats,
  CaptionTrackInfo,
  LangCode,
  SubtitleCue,
  VideoCandidate
} from './cue.js';
import type { BenchmarkCandidateSpec, BenchmarkRunReport } from './benchmark.js';
import type { DiscoveredModel, OmniSubSettings } from './settings.js';

/** Messages sent over chrome.runtime.connect() long-lived Port between Content <-> Background */
export type ContentToBgMessage =
  | { type: 'CONTENT_READY'; pageUrl: string; isTopFrame: boolean }
  | { type: 'VIDEO_STATE_UPDATE'; candidate: Omit<VideoCandidate, 'tabId' | 'frameId'> }
  | { type: 'VIDEO_TIME_UPDATE'; currentTimeMs: number; seeking?: boolean }
  | { type: 'VIDEO_REMOVED'; videoId: string }
  | { type: 'L2_TRACKS_DETECTED'; tracks: CaptionTrackInfo[] }
  | { type: 'L2_CUE_DETECTED'; cue: Omit<SubtitleCue, 'translatedText' | 'targetLang'> }
  | {
      type: 'L2_FULL_TRACK_LOADED';
      track: CaptionTrackInfo;
      cues: Array<{
        id: string;
        startMs: number;
        endMs?: number;
        sourceText: string;
        sourceLang: LangCode;
      }>;
    }
  | {
      type: 'L1_TRACKS_DISCOVERED';
      platform: 'youtube' | 'bilibili';
      videoKey: string;
      tracks: CaptionTrackInfo[];
    }
  | {
      type: 'L1_SUBTITLE_PAYLOAD';
      platform: 'youtube' | 'bilibili';
      videoKey: string;
      trackId: string;
      language: string;
      format: 'yt-json3' | 'yt-xml' | 'bili-json' | 'vtt';
      rawBody: string;
      url: string;
    }
  | { type: 'BUFFER_LOCK_SKIPPED' }
  | {
      type: 'MSE_AUDIO_SEGMENT';
      mimeType: string;
      startMs: number;
      endMs: number;
      isInit: boolean;
      dataBase64: string;
    }
  | {
      type: 'LIVE_TIMESHIFT_STATUS';
      active: boolean;
      delaySec: number;
      reason?: string;
    }
  | { type: 'REQUEST_OPEN_PIP' }
  | { type: 'PING'; ts: number };

export type BgToContentMessage =
  | { type: 'ELECTION_STATUS'; isPrimaryFrame: boolean; videoId?: string }
  | { type: 'CUE_UPSERT'; cue: SubtitleCue }
  | { type: 'CUE_BATCH_SYNC'; cues: SubtitleCue[] }
  | { type: 'CUE_CLEAR' }
  | { type: 'SETTINGS_UPDATED'; settings: OmniSubSettings }
  | { type: 'COMMAND_OPEN_PIP' }
  | { type: 'COMMAND_SEEK_VIDEO'; timeMs: number }
  | {
      type: 'COMMAND_FETCH_L1_TRACK';
      platform: 'youtube' | 'bilibili';
      videoKey: string;
      trackId: string;
      language: string;
      url: string;
    }
  | {
      type: 'BUFFER_LOCK_STATE';
      active: boolean;
      readyCues: number;
      totalCues: number;
      label?: string;
      timeoutMs?: number;
    }
  | { type: 'SET_MSE_TAP_ENABLED'; enabled: boolean }
  | {
      type: 'CONFIGURE_LIVE_TIMESHIFT';
      enabled: boolean;
      delaySec: number;
      captureStartedAtMs: number;
    }
  | { type: 'SESSION_STATUS'; session: ActiveSessionState }
  | { type: 'PONG'; ts: number };

/** Messages sent between Background <-> Offscreen Document */
export type BgToOffscreenMessage =
  | {
      type: 'OFFSCREEN_START_CAPTURE';
      tabId: number;
      streamId: string;
      settings: OmniSubSettings;
      mutePageAudio: boolean;
      liveTimeShiftSec: number;
      captureStartedAtMs: number;
    }
  | { type: 'OFFSCREEN_STOP_CAPTURE' }
  | { type: 'OFFSCREEN_SET_MUTE_PAGE'; muted: boolean }
  | { type: 'OFFSCREEN_SET_TIME_SHIFT'; delaySec: number }
  | {
      type: 'OFFSCREEN_DECODE_AUDIO_SEGMENT';
      requestId: string;
      dataBase64: string;
      mimeType: string;
    }
  | { type: 'OFFSCREEN_UPDATE_SETTINGS'; settings: OmniSubSettings };

export type OffscreenToBgMessage =
  | { type: 'OFFSCREEN_READY' }
  | { type: 'OFFSCREEN_CAPTURE_STARTED'; tabId: number; engine: string }
  | { type: 'OFFSCREEN_CAPTURE_STOPPED'; tabId: number; reason?: string }
  | {
      type: 'OFFSCREEN_ASR_PARTIAL';
      tabId: number;
      cueId: string;
      text: string;
      lang: LangCode;
      timestampMs: number;
    }
  | {
      type: 'OFFSCREEN_ASR_FINAL';
      tabId: number;
      cueId: string;
      text: string;
      lang: LangCode;
      startMs: number;
      endMs: number;
    }
  | { type: 'OFFSCREEN_ASR_ERROR'; tabId: number; error: string; fatal: boolean }
  | { type: 'OFFSCREEN_AUDIO_LEVEL'; tabId: number; rms: number; isSpeech: boolean };

/** Request/Response RPCs from Popup / SidePanel / Options -> Background */
export type UiRequest =
  | { type: 'GET_STATUS'; tabId?: number }
  | { type: 'START_LIVE_CAPTURE'; tabId: number; streamId?: string }
  | { type: 'STOP_LIVE_CAPTURE' }
  | { type: 'START_VOD_LOOKAHEAD'; tabId: number }
  | { type: 'STOP_VOD_LOOKAHEAD'; tabId: number }
  | { type: 'TOGGLE_MUTE_PAGE'; muted: boolean }
  | { type: 'SELECT_SUBTITLE_TRACK'; tabId: number; trackId: string }
  | { type: 'DISABLE_NATIVE_TRACK'; tabId: number }
  | { type: 'GET_SETTINGS' }
  | { type: 'UPDATE_SETTINGS'; patch: Partial<OmniSubSettings> }
  | { type: 'EXPORT_SETTINGS' }
  | { type: 'IMPORT_SETTINGS'; rawJson: string }
  | { type: 'FETCH_OMLX_MODELS'; baseUrl?: string; apiKey?: string }
  | { type: 'HEALTH_CHECK'; baseUrl?: string; apiKey?: string }
  | { type: 'WARMUP_MODEL' }
  | { type: 'GET_CACHE_STATS' }
  | { type: 'CLEAR_TRANSLATION_CACHE' }
  | { type: 'RUN_BENCHMARK'; candidates: BenchmarkCandidateSpec[]; suiteFilter?: string[] }
  | { type: 'GET_TRANSCRIPT'; tabId?: number }
  | { type: 'CLEAR_TRANSCRIPT'; tabId?: number }
  | { type: 'OPEN_PIP_ACTIVE_TAB'; tabId: number }
  | { type: 'SEEK_ACTIVE_TAB'; tabId: number; timeMs: number };

export interface HealthCheckResult {
  ok: boolean;
  baseUrl: string;
  latencyMs?: number;
  modelCount?: number;
  error?: string;
}

export interface UiStatusResponse {
  session: ActiveSessionState;
  settings: OmniSubSettings;
  activeTabId: number | null;
  hasPrimaryVideo: boolean;
  hasVodMediaStream?: boolean;
  bufferedAheadSec?: number;
  transcriptCount: number;
  availableTracks: CaptionTrackInfo[];
  activeTrackId: string | null;
  pretranslatedCount: number;
  totalTrackCues: number;
  cacheStats?: CacheStats;
}

export type UiResponse =
  | { ok: true; status: UiStatusResponse }
  | { ok: true; settings: OmniSubSettings }
  | { ok: true; exportedJson: string }
  | { ok: true; models: DiscoveredModel[] }
  | { ok: true; health: HealthCheckResult }
  | { ok: true; cacheStats: CacheStats }
  | { ok: true; report: BenchmarkRunReport }
  | { ok: true; cues: SubtitleCue[] }
  | { ok: true }
  | { ok: false; error: string };
