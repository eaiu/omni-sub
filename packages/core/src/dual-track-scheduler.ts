import type {
  BilingualPolicy,
  DomainHint,
  LangCode,
  SubtitleCue,
  SubtitleSourceType,
  TargetLang
} from '@omni-sub/protocol';
import { ContextWindowManager, type HistoryTurn } from './context-window.js';
import { LanguageRouter } from './language-router.js';
import { cleanTranslatedOutput, DraftStabilizer, isHallucination } from './postprocess.js';
import { TimelineStore } from './timeline-store.js';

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
  contextWindow?: ContextWindowManager;
  onCueEmit: (cue: SubtitleCue) => void;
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
 * - Fast track: translates live interim ASR drafts with <100ms latency & AbortController preemption.
 * - Quality track: serialized/backpressure-guarded queue carrying sliding context + glossary for
 *   SSE streaming refinement, replacing the draft cue in-place with monotonic revisions.
 */
export class DualTrackScheduler {
  readonly timeline: TimelineStore;
  readonly context: ContextWindowManager;
  readonly languageRouter: LanguageRouter;

  private fastTrack: TranslationRunner | null;
  private qualityTrack: TranslationRunner;
  private config: SchedulerRuntimeConfig;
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
    this.context = deps.contextWindow ?? new ContextWindowManager(config.contextWindowSize);
    this.config = config;
  }

  updateConfig(config: Partial<SchedulerRuntimeConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.contextWindowSize !== undefined) {
      this.context.setMaxSize(config.contextWindowSize);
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

    // Immediately show recognized source text so overlay feels zero-latency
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

    // Choose fastTrack when available; otherwise fall back to debounced qualityTrack preview
    // so live interim speech never stays English-only when Chrome Translator is unavailable in SW.
    let runner: TranslationRunner | null = this.fastTrack;
    if (!runner) {
      const now = Date.now();
      if (
        clean.length < 16 ||
        this.isDrainingQuality ||
        this.qualityQueue.length > 0 ||
        now - this.lastFallbackDraftAt < 750
      ) {
        return;
      }
      this.lastFallbackDraftAt = now;
      runner = this.qualityTrack;
    }

    // Preempt any stale in-flight draft
    this.activeFastAbort?.abort();
    const abort = new AbortController();
    this.activeFastAbort = abort;

    const cacheKey = `${direction.targetLang}:${runner.id}:${clean}`;
    const cached = this.timeline.getCachedTranslation(cacheKey);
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
        sourceType
      });
      return;
    }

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
      this.timeline.setCachedTranslation(cacheKey, cleanedFinal);

      // Do not overwrite if quality track already finalized this cue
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
      if (abort.signal.aborted) return;
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), 'fast');
    }
  }

  /**
   * Enqueue a finalized sentence (from VAD/ASR final or L1/L2 track) for context-aware quality translation.
   * Implements backpressure: drops oldest queued items if speech outpaces local decode.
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

    // Cancel any leftover draft translation for this utterance
    this.activeFastAbort?.abort();
    this.activeFastAbort = null;

    const maxQueue = this.config.maxQualityQueueSize ?? 8;
    if (this.qualityQueue.length >= maxQueue) {
      // Drop oldest unstarted backlog to prevent unbounded live latency drift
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
        sourceType: job.sourceType
      });
      return;
    }

    const cacheKey = `${direction.targetLang}:${this.qualityTrack.id}:${job.text}`;
    const cached = this.timeline.getCachedTranslation(cacheKey);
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

    // Emit source immediately in case no interim partial preceded this final cue (e.g. chunked HTTP ASR or L2)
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
        this.timeline.setCachedTranslation(cacheKey, cleaned);
        this.context.push(job.text, cleaned);
      }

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
      if (abort.signal.aborted) return;
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), 'quality');
      // Still finalize with draft/source so the cue doesn't remain stuck in interim forever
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

  /** Wait until all queued quality-track translations finish (useful for tests & flush) */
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
  }
}
