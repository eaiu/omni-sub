import type {
  BilingualPolicy,
  DomainHint,
  LangCode,
  SubtitleCue,
  SubtitleSourceType,
  TargetLang
} from '@omni-sub/protocol';
import type { PackedBatchItem } from './batch-protocol.js';
import type { HistoryTurn } from './context-window.js';
import type { TranslationRunner } from './dual-track-scheduler.js';
import { LanguageRouter, type TranslationDirection } from './language-router.js';
import { cleanTranslatedOutput } from './postprocess.js';
import { CircuitBreaker, isAbortError } from './resilience.js';
import { TimelineStore } from './timeline-store.js';
import {
  buildTranslationCacheKey,
  hashGlossary,
  TwoTierTranslationCache
} from './translation-cache.js';

export interface TrackCueSeed {
  id: string;
  startMs: number;
  endMs?: number;
  sourceText: string;
  sourceLang: LangCode;
  sourceType: SubtitleSourceType;
}

export interface LookaheadConfig {
  bilingualPolicy: BilingualPolicy;
  glossary?: Record<string, string>;
  domainHint?: DomainHint;
  /** Seconds ahead of playback position to pre-translate aggressively (default: 60s) */
  lookaheadSec: number;
  /** Seconds behind playback position to include when seeking mid-sentence (default: 3s) */
  lookbehindSec?: number;
  /** Number of preceding translated cues to feed as rolling context */
  contextWindowSize: number;
  /** Parallel in-flight jobs (default: 2 for packed batches, 3 for single-cue mode) */
  concurrency?: number;
  /** Enable packed multi-cue batch translation for 4x-8x throughput (default: true) */
  enableBatchTranslation?: boolean;
  /** Number of cues packed per batch request (default: 6) */
  batchSize?: number;
  /** Gently pre-translate remaining VOD cues in background once look-ahead window is ready */
  enableBackgroundPrefetch?: boolean;
  /** Hard cap on total cues prefetched in background (protects 10-hour VODs, default: 1200) */
  maxBackgroundPrefetchCues?: number;
}

export interface BufferLockStatus {
  /** True when every cue inside [playbackTimeMs - 1s, playbackTimeMs + leadSec] is translated */
  ready: boolean;
  translatedInLead: number;
  totalInLead: number;
  /** Contiguous translated lead ahead of playbackTimeMs (seconds) */
  bufferedAheadSec: number;
}

export interface LookaheadPretranslatorDeps {
  provider: TranslationRunner;
  timelineStore: TimelineStore;
  translationCache?: TwoTierTranslationCache;
  languageRouter?: LanguageRouter;
  circuitBreaker?: CircuitBreaker;
  onBatchSync: (cues: SubtitleCue[]) => void;
  onCueReady: (cue: SubtitleCue) => void;
  onProgress?: (translated: number, total: number) => void;
  onSuccess?: () => void;
  onError?: (err: Error, cueId: string) => void;
}

interface InFlightGroup {
  jobKey: string;
  indices: number[];
  cueIds: string[];
  tier: 'urgent' | 'lookahead' | 'background';
  abort: AbortController;
}

function guessInitialTargetLang(sourceLang: LangCode, policy: BilingualPolicy): TargetLang {
  if (policy === 'zh-to-en') return 'en';
  if (policy === 'en-to-zh' || policy === 'zh-skip-translation') return 'zh';
  return sourceLang === 'zh' ? 'en' : 'zh';
}

/**
 * Three-Tier Zero-Wait Look-ahead Pre-Translation Engine for L1/L2 native tracks & L3-VOD look-ahead:
 * - Hydration: Bulk-reads L0 memory + L1 persistent IndexedDB cache on track load (0ms replay!).
 * - Tier 0 (Urgent `[t-3s, t+12s]`): Streams immediate on-screen lines first (~250ms TTFT on cold seek).
 * - Tier 1 (Lookahead `[t+12s, t+lookaheadSec]`): Packs 6-8 consecutive cues per SSE batch request
 *   (4x-8x faster throughput with full cross-sentence coherence & automatic missing-line repair).
 * - Tier 2 (Background Prefetch): Optionally pre-translates the rest of the VOD at low priority
 *   while GPU is idle, preempted instantaneously via AbortController on user seek!
 */
export class LookaheadPretranslator {
  private provider: TranslationRunner;
  private readonly timeline: TimelineStore;
  private readonly cache: TwoTierTranslationCache;
  private readonly languageRouter: LanguageRouter;
  private readonly breaker: CircuitBreaker;
  private config: LookaheadConfig;
  private glossaryHash: string;

  private trackId: string | null = null;
  private seeds: TrackCueSeed[] = [];
  private seedIdSet = new Set<string>();
  private translatedIds = new Set<string>();
  private translatedTexts = new Map<string, string>();
  private failedIds = new Set<string>();
  private revisionCounter = new Map<string, number>();
  private inFlightCueIds = new Set<string>();
  private inFlightGroups = new Map<string, InFlightGroup>();

  private currentTimeMs = 0;
  private generation = 0;
  private jobSeq = 0;
  private hydrating = false;

  constructor(private readonly deps: LookaheadPretranslatorDeps, config: LookaheadConfig) {
    this.provider = deps.provider;
    this.timeline = deps.timelineStore;
    this.cache = deps.translationCache ?? new TwoTierTranslationCache();
    this.languageRouter = deps.languageRouter ?? new LanguageRouter();
    this.breaker = deps.circuitBreaker ?? new CircuitBreaker(4, 5000);
    this.config = config;
    this.glossaryHash = hashGlossary(config.glossary);
  }

  getActiveTrackId(): string | null {
    return this.trackId;
  }

  getProgress(): { translated: number; total: number } {
    return {
      translated: this.translatedIds.size,
      total: this.seeds.length
    };
  }

  hasTrack(): boolean {
    return this.trackId !== null && this.seeds.length > 0;
  }

  /**
   * Computes whether the upcoming `leadSec` window ahead of `playbackTimeMs` is 100% translated
   * (used by Subbed-Sync Buffer Lock to pause briefly on uncached start/seek and auto-resume).
   */
  getBufferStatus(playbackTimeMs: number, leadSec: number): BufferLockStatus {
    if (!this.hasTrack()) {
      return { ready: true, translatedInLead: 0, totalInLead: 0, bufferedAheadSec: 0 };
    }
    const leadStart = Math.max(0, playbackTimeMs - 1000);
    const leadEnd = playbackTimeMs + Math.max(2, leadSec) * 1000;

    let totalInLead = 0;
    let translatedInLead = 0;
    let contiguousReadyEndMs = playbackTimeMs;
    let hitUntranslated = false;

    for (const seed of this.seeds) {
      const cueEnd = seed.endMs ?? seed.startMs + 3500;
      if (cueEnd < leadStart) continue;

      const isDone = this.translatedIds.has(seed.id);
      if (seed.startMs <= leadEnd) {
        totalInLead += 1;
        if (isDone) translatedInLead += 1;
      }

      if (!hitUntranslated && cueEnd >= playbackTimeMs) {
        if (isDone) {
          contiguousReadyEndMs = Math.max(contiguousReadyEndMs, cueEnd);
        } else {
          hitUntranslated = true;
        }
      }
    }

    const bufferedAheadSec = Math.max(
      0,
      Math.round((contiguousReadyEndMs - playbackTimeMs) / 1000)
    );
    return {
      ready: !this.hydrating && (totalInLead === 0 || translatedInLead >= totalInLead),
      translatedInLead,
      totalInLead,
      bufferedAheadSec
    };
  }

  /**
   * Loads a full parsed subtitle track, hydrates cached translations from L0+L1 persistent cache
   * in ONE bulk read, syncs the timeline, and kicks off 3-tier look-ahead pre-translation.
   */
  loadTrack(trackId: string, rawSeeds: TrackCueSeed[], initialTimeMs = 0): void {
    this.abortAllInFlight();
    this.generation += 1;
    const gen = this.generation;
    this.trackId = trackId;
    this.currentTimeMs = Math.max(0, initialTimeMs);
    this.translatedIds.clear();
    this.translatedTexts.clear();
    this.failedIds.clear();
    this.revisionCounter.clear();
    this.seedIdSet.clear();
    this.languageRouter.reset();
    this.breaker.reset();

    this.seeds = rawSeeds
      .filter((s) => s.sourceText.trim().length > 0)
      .map((s) => ({ ...s, sourceText: s.sourceText.trim() }))
      .sort((a, b) => a.startMs - b.startMs);
    for (const s of this.seeds) this.seedIdSet.add(s.id);

    this.timeline.clear();

    const initialCues: SubtitleCue[] = [];
    for (const seed of this.seeds) {
      const targetLang = guessInitialTargetLang(seed.sourceLang, this.config.bilingualPolicy);
      const cacheKey = buildTranslationCacheKey({
        modelId: this.provider.id,
        targetLang,
        glossaryHash: this.glossaryHash,
        sourceText: seed.sourceText
      });
      const memHit =
        this.cache.getSync(cacheKey) ?? this.timeline.getCachedTranslation(cacheKey);
      const rev = this.nextRevision(seed.id);

      const cue: SubtitleCue = memHit
        ? {
            id: seed.id,
            revision: rev,
            stage: 'final',
            startMs: seed.startMs,
            endMs: seed.endMs,
            sourceLang: seed.sourceLang,
            targetLang,
            sourceText: seed.sourceText,
            translatedText: memHit,
            sourceType: seed.sourceType,
            latencyMs: 0
          }
        : {
            id: seed.id,
            revision: rev,
            stage: 'interim',
            startMs: seed.startMs,
            endMs: seed.endMs,
            sourceLang: seed.sourceLang,
            targetLang,
            sourceText: seed.sourceText,
            sourceType: seed.sourceType
          };

      if (memHit) {
        this.translatedIds.add(seed.id);
        this.translatedTexts.set(seed.id, memHit);
      }

      this.timeline.upsert(cue);
      initialCues.push(cue);
    }

    this.deps.onBatchSync(initialCues);
    this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);

    // Bulk-hydrate L1 persistent cache (IndexedDB) before hitting local LLM!
    void this.hydrateFromPersistentCacheAndSchedule(gen);
  }

  /**
   * Incrementally appends newly transcribed future VOD audio cues into an active track
   * (used by L3-VOD Audio Look-Ahead) without disturbing already-translated cues!
   */
  appendSeeds(trackId: string, incoming: TrackCueSeed[], currentTimeMs?: number): void {
    const cleanIncoming = incoming
      .filter((s) => s.sourceText.trim().length > 0)
      .map((s) => ({ ...s, sourceText: s.sourceText.trim() }));
    if (cleanIncoming.length === 0) return;

    if (this.trackId !== trackId) {
      this.loadTrack(trackId, cleanIncoming, currentTimeMs ?? this.currentTimeMs);
      return;
    }

    if (currentTimeMs !== undefined) {
      this.currentTimeMs = Math.max(0, currentTimeMs);
    }

    const added: TrackCueSeed[] = [];
    for (const seed of cleanIncoming) {
      if (this.seedIdSet.has(seed.id)) continue;
      this.seedIdSet.add(seed.id);
      this.seeds.push(seed);
      added.push(seed);
    }
    if (added.length === 0) return;

    this.seeds.sort((a, b) => a.startMs - b.startMs);

    for (const seed of added) {
      const targetLang = guessInitialTargetLang(seed.sourceLang, this.config.bilingualPolicy);
      const cacheKey = buildTranslationCacheKey({
        modelId: this.provider.id,
        targetLang,
        glossaryHash: this.glossaryHash,
        sourceText: seed.sourceText
      });
      const memHit =
        this.cache.getSync(cacheKey) ?? this.timeline.getCachedTranslation(cacheKey);
      const cue: SubtitleCue = memHit
        ? {
            id: seed.id,
            revision: this.nextRevision(seed.id),
            stage: 'final',
            startMs: seed.startMs,
            endMs: seed.endMs,
            sourceLang: seed.sourceLang,
            targetLang,
            sourceText: seed.sourceText,
            translatedText: memHit,
            sourceType: seed.sourceType,
            latencyMs: 0
          }
        : {
            id: seed.id,
            revision: this.nextRevision(seed.id),
            stage: 'interim',
            startMs: seed.startMs,
            endMs: seed.endMs,
            sourceLang: seed.sourceLang,
            targetLang,
            sourceText: seed.sourceText,
            sourceType: seed.sourceType
          };

      if (memHit) {
        this.translatedIds.add(seed.id);
        this.translatedTexts.set(seed.id, memHit);
      }
      this.timeline.upsert(cue);
      this.deps.onCueReady(cue);
    }

    this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);
    const gen = this.generation;
    void this.hydrateFromPersistentCacheAndSchedule(gen);
  }

  private async hydrateFromPersistentCacheAndSchedule(gen: number): Promise<void> {
    this.hydrating = true;
    try {
      const uncachedMeta: Array<{
        seed: TrackCueSeed;
        targetLang: TargetLang;
        cacheKey: string;
      }> = [];

      for (const seed of this.seeds) {
        if (this.translatedIds.has(seed.id)) continue;
        const targetLang = guessInitialTargetLang(seed.sourceLang, this.config.bilingualPolicy);
        const cacheKey = buildTranslationCacheKey({
          modelId: this.provider.id,
          targetLang,
          glossaryHash: this.glossaryHash,
          sourceText: seed.sourceText
        });
        uncachedMeta.push({ seed, targetLang, cacheKey });
      }

      if (uncachedMeta.length > 0 && this.cache.isEnabled()) {
        const hits = await this.cache.getBatchAsync(uncachedMeta.map((m) => m.cacheKey));
        if (gen !== this.generation) return;

        let restoredCount = 0;
        for (const item of uncachedMeta) {
          const hit = hits.get(item.cacheKey);
          if (!hit) continue;
          this.translatedIds.add(item.seed.id);
          this.translatedTexts.set(item.seed.id, hit);
          this.timeline.setCachedTranslation(item.cacheKey, hit);
          const cue: SubtitleCue = {
            id: item.seed.id,
            revision: this.nextRevision(item.seed.id),
            stage: 'final',
            startMs: item.seed.startMs,
            endMs: item.seed.endMs,
            sourceLang: item.seed.sourceLang,
            targetLang: item.targetLang,
            sourceText: item.seed.sourceText,
            translatedText: hit,
            sourceType: item.seed.sourceType,
            latencyMs: 0
          };
          this.timeline.upsert(cue);
          restoredCount += 1;
        }

        if (restoredCount > 0) {
          // Single bulk sync to Content + SidePanel for 0ms instant restore!
          this.deps.onBatchSync(this.timeline.getAll());
          this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);
        }
      }
    } finally {
      if (gen === this.generation) {
        this.hydrating = false;
        this.schedule();
      }
    }
  }

  /**
   * Updates current video playback timestamp. On seek, immediately aborts out-of-window
   * AND low-priority background prefetch jobs so the seek destination translates first.
   */
  updatePlaybackTime(timeMs: number, seeking = false): void {
    this.currentTimeMs = Math.max(0, timeMs);
    if (!this.hasTrack()) return;

    if (seeking) {
      const { windowStart, windowEnd } = this.getWindowBounds();
      for (const [jobKey, group] of this.inFlightGroups.entries()) {
        const overlapsWindow = group.indices.some((idx) => {
          const seed = this.seeds[idx];
          if (!seed) return false;
          const cueEnd = seed.endMs ?? seed.startMs + 4000;
          return cueEnd >= windowStart - 2000 && seed.startMs <= windowEnd;
        });

        if (group.tier === 'background' || !overlapsWindow) {
          group.abort.abort();
          this.inFlightGroups.delete(jobKey);
          for (const id of group.cueIds) {
            this.inFlightCueIds.delete(id);
          }
        }
      }
      this.failedIds.clear();
      this.breaker.reset();
    }

    this.schedule();
  }

  setProvider(provider: TranslationRunner, retranslate = true): void {
    const changed = this.provider.id !== provider.id;
    this.provider = provider;
    if (changed && retranslate && this.hasTrack()) {
      this.retranslateFromCurrentPosition();
    }
  }

  updateConfig(patch: Partial<LookaheadConfig>): void {
    const prev = this.config;
    this.config = { ...this.config, ...patch };
    if (patch.glossary !== undefined) {
      this.glossaryHash = hashGlossary(patch.glossary);
    }
    if (!this.hasTrack()) return;

    const needsRetranslate =
      (patch.bilingualPolicy !== undefined && patch.bilingualPolicy !== prev.bilingualPolicy) ||
      (patch.domainHint !== undefined && patch.domainHint !== prev.domainHint) ||
      (patch.glossary !== undefined &&
        JSON.stringify(patch.glossary) !== JSON.stringify(prev.glossary));

    if (needsRetranslate) {
      this.retranslateFromCurrentPosition();
    } else {
      this.failedIds.clear();
      this.schedule();
    }
  }

  retranslateFromCurrentPosition(): void {
    if (!this.hasTrack()) return;
    this.abortAllInFlight();
    this.generation += 1;
    const gen = this.generation;
    this.translatedIds.clear();
    this.translatedTexts.clear();
    this.failedIds.clear();
    this.languageRouter.reset();
    this.breaker.reset();
    this.deps.onProgress?.(0, this.seeds.length);
    void this.hydrateFromPersistentCacheAndSchedule(gen);
  }

  clear(): void {
    this.abortAllInFlight();
    this.generation += 1;
    this.hydrating = false;
    this.trackId = null;
    this.seeds = [];
    this.seedIdSet.clear();
    this.translatedIds.clear();
    this.translatedTexts.clear();
    this.failedIds.clear();
    this.revisionCounter.clear();
    this.languageRouter.reset();
    this.deps.onProgress?.(0, 0);
  }

  /** Waits until hydration and all in-flight pre-translation jobs settle (useful for tests). */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((this.hydrating || this.inFlightGroups.size > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private getWindowBounds(): { windowStart: number; urgentEnd: number; windowEnd: number } {
    const lookbehindMs = Math.max(0, (this.config.lookbehindSec ?? 3) * 1000);
    const lookaheadMs = Math.max(5, this.config.lookaheadSec) * 1000;
    const urgentSpanMs = Math.min(12_000, lookaheadMs);
    return {
      windowStart: Math.max(0, this.currentTimeMs - lookbehindMs),
      urgentEnd: this.currentTimeMs + urgentSpanMs,
      windowEnd: this.currentTimeMs + lookaheadMs
    };
  }

  private nextRevision(cueId: string): number {
    const next = (this.revisionCounter.get(cueId) ?? 0) + 1;
    this.revisionCounter.set(cueId, next);
    return next;
  }

  private abortAllInFlight(): void {
    for (const group of this.inFlightGroups.values()) {
      group.abort.abort();
    }
    this.inFlightGroups.clear();
    this.inFlightCueIds.clear();
  }

  private supportsPackedBatch(): boolean {
    return (
      this.config.enableBatchTranslation !== false &&
      typeof this.provider.translatePackedBatchStream === 'function'
    );
  }

  private schedule(): void {
    if (!this.hasTrack() || this.hydrating) return;
    if (!this.breaker.canAttempt()) return;

    const useBatch = this.supportsPackedBatch();
    const maxConcurrency = Math.max(1, this.config.concurrency ?? (useBatch ? 2 : 3));
    const batchSize = Math.max(2, Math.min(12, this.config.batchSize ?? 6));
    const gen = this.generation;

    while (this.inFlightGroups.size < maxConcurrency) {
      // Tier 0 & Tier 1: Lookahead window [windowStart, windowEnd]
      const nextWindowIndices = this.pickNextWindowIndices(useBatch ? batchSize : 1);
      if (nextWindowIndices.length > 0) {
        const { urgentEnd } = this.getWindowBounds();
        const firstSeed = this.seeds[nextWindowIndices[0]!]!;
        const tier: 'urgent' | 'lookahead' =
          firstSeed.startMs <= urgentEnd ? 'urgent' : 'lookahead';

        // For urgent on-screen cue right after seek, keep pack tight (max 3) for ultra-fast TTFT!
        const finalIndices =
          tier === 'urgent' && useBatch && nextWindowIndices.length > 3
            ? nextWindowIndices.slice(0, 3)
            : nextWindowIndices;

        this.launchGroup(finalIndices, tier, gen);
        continue;
      }

      // Tier 2: Gentle speculative background prefetch of the rest of the video (concurrency = 1)
      if (
        this.config.enableBackgroundPrefetch === true &&
        this.inFlightGroups.size === 0 &&
        this.translatedIds.size < (this.config.maxBackgroundPrefetchCues ?? 1200)
      ) {
        const bgIndices = this.pickBackgroundPrefetchIndices(useBatch ? batchSize : 1);
        if (bgIndices.length > 0) {
          this.launchGroup(bgIndices, 'background', gen);
          continue;
        }
      }

      break;
    }
  }

  private pickNextWindowIndices(limit: number): number[] {
    const { windowStart, windowEnd } = this.getWindowBounds();
    const scanFromTime = Math.max(0, windowStart - 10_000);
    let lo = 0;
    let hi = this.seeds.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.seeds[mid]!.startMs < scanFromTime) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const picked: number[] = [];
    for (let i = lo; i < this.seeds.length && picked.length < limit; i++) {
      const seed = this.seeds[i]!;
      if (seed.startMs > windowEnd) break;
      const cueEnd = seed.endMs ?? seed.startMs + 4000;
      if (cueEnd < windowStart) continue;
      if (this.isSeedDoneOrBusy(seed.id)) continue;
      picked.push(i);
    }
    return picked;
  }

  private pickBackgroundPrefetchIndices(limit: number): number[] {
    // Prefer cues right after the current lookahead window first, then wrap around to earlier cues
    const { windowEnd } = this.getWindowBounds();
    const picked: number[] = [];

    for (let i = 0; i < this.seeds.length && picked.length < limit; i++) {
      const seed = this.seeds[i]!;
      if (seed.startMs < windowEnd) continue;
      if (this.isSeedDoneOrBusy(seed.id)) continue;
      picked.push(i);
    }

    if (picked.length > 0) return picked;

    for (let i = 0; i < this.seeds.length && picked.length < limit; i++) {
      const seed = this.seeds[i]!;
      if (this.isSeedDoneOrBusy(seed.id)) continue;
      picked.push(i);
    }
    return picked;
  }

  private isSeedDoneOrBusy(cueId: string): boolean {
    return (
      this.translatedIds.has(cueId) ||
      this.inFlightCueIds.has(cueId) ||
      this.failedIds.has(cueId)
    );
  }

  private launchGroup(
    indices: number[],
    tier: 'urgent' | 'lookahead' | 'background',
    gen: number
  ): void {
    const jobKey = `job-${++this.jobSeq}`;
    const abort = new AbortController();
    const cueIds = indices.map((idx) => this.seeds[idx]!.id);
    for (const id of cueIds) this.inFlightCueIds.add(id);

    this.inFlightGroups.set(jobKey, { jobKey, indices, cueIds, tier, abort });

    if (indices.length > 1 && this.supportsPackedBatch()) {
      void this.processPackedGroup(jobKey, indices, abort, gen);
    } else {
      void this.processSingleIndex(jobKey, indices[0]!, abort, gen);
    }
  }

  private buildRollingHistory(index: number): HistoryTurn[] {
    const windowSize = Math.max(0, this.config.contextWindowSize);
    if (windowSize === 0) return [];
    const history: HistoryTurn[] = [];
    const start = Math.max(0, index - windowSize);
    for (let i = start; i < index; i++) {
      const prev = this.seeds[i]!;
      const dst = this.translatedTexts.get(prev.id);
      if (dst) {
        history.push({ src: prev.sourceText, dst });
      }
    }
    return history;
  }

  private isCueNearPlayback(seed: TrackCueSeed): boolean {
    const cueEnd = seed.endMs ?? seed.startMs + 4000;
    return seed.startMs <= this.currentTimeMs + 2500 && cueEnd >= this.currentTimeMs - 1500;
  }

  private finalizeCue(
    seed: TrackCueSeed,
    direction: TranslationDirection,
    translatedText: string | undefined,
    latencyMs: number,
    cacheKey?: string
  ): void {
    if (translatedText) {
      this.translatedTexts.set(seed.id, translatedText);
      if (cacheKey) {
        this.cache.set(cacheKey, translatedText);
        this.timeline.setCachedTranslation(cacheKey, translatedText);
      }
    }
    this.translatedIds.add(seed.id);

    const finalCue: SubtitleCue = {
      id: seed.id,
      revision: this.nextRevision(seed.id),
      stage: 'final',
      startMs: seed.startMs,
      endMs: seed.endMs,
      sourceLang: direction.sourceLang,
      targetLang: direction.targetLang,
      sourceText: seed.sourceText,
      translatedText: translatedText || undefined,
      sourceType: seed.sourceType,
      latencyMs
    };
    if (this.timeline.upsert(finalCue)) {
      this.deps.onCueReady(finalCue);
    }
    this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);
  }

  private async processPackedGroup(
    jobKey: string,
    indices: number[],
    abort: AbortController,
    gen: number
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      // Resolve directions & handle cache hits / skip-translation items upfront
      const pendingByTarget = new Map<
        TargetLang,
        Array<{
          index: number;
          seed: TrackCueSeed;
          direction: TranslationDirection;
          cacheKey: string;
        }>
      >();

      for (const idx of indices) {
        if (gen !== this.generation || abort.signal.aborted) return;
        const seed = this.seeds[idx]!;
        const direction = await this.languageRouter.resolve(
          seed.sourceText,
          this.config.bilingualPolicy,
          seed.sourceLang
        );
        if (gen !== this.generation || abort.signal.aborted) return;

        if (!direction.shouldTranslate) {
          this.finalizeCue(seed, direction, undefined, 0);
          continue;
        }

        const cacheKey = buildTranslationCacheKey({
          modelId: this.provider.id,
          targetLang: direction.targetLang,
          glossaryHash: this.glossaryHash,
          sourceText: seed.sourceText
        });
        const cached =
          (await this.cache.getAsync(cacheKey)) ?? this.timeline.getCachedTranslation(cacheKey);
        if (gen !== this.generation || abort.signal.aborted) return;

        if (cached) {
          this.finalizeCue(seed, direction, cached, 0);
          continue;
        }

        const list = pendingByTarget.get(direction.targetLang) ?? [];
        list.push({ index: idx, seed, direction, cacheKey });
        pendingByTarget.set(direction.targetLang, list);
      }

      // Execute one packed batch request per targetLang bucket (almost always 1 bucket)
      for (const [targetLang, bucket] of pendingByTarget.entries()) {
        if (gen !== this.generation || abort.signal.aborted) return;

        if (bucket.length === 1) {
          const only = bucket[0]!;
          await this.translateSingleResolved(only.index, only.seed, only.direction, only.cacheKey, abort, gen);
          continue;
        }

        const items: PackedBatchItem[] = bucket.map((entry, pos) => ({
          index: pos + 1,
          id: entry.seed.id,
          text: entry.seed.sourceText
        }));
        const entryById = new Map(bucket.map((b) => [b.seed.id, b]));
        const completedInBatch = new Set<string>();
        const history = this.buildRollingHistory(bucket[0]!.index);

        const batchResult = await this.provider.translatePackedBatchStream!(
          items,
          {
            sourceLang: bucket[0]!.direction.sourceLang,
            targetLang,
            history,
            glossary: this.config.glossary,
            domainHint: this.config.domainHint
          },
          (cueId, translatedText) => {
            if (gen !== this.generation || abort.signal.aborted) return;
            const entry = entryById.get(cueId);
            if (!entry || completedInBatch.has(cueId)) return;
            const cleaned = cleanTranslatedOutput(translatedText);
            if (!cleaned) return;
            completedInBatch.add(cueId);
            this.finalizeCue(entry.seed, entry.direction, cleaned, Date.now() - startedAt, entry.cacheKey);
          },
          abort.signal
        );

        if (gen !== this.generation || abort.signal.aborted) return;

        // Flush any items returned in final map that weren't streamed via newline
        for (const entry of bucket) {
          if (completedInBatch.has(entry.seed.id)) continue;
          const raw = batchResult[entry.seed.id];
          const cleaned = raw ? cleanTranslatedOutput(raw) : '';
          if (cleaned) {
            completedInBatch.add(entry.seed.id);
            this.finalizeCue(entry.seed, entry.direction, cleaned, Date.now() - startedAt, entry.cacheKey);
          } else {
            // Transparent single-cue repair if the model skipped an index in batch output
            await this.translateSingleResolved(
              entry.index,
              entry.seed,
              entry.direction,
              entry.cacheKey,
              abort,
              gen
            );
          }
        }

        this.breaker.recordSuccess();
        this.deps.onSuccess?.();
      }
    } catch (err) {
      if (gen !== this.generation || abort.signal.aborted || isAbortError(err)) return;
      this.breaker.recordFailure();
      for (const idx of indices) {
        const seed = this.seeds[idx];
        if (seed && !this.translatedIds.has(seed.id)) {
          this.failedIds.add(seed.id);
        }
      }
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), jobKey);
    } finally {
      this.releaseGroup(jobKey, gen);
    }
  }

  private async processSingleIndex(
    jobKey: string,
    index: number,
    abort: AbortController,
    gen: number
  ): Promise<void> {
    const seed = this.seeds[index]!;
    try {
      const direction = await this.languageRouter.resolve(
        seed.sourceText,
        this.config.bilingualPolicy,
        seed.sourceLang
      );
      if (gen !== this.generation || abort.signal.aborted) return;

      if (!direction.shouldTranslate) {
        this.finalizeCue(seed, direction, undefined, 0);
        return;
      }

      const cacheKey = buildTranslationCacheKey({
        modelId: this.provider.id,
        targetLang: direction.targetLang,
        glossaryHash: this.glossaryHash,
        sourceText: seed.sourceText
      });
      const cached =
        (await this.cache.getAsync(cacheKey)) ?? this.timeline.getCachedTranslation(cacheKey);
      if (gen !== this.generation || abort.signal.aborted) return;

      if (cached) {
        this.finalizeCue(seed, direction, cached, 0);
        return;
      }

      await this.translateSingleResolved(index, seed, direction, cacheKey, abort, gen);
    } catch (err) {
      if (gen !== this.generation || abort.signal.aborted || isAbortError(err)) return;
      this.breaker.recordFailure();
      this.failedIds.add(seed.id);
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), seed.id);
    } finally {
      this.releaseGroup(jobKey, gen);
    }
  }

  private async translateSingleResolved(
    index: number,
    seed: TrackCueSeed,
    direction: TranslationDirection,
    cacheKey: string,
    abort: AbortController,
    gen: number
  ): Promise<void> {
    const startedAt = Date.now();
    const history = this.buildRollingHistory(index);
    const rawOutput = await this.provider.translateStream(
      seed.sourceText,
      {
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        history,
        glossary: this.config.glossary,
        domainHint: this.config.domainHint
      },
      (partialDelta) => {
        if (gen !== this.generation || abort.signal.aborted) return;
        if (!this.isCueNearPlayback(seed)) return;
        const cleanedPartial = cleanTranslatedOutput(partialDelta);
        if (!cleanedPartial) return;
        const draftCue: SubtitleCue = {
          id: seed.id,
          revision: this.nextRevision(seed.id),
          stage: 'draft',
          startMs: seed.startMs,
          endMs: seed.endMs,
          sourceLang: direction.sourceLang,
          targetLang: direction.targetLang,
          sourceText: seed.sourceText,
          translatedText: cleanedPartial,
          sourceType: seed.sourceType,
          latencyMs: Date.now() - startedAt
        };
        if (this.timeline.upsert(draftCue)) {
          this.deps.onCueReady(draftCue);
        }
      },
      abort.signal
    );

    if (gen !== this.generation || abort.signal.aborted) return;
    const cleaned = cleanTranslatedOutput(rawOutput);
    this.breaker.recordSuccess();
    this.deps.onSuccess?.();
    this.finalizeCue(seed, direction, cleaned || undefined, Date.now() - startedAt, cacheKey);
  }

  private releaseGroup(jobKey: string, gen: number): void {
    const group = this.inFlightGroups.get(jobKey);
    if (group) {
      for (const id of group.cueIds) {
        this.inFlightCueIds.delete(id);
      }
      this.inFlightGroups.delete(jobKey);
    }
    if (gen === this.generation) {
      this.schedule();
    }
  }
}
