import {
  DEFAULT_SETTINGS,
  type ActiveSessionState,
  type BgToContentMessage,
  type BgToOffscreenMessage,
  type CaptionTrackInfo,
  type ContentToBgMessage,
  type DisplayMode,
  type OffscreenToBgMessage,
  type OmniSubSettings,
  type SubtitleCue,
  type UiRequest,
  type UiResponse,
  type VideoCandidate
} from '@omni-sub/protocol';
import {
  DualTrackScheduler,
  LanguageRouter,
  LookaheadPretranslator,
  runTranslationBenchmark,
  TimelineStore,
  TwoTierTranslationCache,
  VodAudioLookaheadScheduler,
  type TrackCueSeed,
  type TranslationRunner
} from '@omni-sub/core';
import {
  isSniffableMediaPlaylistRequest,
  isSniffableSubtitleRequest,
  normalizeLangCode,
  parseHlsMasterMediaStream,
  parseHlsMasterSubtitlePlaylists,
  parseHlsMediaPlaylistSegments,
  parseHlsSubtitlePlaylist,
  parseSubtitlePayload,
  pickBestTrack,
  type ParsedCueSeed
} from '@omni-sub/adapters-site';
import {
  base64ToUint8Array,
  concatBinaryChunks,
  extractAdtsFromMpegTs,
  isMpegTsSegment,
  transcribeWavSegmentOmlx,
  uint8ArrayToBase64
} from '@omni-sub/providers-asr';
import {
  ChromeBuiltInTranslatorProvider,
  createChromeLanguageDetector,
  fetchOmlxModels,
  healthCheckOmlx,
  OmlxOpenAiCompatProvider
} from '@omni-sub/providers-mt';
import { electPrimaryCandidate } from '@omni-sub/renderer';
import {
  exportSettingsJson,
  loadSettings,
  replaceSettingsFromJson,
  saveSettings
} from '../lib/storage.js';
import { createIndexedDbCacheStore } from '../lib/translation-cache-db.js';

const SESSION_STORAGE_KEY = 'omnisub_active_session_v1';
const OFFSCREEN_URL = 'offscreen.html';
const DISPLAY_MODE_CYCLE: DisplayMode[] = ['bilingual', 'target-only', 'source-only', 'hidden'];
const MAX_HLS_SEGMENTS_FETCH = 60;
const WARMUP_COOLDOWN_MS = 5 * 60 * 1000;

interface TabRuntime {
  candidates: Map<number, VideoCandidate>;
  primaryFrameId: number | null;
  primaryVideoId: string | null;
  ports: Map<number, chrome.runtime.Port>;
  timeline: TimelineStore;
  scheduler: DualTrackScheduler;
  pretranslator: LookaheadPretranslator;
  vodScheduler: VodAudioLookaheadScheduler;
  availableTracks: Map<string, CaptionTrackInfo>;
  loadedPayloads: Map<string, ParsedCueSeed[]>;
  sniffedUrls: Set<string>;
  activeTrackId: string | null;
  activeTrackMode: 'L1' | 'L2' | 'L3_VOD' | null;
  currentVideoKey: string;
  currentPlaybackTimeMs: number;
  nativeTrackDisabled: boolean;
  lastProgressBroadcastAt: number;
  // L3-VOD Audio Look-Ahead state
  hlsMediaPlaylistUrl: string | null;
  hlsInitSegmentBytes: Uint8Array | null;
  mseInitSegmentBytes: Uint8Array | null;
  mseSeenKeys: Set<string>;
  vodSource: 'hls' | 'mse' | null;
  vodActive: boolean;
  // Buffer Lock state
  bufferLockActive: boolean;
  bufferLockSkippedAtMs: number | null;
}

export default defineBackground(() => {
  let settings: OmniSubSettings = { ...DEFAULT_SETTINGS };
  const tabRuntimes = new Map<number, TabRuntime>();
  const uiPorts = new Set<chrome.runtime.Port>();

  const translationCache = new TwoTierTranslationCache(createIndexedDbCacheStore(), 5000);
  let lastWarmupKey = '';
  let lastWarmupAt = 0;

  let session: ActiveSessionState = {
    activeTabId: null,
    activeFrameId: null,
    mode: 'idle',
    isCapturingAudio: false,
    pageAudioMuted: false,
    asrEngine: settings.asr.engine,
    asrModel: settings.asr.model,
    mtModel: settings.qualityMt.model
  };

  const chromeTranslator = new ChromeBuiltInTranslatorProvider();
  const chromeLid = createChromeLanguageDetector();

  const buildTabSessionState = (tabId: number | null): ActiveSessionState => {
    const cacheHitRate = translationCache.getStatsSync().hitRate;
    if (session.isCapturingAudio && (tabId === null || session.activeTabId === tabId)) {
      return { ...session, cacheHitRate };
    }
    if (tabId !== null) {
      const rt = tabRuntimes.get(tabId);
      if (rt && rt.vodActive) {
        const progress = rt.pretranslator.getProgress();
        const vodProg = rt.vodScheduler.getProgress();
        const bufStatus = rt.pretranslator.getBufferStatus(
          rt.currentPlaybackTimeMs,
          settings.subbedSync.bufferLockLeadSec
        );
        return {
          activeTabId: tabId,
          activeFrameId: rt.primaryFrameId,
          mode: 'L3_VOD',
          isCapturingAudio: false,
          pageAudioMuted: false,
          asrEngine: settings.asr.engine,
          asrModel: settings.asr.model,
          mtModel: settings.qualityMt.model,
          activeTrackId: rt.activeTrackId ?? undefined,
          activeTrackLabel:
            rt.vodSource === 'hls' ? 'HLS 点播音轨超前熟肉' : 'MSE 音轨超前熟肉',
          pretranslatedCount: progress.translated,
          totalTrackCues: progress.total,
          bufferedAheadSec: bufStatus.bufferedAheadSec,
          isVodLookaheadActive: true,
          vodLookaheadSource: rt.vodSource ?? undefined,
          vodLookaheadProgress: vodProg.totalSegments > 0 ? vodProg : undefined,
          cacheHitRate,
          lastError: session.lastError
        };
      }
      if (rt && rt.activeTrackId && rt.activeTrackMode) {
        const track = rt.availableTracks.get(rt.activeTrackId);
        const progress = rt.pretranslator.getProgress();
        const bufStatus = rt.pretranslator.getBufferStatus(
          rt.currentPlaybackTimeMs,
          settings.subbedSync.bufferLockLeadSec
        );
        return {
          activeTabId: tabId,
          activeFrameId: rt.primaryFrameId,
          mode: rt.activeTrackMode,
          isCapturingAudio: false,
          pageAudioMuted: false,
          asrEngine: settings.asr.engine,
          asrModel: settings.asr.model,
          mtModel: settings.qualityMt.model,
          activeTrackId: rt.activeTrackId,
          activeTrackLabel: track?.label,
          pretranslatedCount: progress.translated,
          totalTrackCues: progress.total,
          bufferedAheadSec: bufStatus.bufferedAheadSec,
          cacheHitRate,
          lastError: session.lastError
        };
      }
    }
    return {
      ...session,
      mode: session.isCapturingAudio ? 'L3_LIVE' : 'idle',
      activeTrackId: undefined,
      activeTrackLabel: undefined,
      pretranslatedCount: undefined,
      totalTrackCues: undefined,
      bufferedAheadSec: undefined,
      isVodLookaheadActive: false,
      cacheHitRate
    };
  };

  const persistSession = async (): Promise<void> => {
    try {
      await chrome.storage.session.set({ [SESSION_STORAGE_KEY]: session });
    } catch {
      // storage.session may be unavailable in rare contexts
    }
    broadcastSessionToUi(session.activeTabId);
  };

  const broadcastSessionToUi = (tabId: number | null): void => {
    const tabSession = buildTabSessionState(tabId);
    for (const port of uiPorts) {
      try {
        port.postMessage({ type: 'SESSION_STATUS', tabId, session: tabSession });
      } catch {
        uiPorts.delete(port);
      }
    }
    if (tabId !== null) {
      const rt = tabRuntimes.get(tabId);
      if (rt) {
        for (const port of rt.ports.values()) {
          safePost(port, { type: 'SESSION_STATUS', session: tabSession });
        }
      }
    }
  };

  const buildFastRunner = (cfg: OmniSubSettings): TranslationRunner | null => {
    if (cfg.fastTrack.engine === 'none') return null;
    if (cfg.fastTrack.engine === 'chrome-translator') {
      return ChromeBuiltInTranslatorProvider.isSupported() ? chromeTranslator : null;
    }
    return new OmlxOpenAiCompatProvider({
      id: `omlx-fast:${cfg.fastTrack.model}`,
      tier: 'fast',
      endpoint: cfg.endpoint,
      model: cfg.fastTrack.model,
      preset: cfg.fastTrack.promptPreset,
      temperature: 0.2,
      enableStreaming: true
    });
  };

  const buildQualityRunner = (cfg: OmniSubSettings): TranslationRunner => {
    if (cfg.qualityMt.engine === 'chrome-translator') {
      return chromeTranslator;
    }
    return new OmlxOpenAiCompatProvider({
      id: `omlx-quality:${cfg.qualityMt.model}`,
      tier: 'quality',
      endpoint: cfg.endpoint,
      model: cfg.qualityMt.model,
      preset: cfg.qualityMt.promptPreset,
      customPromptTemplate: cfg.qualityMt.customPromptTemplate,
      temperature: cfg.qualityMt.temperature,
      enableStreaming: cfg.qualityMt.enableStreaming
    });
  };

  const clearLastError = (tabId?: number | null): void => {
    if (!session.lastError) return;
    session = { ...session, lastError: undefined };
    void persistSession();
    if (tabId !== undefined && tabId !== null) {
      broadcastSessionToUi(tabId);
    }
  };

  const maybeWarmupModel = async (force = false): Promise<void> => {
    if (!force && !settings.enableModelWarmup) return;
    if (settings.qualityMt.engine !== 'omlx-openai') return;
    const key = `${settings.endpoint.baseUrl}|${settings.qualityMt.model}`;
    const now = Date.now();
    if (!force && key === lastWarmupKey && now - lastWarmupAt < WARMUP_COOLDOWN_MS) {
      return;
    }
    lastWarmupKey = key;
    lastWarmupAt = now;
    const runner = buildQualityRunner(settings);
    if (typeof runner.warmup === 'function') {
      await runner.warmup().catch(() => {});
    }
  };

  const dispatchCueToTab = (tabId: number, cue: SubtitleCue): void => {
    const rt = tabRuntimes.get(tabId);
    if (rt && rt.primaryFrameId !== null) {
      const targetPort = rt.ports.get(rt.primaryFrameId);
      if (targetPort) {
        safePost(targetPort, { type: 'CUE_UPSERT', cue });
      }
    } else if (rt) {
      const fallbackPort = rt.ports.get(0) ?? rt.ports.values().next().value;
      if (fallbackPort) safePost(fallbackPort, { type: 'CUE_UPSERT', cue });
    }

    for (const port of uiPorts) {
      try {
        port.postMessage({ type: 'CUE_UPSERT', tabId, cue });
      } catch {
        uiPorts.delete(port);
      }
    }
  };

  const dispatchBatchSyncToTab = (tabId: number, cues: SubtitleCue[]): void => {
    const rt = tabRuntimes.get(tabId);
    if (rt) {
      const targetPort =
        rt.primaryFrameId !== null
          ? rt.ports.get(rt.primaryFrameId)
          : rt.ports.get(0) ?? rt.ports.values().next().value;
      if (targetPort) {
        safePost(targetPort, { type: 'CUE_BATCH_SYNC', cues });
      }
    }

    for (const port of uiPorts) {
      try {
        port.postMessage({ type: 'CUE_BATCH_SYNC', tabId, cues });
      } catch {
        uiPorts.delete(port);
      }
    }
  };

  const dispatchClearToTab = (tabId: number): void => {
    const rt = tabRuntimes.get(tabId);
    if (rt) {
      for (const port of rt.ports.values()) {
        safePost(port, { type: 'CUE_CLEAR' });
      }
    }
    for (const port of uiPorts) {
      try {
        port.postMessage({ type: 'CUE_CLEAR', tabId });
      } catch {
        uiPorts.delete(port);
      }
    }
  };

  const getOrCreateTabRuntime = (tabId: number): TabRuntime => {
    let rt = tabRuntimes.get(tabId);
    if (rt) return rt;

    const sharedTimeline = new TimelineStore(10_000, 4_000);
    const qualityRunner = buildQualityRunner(settings);

    const scheduler = new DualTrackScheduler(
      {
        fastTrack: buildFastRunner(settings),
        qualityTrack: qualityRunner,
        languageRouter: new LanguageRouter(chromeLid),
        timelineStore: sharedTimeline,
        translationCache,
        onCueEmit: (cue) => dispatchCueToTab(tabId, cue),
        onSuccess: () => clearLastError(tabId),
        onError: (err, phase) => {
          session = {
            ...session,
            lastError: `[${phase === 'fast' ? '快轨' : '精翻'}] ${err.message}`
          };
          void persistSession();
        }
      },
      {
        bilingualPolicy: settings.bilingualPolicy,
        glossary: settings.glossary,
        domainHint: settings.qualityMt.domainHint,
        contextWindowSize: settings.qualityMt.contextWindowSize
      }
    );

    const pretranslator = new LookaheadPretranslator(
      {
        provider: qualityRunner,
        timelineStore: sharedTimeline,
        translationCache,
        languageRouter: new LanguageRouter(chromeLid),
        onBatchSync: (cues) => dispatchBatchSyncToTab(tabId, cues),
        onCueReady: (cue) => dispatchCueToTab(tabId, cue),
        onSuccess: () => clearLastError(tabId),
        onProgress: (translated, total) => {
          const current = tabRuntimes.get(tabId);
          if (!current) return;
          evaluateBufferLock(tabId, false);
          const now = Date.now();
          if (
            translated === 0 ||
            translated === total ||
            now - current.lastProgressBroadcastAt >= 350
          ) {
            current.lastProgressBroadcastAt = now;
            broadcastSessionToUi(tabId);
          }
        },
        onError: (err) => {
          session = {
            ...session,
            lastError: `[预翻译] ${err.message}`
          };
          broadcastSessionToUi(tabId);
        }
      },
      {
        bilingualPolicy: settings.bilingualPolicy,
        glossary: settings.glossary,
        domainHint: settings.qualityMt.domainHint,
        lookaheadSec: settings.pretranslateLookaheadSec,
        contextWindowSize: settings.qualityMt.contextWindowSize,
        concurrency: settings.enableBatchTranslation ? 2 : 3,
        enableBatchTranslation: settings.enableBatchTranslation,
        batchSize: settings.batchSize,
        enableBackgroundPrefetch: settings.enableBackgroundPrefetch
      }
    );

    const vodScheduler = new VodAudioLookaheadScheduler(
      {
        processSegment: async (seg, signal) => {
          const currentRt = tabRuntimes.get(tabId);
          if (!currentRt) return [];

          const rawBytes = await fetchBinarySegment(seg.url, signal);
          if (!rawBytes || rawBytes.byteLength === 0) return [];

          let audioBytes: Uint8Array;
          let mimeType = 'audio/aac';
          if (isMpegTsSegment(rawBytes)) {
            audioBytes = extractAdtsFromMpegTs(rawBytes);
            mimeType = 'audio/aac';
          } else if (currentRt.hlsInitSegmentBytes) {
            audioBytes = concatBinaryChunks(currentRt.hlsInitSegmentBytes, rawBytes);
            mimeType = 'audio/mp4';
          } else {
            audioBytes = rawBytes;
            mimeType = 'audio/mp4';
          }
          if (audioBytes.byteLength < 64) return [];

          const wavBytes = await decodeAudioViaOffscreen(audioBytes, mimeType);
          if (signal.aborted || !wavBytes) return [];

          const mergedHotwords = Array.from(
            new Set([...(settings.asr.hotwords ?? []), ...Object.keys(settings.glossary ?? {})])
          );
          const transcribed = await transcribeWavSegmentOmlx({
            baseUrl: settings.endpoint.baseUrl,
            apiKey: settings.endpoint.apiKey,
            model: settings.asr.model,
            languageHint: settings.asr.languageHint,
            hotwords: mergedHotwords,
            wavBytes,
            segmentId: `vod-hls-${seg.index}`,
            segmentStartMs: seg.startMs,
            segmentEndMs: seg.endMs,
            signal
          });

          return transcribed.map<TrackCueSeed>((c) => ({
            id: c.id,
            startMs: c.startMs,
            endMs: c.endMs,
            sourceText: c.sourceText,
            sourceLang: c.sourceLang,
            sourceType: 'L3_VOD_LOOKAHEAD'
          }));
        },
        onSegmentSeeds: (trackId, seeds) => {
          const currentRt = tabRuntimes.get(tabId);
          if (!currentRt || !currentRt.vodActive) return;
          currentRt.pretranslator.appendSeeds(trackId, seeds, currentRt.currentPlaybackTimeMs);
          evaluateBufferLock(tabId, false);
          broadcastSessionToUi(tabId);
        },
        onProgress: () => {
          evaluateBufferLock(tabId, false);
          broadcastSessionToUi(tabId);
        },
        onError: (err) => {
          session = { ...session, lastError: `[点播超前ASR] ${err.message}` };
          broadcastSessionToUi(tabId);
        }
      },
      {
        lookaheadSec: settings.subbedSync.vodAudioLookaheadSec,
        concurrency: 2
      }
    );

    rt = {
      candidates: new Map(),
      primaryFrameId: null,
      primaryVideoId: null,
      ports: new Map(),
      timeline: sharedTimeline,
      scheduler,
      pretranslator,
      vodScheduler,
      availableTracks: new Map(),
      loadedPayloads: new Map(),
      sniffedUrls: new Set(),
      activeTrackId: null,
      activeTrackMode: null,
      currentVideoKey: '',
      currentPlaybackTimeMs: 0,
      nativeTrackDisabled: false,
      lastProgressBroadcastAt: 0,
      hlsMediaPlaylistUrl: null,
      hlsInitSegmentBytes: null,
      mseInitSegmentBytes: null,
      mseSeenKeys: new Set(),
      vodSource: null,
      vodActive: false,
      bufferLockActive: false,
      bufferLockSkippedAtMs: null
    };
    tabRuntimes.set(tabId, rt);
    return rt;
  };

  const getPrimaryPort = (rt: TabRuntime): chrome.runtime.Port | undefined => {
    return (
      (rt.primaryFrameId !== null ? rt.ports.get(rt.primaryFrameId) : undefined) ??
      rt.ports.get(0) ??
      rt.ports.values().next().value
    );
  };

  const evaluateBufferLock = (tabId: number, allowEngage: boolean): void => {
    const rt = tabRuntimes.get(tabId);
    if (!rt) return;

    const primaryPort = getPrimaryPort(rt);
    if (!primaryPort) return;

    const isLiveHere = session.isCapturingAudio && session.activeTabId === tabId;
    if (isLiveHere || !settings.subbedSync.enableBufferLock) {
      if (rt.bufferLockActive) {
        rt.bufferLockActive = false;
        safePost(primaryPort, {
          type: 'BUFFER_LOCK_STATE',
          active: false,
          readyCues: 0,
          totalCues: 0
        });
      }
      return;
    }

    const hasManagedTrack = rt.pretranslator.hasTrack() || rt.vodActive;
    if (!hasManagedTrack) return;

    const leadSec = settings.subbedSync.bufferLockLeadSec;
    const buf = rt.pretranslator.getBufferStatus(rt.currentPlaybackTimeMs, leadSec);
    const vodLeadReady =
      !rt.vodActive ||
      !rt.vodScheduler.hasPlaylist() ||
      rt.vodScheduler.isLeadTranscribed(rt.currentPlaybackTimeMs, leadSec);

    const ready = buf.ready && vodLeadReady;

    if (ready) {
      if (rt.bufferLockActive) {
        rt.bufferLockActive = false;
        safePost(primaryPort, {
          type: 'BUFFER_LOCK_STATE',
          active: false,
          readyCues: buf.translatedInLead,
          totalCues: buf.totalInLead
        });
      }
      return;
    }

    // Do not re-pause if user explicitly clicked "跳过" near this playback timestamp
    if (
      rt.bufferLockSkippedAtMs !== null &&
      Math.abs(rt.currentPlaybackTimeMs - rt.bufferLockSkippedAtMs) < 3500
    ) {
      return;
    }

    if (allowEngage || rt.bufferLockActive) {
      rt.bufferLockActive = true;
      safePost(primaryPort, {
        type: 'BUFFER_LOCK_STATE',
        active: true,
        readyCues: buf.translatedInLead,
        totalCues: buf.totalInLead,
        label: rt.vodActive ? '音轨超前熟肉缓冲中' : '熟肉缓冲中',
        timeoutMs: settings.subbedSync.bufferLockTimeoutMs
      });
    }
  };

  const decodeAudioViaOffscreen = async (
    audioBytes: Uint8Array,
    mimeType: string
  ): Promise<Uint8Array | null> => {
    await ensureOffscreenDocument();
    const requestId = `dec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const resp = (await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DECODE_AUDIO_SEGMENT',
      requestId,
      dataBase64: uint8ArrayToBase64(audioBytes),
      mimeType
    } satisfies BgToOffscreenMessage)) as { ok?: boolean; wavBase64?: string } | undefined;

    if (!resp?.ok || !resp.wavBase64) return null;
    return base64ToUint8Array(resp.wavBase64);
  };

  const stopVodAudioLookahead = (tabId: number): void => {
    const rt = tabRuntimes.get(tabId);
    if (!rt) return;
    rt.vodActive = false;
    rt.vodSource = null;
    rt.vodScheduler.clear();
    rt.mseSeenKeys.clear();
    if (rt.activeTrackMode === 'L3_VOD') {
      rt.pretranslator.clear();
      rt.activeTrackId = null;
      rt.activeTrackMode = null;
    }
    for (const port of rt.ports.values()) {
      safePost(port, { type: 'SET_MSE_TAP_ENABLED', enabled: false });
      safePost(port, { type: 'BUFFER_LOCK_STATE', active: false, readyCues: 0, totalCues: 0 });
    }
    rt.bufferLockActive = false;
    broadcastSessionToUi(tabId);
  };

  const startVodAudioLookahead = async (tabId: number): Promise<void> => {
    if (session.isCapturingAudio && session.activeTabId === tabId) {
      await stopLiveCapture();
    }

    settings = await loadSettings();
    translationCache.setEnabled(settings.enablePersistentCache);
    const rt = getOrCreateTabRuntime(tabId);
    void maybeWarmupModel(false);

    // Ensure content script is attached if tab predates extension reload
    if (rt.ports.size === 0) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content-scripts/content.js']
        });
        await new Promise((r) => setTimeout(r, 220));
      } catch {
        // ignore restricted pages
      }
    }

    rt.pretranslator.clear();
    rt.vodScheduler.clear();
    rt.timeline.clear();
    rt.mseSeenKeys.clear();
    rt.bufferLockSkippedAtMs = null;
    dispatchClearToTab(tabId);

    const trackId = `vod:${rt.currentVideoKey || tabId}:${Date.now()}`;
    rt.activeTrackId = trackId;
    rt.activeTrackMode = 'L3_VOD';
    rt.vodActive = true;
    rt.vodScheduler.updateConfig({ lookaheadSec: settings.subbedSync.vodAudioLookaheadSec });

    // Path A: HLS VOD Playlist Look-Ahead (Kick VOD & all HLS VOD sites!)
    if (rt.hlsMediaPlaylistUrl) {
      const playlistUrl = rt.hlsMediaPlaylistUrl;
      const rawM3u8 = await fetchSubtitleTextFromBackground(playlistUrl, 'generic');
      if (rawM3u8) {
        let targetPlaylistUrl = playlistUrl;
        let mediaM3u8 = rawM3u8;

        const masterChoice = parseHlsMasterMediaStream(rawM3u8, playlistUrl);
        if (masterChoice.isMaster) {
          const pickedUrl = masterChoice.audioPlaylistUrl ?? masterChoice.lowestVariantUrl;
          if (pickedUrl) {
            const fetchedVariant = await fetchSubtitleTextFromBackground(pickedUrl, 'generic');
            if (fetchedVariant) {
              targetPlaylistUrl = pickedUrl;
              mediaM3u8 = fetchedVariant;
            }
          }
        }

        const parsed = parseHlsMediaPlaylistSegments(mediaM3u8, targetPlaylistUrl);
        if (parsed.segments.length >= 2) {
          rt.hlsInitSegmentBytes = parsed.initSegmentUrl
            ? await fetchBinarySegment(parsed.initSegmentUrl)
            : null;
          rt.vodSource = 'hls';
          rt.vodScheduler.loadPlaylist(trackId, parsed.segments, rt.currentPlaybackTimeMs);
          evaluateBufferLock(tabId, true);
          broadcastSessionToUi(tabId);
          return;
        }
      }
    }

    // Path B: Universal MSE Audio SourceBuffer Tap (YouTube / Bilibili / DASH VODs without captions)
    rt.vodSource = 'mse';
    for (const port of rt.ports.values()) {
      safePost(port, { type: 'SET_MSE_TAP_ENABLED', enabled: true });
    }
    broadcastSessionToUi(tabId);
  };

  const handleMseAudioSegment = async (
    tabId: number,
    msg: {
      mimeType: string;
      startMs: number;
      endMs: number;
      isInit: boolean;
      dataBase64: string;
    }
  ): Promise<void> => {
    const rt = tabRuntimes.get(tabId);
    if (!rt || !rt.vodActive || rt.vodSource !== 'mse') return;

    const bytes = base64ToUint8Array(msg.dataBase64);
    if (msg.isInit) {
      rt.mseInitSegmentBytes = bytes;
      return;
    }

    const dedupeKey = `${Math.round(msg.startMs / 500)}:${Math.round(msg.endMs / 500)}`;
    if (rt.mseSeenKeys.has(dedupeKey)) return;
    rt.mseSeenKeys.add(dedupeKey);

    const payload = rt.mseInitSegmentBytes
      ? concatBinaryChunks(rt.mseInitSegmentBytes, bytes)
      : bytes;
    const wavBytes = await decodeAudioViaOffscreen(payload, msg.mimeType);
    if (!wavBytes || !rt.vodActive) return;

    const mergedHotwords = Array.from(
      new Set([...(settings.asr.hotwords ?? []), ...Object.keys(settings.glossary ?? {})])
    );
    const transcribed = await transcribeWavSegmentOmlx({
      baseUrl: settings.endpoint.baseUrl,
      apiKey: settings.endpoint.apiKey,
      model: settings.asr.model,
      languageHint: settings.asr.languageHint,
      hotwords: mergedHotwords,
      wavBytes,
      segmentId: `vod-mse-${Math.round(msg.startMs)}`,
      segmentStartMs: msg.startMs,
      segmentEndMs: msg.endMs
    });
    if (!rt.vodActive || transcribed.length === 0) return;

    const trackId = rt.activeTrackId ?? `vod-mse:${tabId}`;
    const seeds: TrackCueSeed[] = transcribed.map((c) => ({
      id: c.id,
      startMs: c.startMs,
      endMs: c.endMs,
      sourceText: c.sourceText,
      sourceLang: c.sourceLang,
      sourceType: 'L3_VOD_LOOKAHEAD'
    }));
    rt.pretranslator.appendSeeds(trackId, seeds, rt.currentPlaybackTimeMs);
    evaluateBufferLock(tabId, false);
    broadcastSessionToUi(tabId);
  };

  const resetTabNativeTracks = (tabId: number, clearTimeline = true): void => {
    const rt = tabRuntimes.get(tabId);
    if (!rt) return;
    rt.pretranslator.clear();
    rt.vodScheduler.clear();
    rt.vodActive = false;
    rt.vodSource = null;
    rt.hlsMediaPlaylistUrl = null;
    rt.hlsInitSegmentBytes = null;
    rt.mseInitSegmentBytes = null;
    rt.mseSeenKeys.clear();
    rt.bufferLockActive = false;
    rt.bufferLockSkippedAtMs = null;
    rt.availableTracks.clear();
    rt.loadedPayloads.clear();
    rt.sniffedUrls.clear();
    rt.activeTrackId = null;
    rt.activeTrackMode = null;
    rt.nativeTrackDisabled = false;
    for (const port of rt.ports.values()) {
      safePost(port, { type: 'SET_MSE_TAP_ENABLED', enabled: false });
      safePost(port, { type: 'BUFFER_LOCK_STATE', active: false, readyCues: 0, totalCues: 0 });
    }
    if (clearTimeline) {
      rt.timeline.clear();
      dispatchClearToTab(tabId);
    }
    broadcastSessionToUi(tabId);
  };

  const loadSeedsIntoPretranslator = (
    tabId: number,
    track: CaptionTrackInfo,
    seeds: ParsedCueSeed[]
  ): void => {
    const rt = getOrCreateTabRuntime(tabId);
    if (rt.vodActive) {
      stopVodAudioLookahead(tabId);
    }
    rt.activeTrackId = track.id;
    rt.activeTrackMode = track.sourceType === 'L1_API' ? 'L1' : 'L2';
    rt.nativeTrackDisabled = false;
    rt.bufferLockSkippedAtMs = null;
    track.cueCount = seeds.length;
    rt.availableTracks.set(track.id, track);
    rt.loadedPayloads.set(track.id, seeds);

    session = { ...session, lastError: undefined };
    rt.pretranslator.loadTrack(track.id, seeds, rt.currentPlaybackTimeMs);
    // Slight delay allows 0ms IndexedDB bulk hydration to settle before engaging Buffer Lock!
    setTimeout(() => evaluateBufferLock(tabId, true), 60);
    broadcastSessionToUi(tabId);
  };

  const activateTrack = async (tabId: number, trackId: string): Promise<void> => {
    const rt = getOrCreateTabRuntime(tabId);
    const track = rt.availableTracks.get(trackId);
    if (!track) {
      throw new Error('未找到指定的原生字幕轨道');
    }

    // If L3 audio capture is running on this tab, stop it cleanly before switching to native track
    if (session.isCapturingAudio && session.activeTabId === tabId) {
      await stopLiveCapture();
    }

    rt.nativeTrackDisabled = false;

    const cachedSeeds = rt.loadedPayloads.get(trackId);
    if (cachedSeeds && cachedSeeds.length > 0) {
      loadSeedsIntoPretranslator(tabId, track, cachedSeeds);
      return;
    }

    if (!track.url) {
      throw new Error('该字幕轨道没有可拉取的地址');
    }

    // Mark activeTrackId immediately so if fallback MAIN-world fetch returns, it auto-activates
    rt.activeTrackId = track.id;
    rt.activeTrackMode = track.sourceType === 'L1_API' ? 'L1' : 'L2';
    broadcastSessionToUi(tabId);

    const fetchedText = await fetchSubtitleTextFromBackground(track.url, track.platform);
    if (fetchedText) {
      const trimmed = fetchedText.trimStart();
      const format: 'yt-json3' | 'yt-xml' | 'bili-json' | 'vtt' =
        track.platform === 'bilibili'
          ? trimmed.startsWith('WEBVTT')
            ? 'vtt'
            : 'bili-json'
          : track.platform === 'youtube'
            ? trimmed.startsWith('{')
              ? 'yt-json3'
              : trimmed.startsWith('WEBVTT')
                ? 'vtt'
                : 'yt-xml'
            : 'vtt';

      const seeds = parseSubtitlePayload({
        format,
        rawBody: fetchedText,
        language: track.language,
        sourceType: track.sourceType
      });

      if (seeds.length > 0) {
        // Verify track wasn't superseded while awaiting fetch
        if (rt.activeTrackId === track.id && !rt.nativeTrackDisabled) {
          loadSeedsIntoPretranslator(tabId, track, seeds);
        }
        return;
      }
    }

    // Fallback for YouTube/Bilibili tracks requiring page session cookies/referer:
    // delegate same-origin fetch to MAIN world hook which replies with L1_SUBTITLE_PAYLOAD.
    if (track.platform === 'youtube' || track.platform === 'bilibili') {
      const targetPort = rt.ports.get(0) ?? rt.ports.values().next().value;
      if (targetPort) {
        safePost(targetPort, {
          type: 'COMMAND_FETCH_L1_TRACK',
          platform: track.platform,
          videoKey: rt.currentVideoKey,
          trackId: track.id,
          language: track.language,
          url: track.url
        });
      }
    }
  };

  const handleSniffedSubtitle = async (
    tabId: number,
    url: string,
    kind: 'vtt' | 'm3u8'
  ): Promise<void> => {
    const rt = tabRuntimes.get(tabId);
    if (!rt) return;

    const rawText = await fetchSubtitleTextFromBackground(url, 'generic');
    if (!rawText) return;

    let seeds: ParsedCueSeed[] = [];
    if (kind === 'vtt') {
      seeds = parseSubtitlePayload({
        format: 'vtt',
        rawBody: rawText,
        language: inferLangFromUrl(url),
        sourceType: 'L2_SNIFF'
      });
    } else {
      let segmentUrls = parseHlsSubtitlePlaylist(rawText, url);
      let langHint = inferLangFromUrl(url);
      if (segmentUrls.length === 0) {
        const masterSubs = parseHlsMasterSubtitlePlaylists(rawText, url);
        if (masterSubs.length > 0) {
          const picked =
            pickBestTrack(
              masterSubs.map((s, idx) => ({
                id: `hls-master-${idx}`,
                label: s.name,
                language: s.language,
                sourceType: 'L2_SNIFF' as const,
                url: s.url
              })),
              settings.bilingualPolicy
            ) ?? { url: masterSubs[0]!.url, language: masterSubs[0]!.language };
          if (picked.url) {
            const mediaText = await fetchSubtitleTextFromBackground(picked.url, 'generic');
            if (mediaText) {
              segmentUrls = parseHlsSubtitlePlaylist(mediaText, picked.url);
              langHint = picked.language || langHint;
            }
          }
        }
      }
      if (segmentUrls.length === 0) return;
      seeds = await fetchAndMergeHlsVttSegments(
        segmentUrls.slice(0, MAX_HLS_SEGMENTS_FETCH),
        langHint
      );
    }

    if (seeds.length === 0) return;

    const liveRt = tabRuntimes.get(tabId);
    if (!liveRt) return;

    const fileLabel = extractUrlFilename(url);
    const langHint = inferLangFromUrl(url);
    const trackId = `sniff:${simpleHash(url)}`;
    const track: CaptionTrackInfo = {
      id: trackId,
      label: `嗅探字幕 (${fileLabel})`,
      language: langHint,
      sourceType: 'L2_SNIFF',
      platform: 'generic',
      url,
      cueCount: seeds.length
    };

    liveRt.availableTracks.set(trackId, track);
    liveRt.loadedPayloads.set(trackId, seeds);

    const isLiveOnThisTab = session.isCapturingAudio && session.activeTabId === tabId;
    if (
      settings.preferNativeTracks &&
      !liveRt.nativeTrackDisabled &&
      !isLiveOnThisTab &&
      !liveRt.activeTrackId
    ) {
      loadSeedsIntoPretranslator(tabId, track, seeds);
    } else {
      broadcastSessionToUi(tabId);
    }
  };

  const reelectPrimaryFrame = (tabId: number): void => {
    const rt = tabRuntimes.get(tabId);
    if (!rt) return;

    const best = electPrimaryCandidate(Array.from(rt.candidates.values()));
    const nextFrameId = best ? best.frameId : null;
    const nextVideoId = best ? best.videoId : null;

    if (rt.primaryFrameId === nextFrameId && rt.primaryVideoId === nextVideoId) {
      return;
    }

    rt.primaryFrameId = nextFrameId;
    rt.primaryVideoId = nextVideoId;

    if (session.activeTabId === tabId) {
      session = { ...session, activeFrameId: nextFrameId };
      void persistSession();
    }

    for (const [frameId, port] of rt.ports.entries()) {
      const isPrimary = nextFrameId !== null && frameId === nextFrameId;
      safePost(port, {
        type: 'ELECTION_STATUS',
        isPrimaryFrame: isPrimary,
        videoId: isPrimary ? (nextVideoId ?? undefined) : undefined
      });
      if (isPrimary && rt.timeline.size() > 0) {
        safePost(port, { type: 'CUE_BATCH_SYNC', cues: rt.timeline.getAll() });
      }
    }
  };

  const ensureOffscreenDocument = async (): Promise<void> => {
    const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_URL);
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;

    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [
        chrome.offscreen.Reason.USER_MEDIA,
        chrome.offscreen.Reason.AUDIO_PLAYBACK
      ],
      justification:
        'Capture active tab audio via tabCapture and stream 16kHz PCM16 directly to local oMLX ASR.'
    });
  };

  const closeOffscreenDocument = async (): Promise<void> => {
    try {
      const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_URL);
      const existing = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        documentUrls: [offscreenUrl]
      });
      if (existing.length > 0) {
        await chrome.offscreen.closeDocument();
      }
    } catch {
      // ignore if already closed
    }
  };

  const sendToOffscreen = async (msg: BgToOffscreenMessage): Promise<void> => {
    await chrome.runtime.sendMessage(msg);
  };

  const startLiveCapture = async (tabId: number, providedStreamId?: string): Promise<void> => {
    if (session.isCapturingAudio) {
      await stopLiveCapture();
    }

    settings = await loadSettings();
    translationCache.setEnabled(settings.enablePersistentCache);
    const rt = getOrCreateTabRuntime(tabId);
    if (rt.vodActive) {
      stopVodAudioLookahead(tabId);
    }

    // Warm up quality MT model in background while tabCapture initializes so first sentence has zero cold TTFT
    void maybeWarmupModel(false);

    // If the user opened this tab before installing/reloading the extension, inject content.js automatically
    if (rt.ports.size === 0) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content-scripts/content.js']
        });
        await new Promise((r) => setTimeout(r, 220));
      } catch {
        // Ignore restricted chrome:// or browser internal pages
      }
    }

    // Pause any active L1/L2 pretranslator before L3 ASR takes over the timeline
    if (rt.pretranslator.hasTrack()) {
      rt.pretranslator.clear();
      rt.activeTrackId = null;
      rt.activeTrackMode = null;
      rt.timeline.clear();
      dispatchClearToTab(tabId);
    }

    rt.scheduler.setProviders({
      fastTrack: buildFastRunner(settings),
      qualityTrack: buildQualityRunner(settings)
    });
    rt.scheduler.updateConfig({
      bilingualPolicy: settings.bilingualPolicy,
      glossary: settings.glossary,
      domainHint: settings.qualityMt.domainHint,
      contextWindowSize: settings.qualityMt.contextWindowSize
    });

    const streamId =
      providedStreamId ??
      (await new Promise<string>((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
          const err = chrome.runtime.lastError;
          if (err || !id) {
            reject(new Error(err?.message ?? '无法获取标签页音频捕获权限，请点击扩展图标或按快捷键启动'));
            return;
          }
          resolve(id);
        });
      }));

    await ensureOffscreenDocument();

    const captureStartedAtMs = Date.now();
    const wantTimeShift = settings.subbedSync.enableLiveTimeShift;
    const delaySec = wantTimeShift
      ? Math.max(5, Math.min(12, settings.subbedSync.liveTimeShiftSec))
      : 0;

    session = {
      activeTabId: tabId,
      activeFrameId: rt.primaryFrameId,
      mode: 'L3_LIVE',
      isCapturingAudio: true,
      pageAudioMuted: false,
      asrEngine: settings.asr.engine,
      asrModel: settings.asr.model,
      mtModel: settings.qualityMt.model,
      liveTimeShiftActive: wantTimeShift,
      liveTimeShiftSec: delaySec,
      captureStartedAtMs,
      lastError: undefined
    };
    await persistSession();

    for (const port of rt.ports.values()) {
      safePost(port, { type: 'SETTINGS_UPDATED', settings });
      safePost(port, { type: 'SESSION_STATUS', session });
    }

    await sendToOffscreen({
      type: 'OFFSCREEN_START_CAPTURE',
      tabId,
      streamId,
      settings,
      mutePageAudio: false,
      liveTimeShiftSec: delaySec,
      captureStartedAtMs
    });

    const primaryPort = getPrimaryPort(rt);
    if (primaryPort && wantTimeShift) {
      safePost(primaryPort, {
        type: 'CONFIGURE_LIVE_TIMESHIFT',
        enabled: true,
        delaySec,
        captureStartedAtMs
      });
    }
  };

  const stopLiveCapture = async (): Promise<void> => {
    const prevTabId = session.activeTabId;
    if (prevTabId !== null) {
      const rt = tabRuntimes.get(prevTabId);
      if (rt) {
        for (const port of rt.ports.values()) {
          safePost(port, {
            type: 'CONFIGURE_LIVE_TIMESHIFT',
            enabled: false,
            delaySec: 0,
            captureStartedAtMs: 0
          });
        }
      }
    }
    try {
      await sendToOffscreen({ type: 'OFFSCREEN_STOP_CAPTURE' });
    } catch {
      // offscreen may already be gone
    }
    await closeOffscreenDocument();

    session = {
      ...session,
      mode: 'idle',
      isCapturingAudio: false,
      pageAudioMuted: false,
      liveTimeShiftActive: false,
      liveTimeShiftSec: 0,
      captureStartedAtMs: undefined
    };
    await persistSession();
    if (prevTabId !== null) {
      broadcastSessionToUi(prevTabId);
    }
  };

  const syncSettingsToAllRuntimes = async (next: OmniSubSettings): Promise<void> => {
    settings = next;
    translationCache.setEnabled(next.enablePersistentCache);
    const fast = buildFastRunner(next);
    const quality = buildQualityRunner(next);

    for (const [tabId, rt] of tabRuntimes.entries()) {
      rt.scheduler.setProviders({ fastTrack: fast, qualityTrack: quality });
      rt.scheduler.updateConfig({
        bilingualPolicy: next.bilingualPolicy,
        glossary: next.glossary,
        domainHint: next.qualityMt.domainHint,
        contextWindowSize: next.qualityMt.contextWindowSize
      });

      rt.pretranslator.setProvider(quality, true);
      rt.pretranslator.updateConfig({
        bilingualPolicy: next.bilingualPolicy,
        glossary: next.glossary,
        domainHint: next.qualityMt.domainHint,
        lookaheadSec: next.pretranslateLookaheadSec,
        contextWindowSize: next.qualityMt.contextWindowSize,
        concurrency: next.enableBatchTranslation ? 2 : 3,
        enableBatchTranslation: next.enableBatchTranslation,
        batchSize: next.batchSize,
        enableBackgroundPrefetch: next.enableBackgroundPrefetch
      });

      rt.vodScheduler.updateConfig({
        lookaheadSec: next.subbedSync.vodAudioLookaheadSec
      });

      for (const port of rt.ports.values()) {
        safePost(port, { type: 'SETTINGS_UPDATED', settings: next });
      }
      if (rt.activeTrackId || rt.vodActive) {
        broadcastSessionToUi(tabId);
      }
    }

    session = {
      ...session,
      asrEngine: next.asr.engine,
      asrModel: next.asr.model,
      mtModel: next.qualityMt.model
    };
    await persistSession();

    if (session.isCapturingAudio) {
      sendToOffscreen({ type: 'OFFSCREEN_UPDATE_SETTINGS', settings: next }).catch(() => {});
      // Live toggle of Time-Shift while capture is already running
      const wantShift = next.subbedSync.enableLiveTimeShift;
      const delaySec = wantShift ? Math.max(5, Math.min(12, next.subbedSync.liveTimeShiftSec)) : 0;
      if (
        Boolean(session.liveTimeShiftActive) !== wantShift ||
        (wantShift && session.liveTimeShiftSec !== delaySec)
      ) {
        const activeTabId = session.activeTabId;
        const anchorMs = session.captureStartedAtMs ?? Date.now();
        session = {
          ...session,
          liveTimeShiftActive: wantShift,
          liveTimeShiftSec: delaySec
        };
        await persistSession();
        sendToOffscreen({ type: 'OFFSCREEN_SET_TIME_SHIFT', delaySec }).catch(() => {});
        if (activeTabId !== null) {
          const rt = tabRuntimes.get(activeTabId);
          const primaryPort = rt ? getPrimaryPort(rt) : undefined;
          if (primaryPort) {
            safePost(primaryPort, {
              type: 'CONFIGURE_LIVE_TIMESHIFT',
              enabled: wantShift,
              delaySec,
              captureStartedAtMs: anchorMs
            });
          }
        }
      }
    }
  };

  // Hydrate settings & session state on Service Worker startup
  void (async () => {
    settings = await loadSettings();
    translationCache.setEnabled(settings.enablePersistentCache);
    try {
      const saved = await chrome.storage.session.get(SESSION_STORAGE_KEY);
      const restored = saved[SESSION_STORAGE_KEY] as ActiveSessionState | undefined;
      if (restored) {
        session = restored;
      }
    } catch {
      // ignore
    }
    chrome.idle.setDetectionInterval(Math.max(60, settings.idleReleaseMinutes * 60));
  })();

  // 1. Long-lived Port connections from Content Scripts & SidePanel/Popup
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'omnisub-ui') {
      uiPorts.add(port);
      port.onDisconnect.addListener(() => uiPorts.delete(port));
      safePostUi(port, {
        type: 'SESSION_STATUS',
        tabId: session.activeTabId,
        session: buildTabSessionState(session.activeTabId)
      });
      return;
    }

    if (port.name !== 'omnisub-content') return;
    const tabId = port.sender?.tab?.id;
    const frameId = port.sender?.frameId ?? 0;
    if (tabId === undefined) return;

    const rt = getOrCreateTabRuntime(tabId);
    rt.ports.set(frameId, port);

    safePost(port, { type: 'SETTINGS_UPDATED', settings });
    safePost(port, { type: 'SESSION_STATUS', session: buildTabSessionState(tabId) });
    if (rt.primaryFrameId !== null) {
      const isPrimary = rt.primaryFrameId === frameId;
      safePost(port, {
        type: 'ELECTION_STATUS',
        isPrimaryFrame: isPrimary,
        videoId: isPrimary ? (rt.primaryVideoId ?? undefined) : undefined
      });
      if (isPrimary && rt.timeline.size() > 0) {
        safePost(port, { type: 'CUE_BATCH_SYNC', cues: rt.timeline.getAll() });
      }
    }

    port.onMessage.addListener((msg: ContentToBgMessage) => {
      if (msg.type === 'PING') {
        safePost(port, { type: 'PONG', ts: msg.ts });
        return;
      }

      if (msg.type === 'VIDEO_STATE_UPDATE') {
        rt.candidates.set(frameId, { ...msg.candidate, tabId, frameId });
        if (rt.primaryFrameId === frameId || rt.primaryFrameId === null) {
          rt.currentPlaybackTimeMs = msg.candidate.currentTimeMs;
        }
        if (msg.candidate.playing) {
          void maybeWarmupModel(false);
        }
        reelectPrimaryFrame(tabId);
        return;
      }

      if (msg.type === 'VIDEO_TIME_UPDATE') {
        rt.currentPlaybackTimeMs = msg.currentTimeMs;
        if (msg.seeking) {
          rt.bufferLockSkippedAtMs = null;
        }
        if (rt.vodActive && rt.vodScheduler.hasPlaylist()) {
          rt.vodScheduler.updatePlaybackTime(msg.currentTimeMs, Boolean(msg.seeking));
        }
        if (rt.pretranslator.hasTrack()) {
          rt.pretranslator.updatePlaybackTime(msg.currentTimeMs, Boolean(msg.seeking));
          evaluateBufferLock(tabId, Boolean(msg.seeking));
        }
        return;
      }

      if (msg.type === 'BUFFER_LOCK_SKIPPED') {
        rt.bufferLockActive = false;
        rt.bufferLockSkippedAtMs = rt.currentPlaybackTimeMs;
        return;
      }

      if (msg.type === 'MSE_AUDIO_SEGMENT') {
        void handleMseAudioSegment(tabId, msg).catch(() => {});
        return;
      }

      if (msg.type === 'LIVE_TIMESHIFT_STATUS') {
        if (session.isCapturingAudio && session.activeTabId === tabId) {
          session = {
            ...session,
            liveTimeShiftActive: msg.active,
            liveTimeShiftSec: msg.active ? msg.delaySec : 0,
            lastError: msg.reason ?? session.lastError
          };
          if (!msg.active) {
            // Critical safety invariant: always zero out Offscreen audio delay if video delay fell back!
            sendToOffscreen({ type: 'OFFSCREEN_SET_TIME_SHIFT', delaySec: 0 }).catch(() => {});
          }
          void persistSession();
        }
        return;
      }

      if (msg.type === 'VIDEO_REMOVED') {
        rt.candidates.delete(frameId);
        reelectPrimaryFrame(tabId);
        return;
      }

      if (msg.type === 'L1_TRACKS_DISCOVERED') {
        if (rt.currentVideoKey && msg.videoKey && rt.currentVideoKey !== msg.videoKey) {
          resetTabNativeTracks(tabId, true);
        }
        if (msg.videoKey) {
          rt.currentVideoKey = msg.videoKey;
        }

        for (const track of msg.tracks) {
          const existing = rt.availableTracks.get(track.id);
          rt.availableTracks.set(track.id, {
            ...track,
            cueCount: existing?.cueCount ?? track.cueCount
          });
        }

        const isLiveOnThisTab = session.isCapturingAudio && session.activeTabId === tabId;
        if (
          settings.preferNativeTracks &&
          !rt.nativeTrackDisabled &&
          !isLiveOnThisTab &&
          (!rt.activeTrackId || rt.activeTrackMode === 'L2')
        ) {
          const best = pickBestTrack(
            Array.from(rt.availableTracks.values()),
            settings.bilingualPolicy
          );
          if (best) {
            void activateTrack(tabId, best.id).catch(() => {});
            return;
          }
        }
        broadcastSessionToUi(tabId);
        return;
      }

      if (msg.type === 'L1_SUBTITLE_PAYLOAD') {
        const seeds = parseSubtitlePayload({
          format: msg.format,
          rawBody: msg.rawBody,
          language: msg.language,
          sourceType: 'L1_API'
        });
        if (seeds.length === 0) return;

        if (rt.currentVideoKey && msg.videoKey && rt.currentVideoKey !== msg.videoKey) {
          resetTabNativeTracks(tabId, true);
          rt.currentVideoKey = msg.videoKey;
        } else if (!rt.currentVideoKey && msg.videoKey) {
          rt.currentVideoKey = msg.videoKey;
        }

        // Match an already-discovered track entry when possible to avoid duplicates in UI dropdown
        let matchedTrack = rt.availableTracks.get(msg.trackId);
        if (!matchedTrack) {
          const normalizedLang = normalizeLangCode(msg.language);
          for (const cand of rt.availableTracks.values()) {
            if (
              cand.platform === msg.platform &&
              (cand.url === msg.url ||
                (normalizedLang !== 'auto' && normalizeLangCode(cand.language) === normalizedLang))
            ) {
              matchedTrack = cand;
              break;
            }
          }
        }

        const track: CaptionTrackInfo = matchedTrack
          ? { ...matchedTrack, cueCount: seeds.length }
          : {
              id: msg.trackId,
              label: `${msg.platform === 'youtube' ? 'YouTube' : 'B站'} (${msg.language})`,
              language: msg.language,
              sourceType: 'L1_API',
              platform: msg.platform,
              url: msg.url,
              cueCount: seeds.length
            };

        rt.availableTracks.set(track.id, track);
        rt.loadedPayloads.set(track.id, seeds);

        const isLiveOnThisTab = session.isCapturingAudio && session.activeTabId === tabId;
        const shouldActivate =
          settings.preferNativeTracks &&
          !rt.nativeTrackDisabled &&
          !isLiveOnThisTab &&
          (!rt.activeTrackId ||
            rt.activeTrackId === track.id ||
            rt.activeTrackId === msg.trackId ||
            rt.activeTrackMode === 'L2');

        if (shouldActivate) {
          loadSeedsIntoPretranslator(tabId, track, seeds);
        } else {
          broadcastSessionToUi(tabId);
        }
        return;
      }

      if (msg.type === 'L2_TRACKS_DETECTED') {
        for (const t of msg.tracks) {
          if (!rt.availableTracks.has(t.id)) {
            rt.availableTracks.set(t.id, t);
          }
        }
        return;
      }

      if (msg.type === 'L2_FULL_TRACK_LOADED') {
        const seeds: ParsedCueSeed[] = msg.cues.map((c) => ({
          ...c,
          endMs: c.endMs ?? c.startMs + 3000,
          sourceType: 'L2_TRACK'
        }));
        if (seeds.length === 0) return;

        const track: CaptionTrackInfo = {
          ...msg.track,
          sourceType: 'L2_TRACK',
          cueCount: seeds.length
        };
        rt.availableTracks.set(track.id, track);
        rt.loadedPayloads.set(track.id, seeds);

        const isLiveOnThisTab = session.isCapturingAudio && session.activeTabId === tabId;
        const shouldActivate =
          settings.preferNativeTracks &&
          !rt.nativeTrackDisabled &&
          !isLiveOnThisTab &&
          rt.activeTrackMode !== 'L1' &&
          (!rt.activeTrackId || rt.activeTrackId === track.id);

        if (shouldActivate) {
          loadSeedsIntoPretranslator(tabId, track, seeds);
        } else {
          broadcastSessionToUi(tabId);
        }
        return;
      }

      if (msg.type === 'L2_CUE_DETECTED') {
        // Only handle live DOM TextTrack cues if no L1/L2 pretranslator track and no L3 capture are active
        if (!settings.preferNativeTracks || rt.nativeTrackDisabled) return;
        if (rt.pretranslator.hasTrack()) return;
        if (session.isCapturingAudio && session.activeTabId === tabId) return;
        rt.scheduler.handleFinal({
          cueId: msg.cue.id,
          text: msg.cue.sourceText,
          hintedLang: msg.cue.sourceLang,
          startMs: msg.cue.startMs,
          endMs: msg.cue.endMs,
          sourceType: msg.cue.sourceType
        });
      }
    });

    port.onDisconnect.addListener(() => {
      rt.ports.delete(frameId);
      rt.candidates.delete(frameId);
      reelectPrimaryFrame(tabId);
    });
  });

  // 2. Read-only MV3 webRequest sniffer (L2 subtitles .vtt/.srt/.m3u8 + L3-VOD HLS media .m3u8)
  chrome.webRequest.onCompleted.addListener(
    (details) => {
      if (details.tabId < 0) return; // Ignore extension's own background fetches
      if (details.statusCode < 200 || details.statusCode >= 300) return;

      const contentType = details.responseHeaders?.find(
        (h) => h.name.toLowerCase() === 'content-type'
      )?.value;

      // Path A: L2 Subtitle file or subtitle playlist
      if (settings.preferNativeTracks && settings.enableNetworkSniffer) {
        const kind = isSniffableSubtitleRequest(details.url, contentType);
        if (kind) {
          const rt = getOrCreateTabRuntime(details.tabId);
          if (rt.sniffedUrls.has(details.url)) return;
          rt.sniffedUrls.add(details.url);
          void handleSniffedSubtitle(details.tabId, details.url, kind).catch(() => {});
          return;
        }
      }

      // Path B: L3-VOD HLS Media Playlist (.m3u8) for future audio look-ahead pre-subbing (e.g. Kick VOD)
      if (settings.subbedSync.enableVodAudioLookahead && isSniffableMediaPlaylistRequest(details.url, contentType)) {
        const rt = getOrCreateTabRuntime(details.tabId);
        // Prefer master playlist URL over sub-variant when first discovered
        if (!rt.hlsMediaPlaylistUrl || /master\.m3u8/i.test(details.url)) {
          rt.hlsMediaPlaylistUrl = details.url;
          broadcastSessionToUi(details.tabId);
        }
      }
    },
    {
      urls: ['<all_urls>'],
      types: ['xmlhttprequest', 'other', 'media']
    },
    ['responseHeaders']
  );

  // 3. One-shot RPCs from UI pages + Events from Offscreen Document
  chrome.runtime.onMessage.addListener(
    (rawMsg: UiRequest | OffscreenToBgMessage, _sender, sendResponse) => {
      if (rawMsg.type.startsWith('OFFSCREEN_')) {
        const ev = rawMsg as OffscreenToBgMessage;
        if (ev.type === 'OFFSCREEN_ASR_PARTIAL') {
          const rt = getOrCreateTabRuntime(ev.tabId);
          void rt.scheduler.handlePartial({
            cueId: ev.cueId,
            text: ev.text,
            hintedLang: ev.lang,
            startMs: ev.timestampMs,
            sourceType: 'L3_ASR'
          });
        } else if (ev.type === 'OFFSCREEN_ASR_FINAL') {
          const rt = getOrCreateTabRuntime(ev.tabId);
          rt.scheduler.handleFinal({
            cueId: ev.cueId,
            text: ev.text,
            hintedLang: ev.lang,
            startMs: ev.startMs,
            endMs: ev.endMs,
            sourceType: 'L3_ASR'
          });
        } else if (ev.type === 'OFFSCREEN_ASR_ERROR') {
          session = { ...session, lastError: ev.error };
          if (ev.fatal) {
            session = {
              ...session,
              isCapturingAudio: false,
              mode: 'idle',
              liveTimeShiftActive: false,
              liveTimeShiftSec: 0
            };
            void closeOffscreenDocument();
          }
          void persistSession();
        } else if (ev.type === 'OFFSCREEN_CAPTURE_STOPPED') {
          if (session.activeTabId === ev.tabId) {
            session = {
              ...session,
              isCapturingAudio: false,
              mode: 'idle',
              pageAudioMuted: false,
              liveTimeShiftActive: false,
              liveTimeShiftSec: 0,
              lastError: ev.reason
            };
            void persistSession();
          }
        }
        return false;
      }

      const req = rawMsg as UiRequest;
      void (async (): Promise<UiResponse> => {
        try {
          switch (req.type) {
            case 'GET_STATUS': {
              settings = await loadSettings();
              const targetTabId = req.tabId ?? session.activeTabId;
              const rt = targetTabId !== null ? tabRuntimes.get(targetTabId) : undefined;
              const progress = rt?.pretranslator.getProgress() ?? { translated: 0, total: 0 };
              const bufStatus = rt?.pretranslator.getBufferStatus(
                rt.currentPlaybackTimeMs,
                settings.subbedSync.bufferLockLeadSec
              );
              return {
                ok: true,
                status: {
                  session: buildTabSessionState(targetTabId),
                  settings,
                  activeTabId: targetTabId,
                  hasPrimaryVideo: Boolean(rt && rt.primaryFrameId !== null),
                  hasVodMediaStream: Boolean(rt && (rt.hlsMediaPlaylistUrl || rt.primaryFrameId !== null)),
                  bufferedAheadSec: bufStatus?.bufferedAheadSec ?? 0,
                  transcriptCount: rt ? rt.timeline.size() : 0,
                  availableTracks: rt ? Array.from(rt.availableTracks.values()) : [],
                  activeTrackId: rt?.activeTrackId ?? null,
                  pretranslatedCount: progress.translated,
                  totalTrackCues: progress.total,
                  cacheStats: translationCache.getStatsSync()
                }
              };
            }

            case 'START_LIVE_CAPTURE': {
              await startLiveCapture(req.tabId, req.streamId);
              return { ok: true };
            }

            case 'STOP_LIVE_CAPTURE': {
              await stopLiveCapture();
              return { ok: true };
            }

            case 'START_VOD_LOOKAHEAD': {
              await startVodAudioLookahead(req.tabId);
              return { ok: true };
            }

            case 'STOP_VOD_LOOKAHEAD': {
              stopVodAudioLookahead(req.tabId);
              return { ok: true };
            }

            case 'TOGGLE_MUTE_PAGE': {
              session = { ...session, pageAudioMuted: req.muted };
              await persistSession();
              if (session.isCapturingAudio) {
                await sendToOffscreen({ type: 'OFFSCREEN_SET_MUTE_PAGE', muted: req.muted });
              }
              return { ok: true };
            }

            case 'SELECT_SUBTITLE_TRACK': {
              await activateTrack(req.tabId, req.trackId);
              return { ok: true };
            }

            case 'DISABLE_NATIVE_TRACK': {
              const rt = tabRuntimes.get(req.tabId);
              if (rt) {
                rt.nativeTrackDisabled = true;
                rt.pretranslator.clear();
                rt.activeTrackId = null;
                rt.activeTrackMode = null;
                rt.timeline.clear();
                dispatchClearToTab(req.tabId);
                broadcastSessionToUi(req.tabId);
              }
              return { ok: true };
            }

            case 'GET_SETTINGS': {
              settings = await loadSettings();
              return { ok: true, settings };
            }

            case 'UPDATE_SETTINGS': {
              const next = await saveSettings(req.patch);
              await syncSettingsToAllRuntimes(next);
              return { ok: true, settings: next };
            }

            case 'EXPORT_SETTINGS': {
              settings = await loadSettings();
              return { ok: true, exportedJson: exportSettingsJson(settings) };
            }

            case 'IMPORT_SETTINGS': {
              const next = await replaceSettingsFromJson(req.rawJson);
              await syncSettingsToAllRuntimes(next);
              return { ok: true, settings: next };
            }

            case 'FETCH_OMLX_MODELS': {
              settings = await loadSettings();
              const models = await fetchOmlxModels({
                baseUrl: req.baseUrl ?? settings.endpoint.baseUrl,
                apiKey: req.apiKey ?? settings.endpoint.apiKey,
                timeoutMs: settings.endpoint.timeoutMs
              });
              return { ok: true, models };
            }

            case 'HEALTH_CHECK': {
              settings = await loadSettings();
              const health = await healthCheckOmlx({
                baseUrl: req.baseUrl ?? settings.endpoint.baseUrl,
                apiKey: req.apiKey ?? settings.endpoint.apiKey,
                timeoutMs: settings.endpoint.timeoutMs
              });
              return { ok: true, health };
            }

            case 'WARMUP_MODEL': {
              settings = await loadSettings();
              await maybeWarmupModel(true);
              return { ok: true };
            }

            case 'GET_CACHE_STATS': {
              const cacheStats = await translationCache.getStats();
              return { ok: true, cacheStats };
            }

            case 'CLEAR_TRANSLATION_CACHE': {
              await translationCache.clear();
              const cacheStats = await translationCache.getStats();
              return { ok: true, cacheStats };
            }

            case 'RUN_BENCHMARK': {
              settings = await loadSettings();
              const report = await runTranslationBenchmark({
                candidates: req.candidates,
                endpointBaseUrl: settings.endpoint.baseUrl,
                glossary: settings.glossary,
                createRunner: (spec) => {
                  if (spec.engine === 'chrome-translator') {
                    return chromeTranslator;
                  }
                  return new OmlxOpenAiCompatProvider({
                    id: `bench:${spec.model}:${spec.preset}`,
                    tier: 'quality',
                    endpoint: settings.endpoint,
                    model: spec.model,
                    preset: spec.preset,
                    customPromptTemplate: settings.qualityMt.customPromptTemplate,
                    temperature: settings.qualityMt.temperature,
                    enableStreaming: true
                  });
                }
              });
              return { ok: true, report };
            }

            case 'GET_TRANSCRIPT': {
              const tid = req.tabId ?? session.activeTabId;
              const rt = tid !== null ? tabRuntimes.get(tid) : undefined;
              return { ok: true, cues: rt ? rt.timeline.getAll() : [] };
            }

            case 'CLEAR_TRANSCRIPT': {
              const tid = req.tabId ?? session.activeTabId;
              const rt = tid !== null ? tabRuntimes.get(tid) : undefined;
              if (rt && tid !== null) {
                rt.pretranslator.clear();
                rt.activeTrackId = null;
                rt.activeTrackMode = null;
                rt.scheduler.resetSession();
                dispatchClearToTab(tid);
                broadcastSessionToUi(tid);
              }
              return { ok: true };
            }

            case 'OPEN_PIP_ACTIVE_TAB': {
              const rt = tabRuntimes.get(req.tabId);
              const framePort =
                (rt?.primaryFrameId !== null && rt?.primaryFrameId !== undefined
                  ? rt.ports.get(rt.primaryFrameId)
                  : undefined) ?? rt?.ports.get(0);
              if (!framePort) {
                return { ok: false, error: '当前页面未连接字幕渲染器，请刷新网页后重试' };
              }
              safePost(framePort, { type: 'COMMAND_OPEN_PIP' });
              return { ok: true };
            }

            case 'SEEK_ACTIVE_TAB': {
              const rt = tabRuntimes.get(req.tabId);
              if (rt) {
                rt.currentPlaybackTimeMs = req.timeMs;
                if (rt.pretranslator.hasTrack()) {
                  rt.pretranslator.updatePlaybackTime(req.timeMs, true);
                }
                const framePort =
                  rt.primaryFrameId !== null
                    ? rt.ports.get(rt.primaryFrameId)
                    : rt.ports.get(0);
                if (framePort) {
                  safePost(framePort, { type: 'COMMAND_SEEK_VIDEO', timeMs: req.timeMs });
                }
              }
              return { ok: true };
            }

            default:
              return { ok: false, error: '未知指令' };
          }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      })().then(sendResponse);

      return true;
    }
  );

  // 4. Global keyboard shortcuts
  chrome.commands.onCommand.addListener(async (command) => {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab?.id) return;

    if (command === 'toggle-live-capture') {
      if (session.isCapturingAudio && session.activeTabId === activeTab.id) {
        await stopLiveCapture();
      } else {
        try {
          await startLiveCapture(activeTab.id);
        } catch (err) {
          session = {
            ...session,
            lastError: err instanceof Error ? err.message : String(err)
          };
          await persistSession();
        }
      }
      return;
    }

    if (command === 'cycle-display-mode') {
      settings = await loadSettings();
      const idx = DISPLAY_MODE_CYCLE.indexOf(settings.displayMode);
      const nextMode = DISPLAY_MODE_CYCLE[(idx + 1) % DISPLAY_MODE_CYCLE.length]!;
      const next = await saveSettings({ displayMode: nextMode });
      await syncSettingsToAllRuntimes(next);
    }
  });

  // 5. Automatic resource cleanup on full page navigation, tab close & Mac idle/lock
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') {
      const isLiveHere = session.isCapturingAudio && session.activeTabId === tabId;
      if (isLiveHere) return;
      const rt = tabRuntimes.get(tabId);
      if (rt) {
        rt.currentVideoKey = '';
        rt.currentPlaybackTimeMs = 0;
        resetTabNativeTracks(tabId, true);
      }
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    const rt = tabRuntimes.get(tabId);
    if (rt) {
      rt.vodScheduler.clear();
      rt.pretranslator.clear();
      rt.scheduler.resetSession();
      tabRuntimes.delete(tabId);
    }
    if (session.activeTabId === tabId && session.isCapturingAudio) {
      void stopLiveCapture();
    }
  });

  chrome.idle.onStateChanged.addListener((newState) => {
    if ((newState === 'idle' || newState === 'locked') && session.isCapturingAudio) {
      void stopLiveCapture();
    }
  });
});

function safePost(port: chrome.runtime.Port, msg: BgToContentMessage): void {
  try {
    port.postMessage(msg);
  } catch {
    // Port disconnected
  }
}

function safePostUi(port: chrome.runtime.Port, msg: Record<string, unknown>): void {
  try {
    port.postMessage(msg);
  } catch {
    // Port disconnected
  }
}

async function fetchBinarySegment(
  url: string,
  externalSignal?: AbortSignal
): Promise<Uint8Array | null> {
  const timeoutSignal = AbortSignal.timeout(15_000);
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : timeoutSignal;
  try {
    let res = await fetch(url, { credentials: 'omit', signal });
    if (!res.ok && (res.status === 401 || res.status === 403)) {
      res = await fetch(url, { credentials: 'include', signal });
    }
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

async function fetchSubtitleTextFromBackground(
  url: string,
  platform?: 'youtube' | 'bilibili' | 'generic'
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const firstMode: RequestCredentials = platform === 'youtube' ? 'include' : 'omit';
    let res = await fetch(url, { credentials: firstMode, signal: controller.signal });
    if (!res.ok && (res.status === 401 || res.status === 403) && firstMode === 'omit') {
      res = await fetch(url, { credentials: 'include', signal: controller.signal });
    }
    if (!res.ok) return null;
    const text = await res.text();
    return text.trim().length > 0 ? text : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAndMergeHlsVttSegments(
  segmentUrls: string[],
  language: string
): Promise<ParsedCueSeed[]> {
  const merged: ParsedCueSeed[] = [];
  const seenKeys = new Set<string>();
  const batchSize = 6;

  for (let i = 0; i < segmentUrls.length; i += batchSize) {
    const batch = segmentUrls.slice(i, i + batchSize);
    const texts = await Promise.all(
      batch.map((segUrl) => fetchSubtitleTextFromBackground(segUrl, 'generic'))
    );
    for (const text of texts) {
      if (!text) continue;
      const parsed = parseSubtitlePayload({
        format: 'vtt',
        rawBody: text,
        language,
        sourceType: 'L2_SNIFF'
      });
      for (const seed of parsed) {
        const dedupeKey = `${Math.round(seed.startMs / 100)}:${seed.sourceText}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        merged.push({
          ...seed,
          id: `hls-${merged.length + 1}-${seed.startMs}`
        });
      }
    }
  }

  return merged.sort((a, b) => a.startMs - b.startMs);
}

function inferLangFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const qp = u.searchParams.get('lang') || u.searchParams.get('language');
    if (qp) return qp;
    const path = u.pathname.toLowerCase();
    if (/(?:^|[/._-])(zh|zh-cn|zh-hans|zh-hant|chs|cht)(?:[/._-]|$)/.test(path)) return 'zh';
    if (/(?:^|[/._-])(en|en-us|en-gb|eng)(?:[/._-]|$)/.test(path)) return 'en';
  } catch {
    // ignore
  }
  return 'auto';
}

function extractUrlFilename(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop() ?? u.hostname;
    return seg.length > 28 ? `${seg.slice(0, 25)}...` : seg;
  } catch {
    return 'subtitle';
  }
}

function simpleHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
