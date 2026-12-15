import type {
  BilingualPolicy,
  DomainHint,
  LangCode,
  SubtitleCue,
  SubtitleSourceType,
  TargetLang
} from '@omni-sub/protocol';
import type { PackedBatchItem } from './batch-protocol.js';
import { ContextWindowManager, type HistoryTurn } from './context-window.js';
import { LanguageRouter } from './language-router.js';
import { cleanTranslatedOutput, DraftStabilizer, isHallucination } from './postprocess.js';
import { CircuitBreaker, isAbortError } from './resilience.js';
import { TimelineStore } from './timeline-store.js';
import {
  buildTranslationCacheKey,
  hashGlossary,
  TwoTierTranslationCache
} from './translation-cache.js';

export interface TranslationInvokeContext {
  sourceLang: LangCode;
  targetLang: TargetLang;
  history: HistoryTurn[];
  glossary?: Record<string, string>;
  domainHint?: DomainHint;
}

export interface TranslationRunner {
  readonly id: string;
  translateStream(
    text: string,
    ctx: TranslationInvokeContext,
    onDelta: (partial: string) => void,
    signal?: AbortSignal
  ): Promise<string>;
  /** Optional packed multi-cue SSE streaming batch translation (4x-8x faster for L1/L2 prefetch) */
  translatePackedBatchStream?(
    items: PackedBatchItem[],
    ctx: TranslationInvokeContext,
    onItemReady: (id: string, translatedText: string) => void,
    signal?: AbortSignal
  ): Promise<Record<string, string>>;
  /** Optional silent 1-token warmup to pre-load local weights & warm KV cache */
  warmup?(signal?: AbortSignal): Promise<void>;
}

export interface SchedulerRuntimeConfig {
  bilingualPolicy: BilingualPolicy;
  glossary?: Record<string, string>;
  domainHint?: DomainHint;
  contextWindowSize: number;
  /** Maximum queued quality-track tasks before dropping stale intermediate backlog */
  maxQualityQueueSize?: number;
}

export interface DualTrackSchedulerDeps {
  fastTrack?: TranslationRunner | null;
  qualityTrack: TranslationRunner;
  languageRouter?: LanguageRouter;
  timelineStore?: TimelineStore;
  translationCache?: TwoTierTranslationCache;
  contextWindow?: ContextWindowManager;
  circuitBreaker?: CircuitBreaker;
  onCueEmit: (cue: SubtitleCue) => void;
  onSuccess?: () => void;
  onError?: (err: Error, phase: 'fast' | 'quality') => void;
}

interface QueuedFinalJob {
  cueId: string;
  text: string;
  hintedLang: LangCode;
  startMs: number;
  endMs?: number;
  sourceType: SubtitleSourceType;
}

/**
 * Dual-Track Scheduler balancing latency and translation fidelity:
 * - Checks two-tier persistent cache (L0 RAM + L1 IndexedDB) before any LLM call.
 * - Fast track: translates live interim ASR drafts with <100ms latency & AbortController preemption,
 *   gracefully falling back to debounced quality-track preview when fastTrack is unavailable.
 * - Quality track: backpressure-guarded queue with rolling context + glossary + CircuitBreaker,
 *   replacing the draft cue in-place with monotonic revisions.
 */
export class DualTrackScheduler {
  readonly timeline: TimelineStore;
  readonly context: ContextWindowManager;
  readonly languageRouter: LanguageRouter;
  readonly cache: TwoTierTranslationCache;

  private fastTrack: TranslationRunner | null;
  private qualityTrack: TranslationRunner;
  private config: SchedulerRuntimeConfig;
  private glossaryHash: string;
  private readonly breaker: CircuitBreaker;
  private readonly stabilizer = new DraftStabilizer(140);
  private readonly revisionCounter = new Map<string, number>();

  private activeFastAbort: AbortController | null = null;
  private activeQualityAbort: AbortController | null = null;
  private lastFallbackDraftAt = 0;
  private qualityQueue: QueuedFinalJob[] = [];
  private isDrainingQuality = false;

  constructor(private readonly deps: DualTrackSchedulerDeps, config: SchedulerRuntimeConfig) {
    this.fastTrack = deps.fastTrack ?? null;
    this.qualityTrack = deps.qualityTrack;
    this.languageRouter = deps.languageRouter ?? new LanguageRouter();
    this.timeline = deps.timelineStore ?? new TimelineStore();
    this.cache = deps.translationCache ?? new TwoTierTranslationCache();
    this.context = deps.contextWindow ?? new ContextWindowManager(config.contextWindowSize);
    this.breaker = deps.circuitBreaker ?? new CircuitBreaker(4, 5000);
    this.config = config;
    this.glossaryHash = hashGlossary(config.glossary);
  }

  updateConfig(config: Partial<SchedulerRuntimeConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.contextWindowSize !== undefined) {
      this.context.setMaxSize(config.contextWindowSize);
    }
    if (config.glossary !== undefined) {
      this.glossaryHash = hashGlossary(config.glossary);
    }
  }

  setProviders(providers: {
    fastTrack?: TranslationRunner | null;
    qualityTrack?: TranslationRunner;
  }): void {
    if (providers.fastTrack !== undefined) {
      this.fastTrack = providers.fastTrack;
    }
    if (providers.qualityTrack !== undefined) {
      this.qualityTrack = providers.qualityTrack;
      this.breaker.reset();
    }
  }

  private nextRevision(cueId: string): number {
    const next = (this.revisionCounter.get(cueId) ?? 0) + 1;
    this.revisionCounter.set(cueId, next);
    return next;
  }

  private emitCue(cue: SubtitleCue): void {
    if (this.timeline.upsert(cue)) {
      this.deps.onCueEmit(cue);
    }
  }

  /**
   * Handle interim streaming ASR partial transcript.
   * Emits source immediately, then fires an abortable fast-track draft translation
   * (gracefully falling back to debounced quality-track preview if fastTrack is unavailable).
   */
  async handlePartial(params: {
    cueId: string;
    text: string;
    hintedLang?: LangCode;
    startMs: number;
    sourceType?: SubtitleSourceType;
  }): Promise<void> {
    const clean = params.text.trim();
    if (!clean || isHallucination(clean)) return;
    if (!this.stabilizer.shouldEmit(params.cueId, clean)) return;

    const direction = await this.languageRouter.resolve(
      clean,
      this.config.bilingualPolicy,
      params.hintedLang ?? 'auto'
    );

    const existing = this.timeline.getById(params.cueId);
    const sourceType = params.sourceType ?? 'L3_ASR';

    this.emitCue({
      id: params.cueId,
      revision: this.nextRevision(params.cueId),
      stage: 'interim',
      startMs: params.startMs,
      sourceLang: direction.sourceLang,
      targetLang: direction.targetLang,
      sourceText: clean,
      translatedText: existing?.translatedText,
      sourceType
    });

    if (!direction.shouldTranslate) return;

    let runner: TranslationRunner | null = this.fastTrack;
    if (!runner) {
      const now = Date.now();
      if (
        clean.length < 16 ||
        this.isDrainingQuality ||
        this.qualityQueue.length > 0 ||
        now - this.lastFallbackDraftAt < 750 ||
        !this.breaker.canAttempt(now)
      ) {
        return;
      }
      this.lastFallbackDraftAt = now;
      runner = this.qualityTrack;
    }

    // Check fast synchronous L0 cache first (prefers quality model cache hit when present!)
    const qualityCacheKey = buildTranslationCacheKey({
      modelId: this.qualityTrack.id,
      targetLang: direction.targetLang,
      glossaryHash: this.glossaryHash,
      sourceText: clean
    });
    const runnerCacheKey = buildTranslationCacheKey({
      modelId: runner.id,
      targetLang: direction.targetLang,
      glossaryHash: this.glossaryHash,
      sourceText: clean
    });
    const cached =
      this.cache.getSync(qualityCacheKey) ??
      this.cache.getSync(runnerCacheKey) ??
      this.timeline.getCachedTranslation(runnerCacheKey);
    if (cached) {
      this.emitCue({
        id: params.cueId,
        revision: this.nextRevision(params.cueId),
        stage: 'draft',
        startMs: params.startMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: clean,
        translatedText: cached,
        sourceType,
        latencyMs: 0
      });
      return;
    }

    this.activeFastAbort?.abort();
    const abort = new AbortController();
    this.activeFastAbort = abort;

    const startedAt = Date.now();
    try {
      const translated = await runner.translateStream(
        clean,
        {
          sourceLang: direction.sourceLang,
          targetLang: direction.targetLang,
          history: this.context.getHistory(),
          glossary: this.config.glossary,
          domainHint: this.config.domainHint
        },
        (partialDelta) => {
          if (abort.signal.aborted) return;
          const cleaned = cleanTranslatedOutput(partialDelta);
          if (!cleaned) return;
          this.emitCue({
            id: params.cueId,
            revision: this.nextRevision(params.cueId),
            stage: 'draft',
            startMs: params.startMs,
            sourceLang: direction.sourceLang,
            targetLang: direction.targetLang,
            sourceText: clean,
            translatedText: cleaned,
            sourceType,
            latencyMs: Date.now() - startedAt
          });
        },
        abort.signal
      );

      if (abort.signal.aborted) return;
      const cleanedFinal = cleanTranslatedOutput(translated);
      if (!cleanedFinal) return;
      this.cache.set(runnerCacheKey, cleanedFinal);
      this.timeline.setCachedTranslation(runnerCacheKey, cleanedFinal);
      this.breaker.recordSuccess();
      this.deps.onSuccess?.();

      const latest = this.timeline.getById(params.cueId);
      if (latest?.stage === 'final') return;

      this.emitCue({
        id: params.cueId,
        revision: this.nextRevision(params.cueId),
        stage: 'draft',
        startMs: params.startMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: clean,
        translatedText: cleanedFinal,
        sourceType,
        latencyMs: Date.now() - startedAt
      });
    } catch (err) {
      if (abort.signal.aborted || isAbortError(err)) return;
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), 'fast');
    }
  }

  /**
   * Enqueue a finalized sentence (from VAD/ASR final or L2 track) for context-aware quality translation.
   */
  handleFinal(params: {
    cueId: string;
    text: string;
    hintedLang?: LangCode;
    startMs: number;
    endMs?: number;
    sourceType?: SubtitleSourceType;
  }): void {
    const clean = params.text.trim();
    if (!clean || isHallucination(clean)) return;

    this.activeFastAbort?.abort();
    this.activeFastAbort = null;

    const maxQueue = this.config.maxQualityQueueSize ?? 8;
    if (this.qualityQueue.length >= maxQueue) {
      this.qualityQueue.shift();
    }

    this.qualityQueue.push({
      cueId: params.cueId,
      text: clean,
      hintedLang: params.hintedLang ?? 'auto',
      startMs: params.startMs,
      endMs: params.endMs,
      sourceType: params.sourceType ?? 'L3_ASR'
    });

    if (!this.isDrainingQuality) {
      void this.drainQualityQueue();
    }
  }

  private async drainQualityQueue(): Promise<void> {
    this.isDrainingQuality = true;
    try {
      while (this.qualityQueue.length > 0) {
        const job = this.qualityQueue.shift()!;
        await this.processFinalJob(job);
      }
    } finally {
      this.isDrainingQuality = false;
    }
  }

  private async processFinalJob(job: QueuedFinalJob): Promise<void> {
    const direction = await this.languageRouter.resolve(
      job.text,
      this.config.bilingualPolicy,
      job.hintedLang
    );

    if (!direction.shouldTranslate) {
      this.emitCue({
        id: job.cueId,
        revision: this.nextRevision(job.cueId),
        stage: 'final',
        startMs: job.startMs,
        endMs: job.endMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: job.text,
        sourceType: job.sourceType,
        latencyMs: 0
      });
      return;
    }

    const cacheKey = buildTranslationCacheKey({
      modelId: this.qualityTrack.id,
      targetLang: direction.targetLang,
      glossaryHash: this.glossaryHash,
      sourceText: job.text
    });

    // Check L0 RAM -> L1 IndexedDB persistent cache
    const cached =
      (await this.cache.getAsync(cacheKey)) ?? this.timeline.getCachedTranslation(cacheKey);
    if (cached) {
      this.context.push(job.text, cached);
      this.emitCue({
        id: job.cueId,
        revision: this.nextRevision(job.cueId),
        stage: 'final',
        startMs: job.startMs,
        endMs: job.endMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: job.text,
        translatedText: cached,
        sourceType: job.sourceType,
        latencyMs: 0
      });
      return;
    }

    const existing = this.timeline.getById(job.cueId);
    this.emitCue({
      id: job.cueId,
      revision: this.nextRevision(job.cueId),
      stage: existing?.translatedText ? 'draft' : 'interim',
      startMs: job.startMs,
      endMs: job.endMs,
      sourceLang: direction.sourceLang,
      targetLang: direction.targetLang,
      sourceText: job.text,
      translatedText: existing?.translatedText,
      sourceType: job.sourceType
    });

    // Respect circuit breaker cooldown so an offline oMLX doesn't stall the queue forever
    if (!this.breaker.canAttempt()) {
      this.emitCue({
        id: job.cueId,
        revision: this.nextRevision(job.cueId),
        stage: 'final',
        startMs: job.startMs,
        endMs: job.endMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: job.text,
        translatedText: existing?.translatedText,
        sourceType: job.sourceType
      });
      return;
    }

    const abort = new AbortController();
    this.activeQualityAbort = abort;
    const startedAt = Date.now();

    try {
      const result = await this.qualityTrack.translateStream(
        job.text,
        {
          sourceLang: direction.sourceLang,
          targetLang: direction.targetLang,
          history: this.context.getHistory(),
          glossary: this.config.glossary,
          domainHint: this.config.domainHint
        },
        (partialTranslated) => {
          if (abort.signal.aborted) return;
          const cleaned = cleanTranslatedOutput(partialTranslated);
          if (!cleaned) return;
          this.emitCue({
            id: job.cueId,
            revision: this.nextRevision(job.cueId),
            stage: 'draft',
            startMs: job.startMs,
            endMs: job.endMs,
            sourceLang: direction.sourceLang,
            targetLang: direction.targetLang,
            sourceText: job.text,
            translatedText: cleaned,
            sourceType: job.sourceType,
            latencyMs: Date.now() - startedAt
          });
        },
        abort.signal
      );

      if (abort.signal.aborted) return;
      const cleaned = cleanTranslatedOutput(result);
      if (cleaned) {
        this.cache.set(cacheKey, cleaned);
        this.timeline.setCachedTranslation(cacheKey, cleaned);
        this.context.push(job.text, cleaned);
      }
      this.breaker.recordSuccess();
      this.deps.onSuccess?.();

      this.emitCue({
        id: job.cueId,
        revision: this.nextRevision(job.cueId),
        stage: 'final',
        startMs: job.startMs,
        endMs: job.endMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: job.text,
        translatedText: cleaned || existing?.translatedText,
        sourceType: job.sourceType,
        latencyMs: Date.now() - startedAt
      });
    } catch (err) {
      if (abort.signal.aborted || isAbortError(err)) return;
      this.breaker.recordFailure();
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), 'quality');
      this.emitCue({
        id: job.cueId,
        revision: this.nextRevision(job.cueId),
        stage: 'final',
        startMs: job.startMs,
        endMs: job.endMs,
        sourceLang: direction.sourceLang,
        targetLang: direction.targetLang,
        sourceText: job.text,
        translatedText: existing?.translatedText,
        sourceType: job.sourceType
      });
    } finally {
      if (this.activeQualityAbort === abort) {
        this.activeQualityAbort = null;
      }
    }
  }

  /** Wait until all queued quality-track translations finish */
  async flush(): Promise<void> {
    while (this.isDrainingQuality || this.qualityQueue.length > 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  resetSession(): void {
    this.activeFastAbort?.abort();
    this.activeFastAbort = null;
    this.activeQualityAbort?.abort();
    this.activeQualityAbort = null;
    this.lastFallbackDraftAt = 0;
    this.qualityQueue = [];
    this.stabilizer.reset();
    this.languageRouter.reset();
    this.context.clear();
    this.timeline.clear();
    this.revisionCounter.clear();
    this.breaker.reset();
  }
}
