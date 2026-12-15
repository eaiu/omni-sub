import type {
  BilingualPolicy,
  DomainHint,
  LangCode,
  SubtitleCue,
  SubtitleSourceType,
  TargetLang
} from '@omni-sub/protocol';
import type { HistoryTurn } from './context-window.js';
import type { TranslationRunner } from './dual-track-scheduler.js';
import { LanguageRouter } from './language-router.js';
import { cleanTranslatedOutput } from './postprocess.js';
import { TimelineStore } from './timeline-store.js';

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
  /** Seconds ahead of playback position to pre-translate (default: 45s) */
  lookaheadSec: number;
  /** Seconds behind playback position to include when seeking mid-sentence (default: 3s) */
  lookbehindSec?: number;
  /** Number of preceding translated cues to feed as rolling context */
  contextWindowSize: number;
  /** Parallel in-flight translations leveraging oMLX continuous batching (default: 3) */
  concurrency?: number;
}

export interface LookaheadPretranslatorDeps {
  provider: TranslationRunner;
  timelineStore: TimelineStore;
  languageRouter?: LanguageRouter;
  onBatchSync: (cues: SubtitleCue[]) => void;
  onCueReady: (cue: SubtitleCue) => void;
  onProgress?: (translated: number, total: number) => void;
  onError?: (err: Error, cueId: string) => void;
}

interface InFlightTask {
  index: number;
  abort: AbortController;
}

function guessInitialTargetLang(sourceLang: LangCode, policy: BilingualPolicy): TargetLang {
  if (policy === 'zh-to-en') return 'en';
  if (policy === 'en-to-zh' || policy === 'zh-skip-translation') return 'zh';
  return sourceLang === 'zh' ? 'en' : 'zh';
}

/**
 * Look-ahead pre-translation engine for L1 (YouTube/Bilibili API) and L2 (WebVTT/SRT/HLS)
 * native subtitle tracks.
 *
 * - Keeps a sliding translation window `[t - lookbehind, t + lookahead]` around current video playback.
 * - Uses bounded concurrency (default 3) to exploit oMLX continuous batching without overloading GPU.
 * - Immediately aborts out-of-window tasks on user seek and reprioritizes cues at the new timestamp.
 * - Streams draft deltas for the currently active cue if the user seeks to an untranslated section,
 *   while silently pre-translating future cues in the background for zero-latency playback.
 */
export class LookaheadPretranslator {
  private provider: TranslationRunner;
  private readonly timeline: TimelineStore;
  private readonly languageRouter: LanguageRouter;
  private config: LookaheadConfig;

  private trackId: string | null = null;
  private seeds: TrackCueSeed[] = [];
  private translatedIds = new Set<string>();
  private translatedTexts = new Map<string, string>();
  private failedIds = new Set<string>();
  private revisionCounter = new Map<string, number>();
  private inFlight = new Map<string, InFlightTask>();

  private currentTimeMs = 0;
  private generation = 0;

  constructor(private readonly deps: LookaheadPretranslatorDeps, config: LookaheadConfig) {
    this.provider = deps.provider;
    this.timeline = deps.timelineStore;
    this.languageRouter = deps.languageRouter ?? new LanguageRouter();
    this.config = config;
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
   * Loads a full parsed subtitle track, immediately syncs raw source cues to the timeline,
   * and kicks off look-ahead pre-translation around `initialTimeMs`.
   */
  loadTrack(trackId: string, rawSeeds: TrackCueSeed[], initialTimeMs = 0): void {
    this.abortAllInFlight();
    this.generation += 1;
    this.trackId = trackId;
    this.currentTimeMs = Math.max(0, initialTimeMs);
    this.translatedIds.clear();
    this.translatedTexts.clear();
    this.failedIds.clear();
    this.revisionCounter.clear();
    this.languageRouter.reset();

    this.seeds = rawSeeds
      .filter((s) => s.sourceText.trim().length > 0)
      .map((s) => ({ ...s, sourceText: s.sourceText.trim() }))
      .sort((a, b) => a.startMs - b.startMs);

    this.timeline.clear();

    const initialCues: SubtitleCue[] = [];
    for (const seed of this.seeds) {
      const targetLang = guessInitialTargetLang(seed.sourceLang, this.config.bilingualPolicy);
      const rev = this.nextRevision(seed.id);
      const cue: SubtitleCue = {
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
      this.timeline.upsert(cue);
      initialCues.push(cue);
    }

    this.deps.onBatchSync(initialCues);
    this.deps.onProgress?.(0, this.seeds.length);
    this.schedule();
  }

  /**
   * Updates current video playback timestamp. When `seeking` is true, any in-flight tasks
   * outside the newly active window are aborted immediately so the seek destination is translated first.
   */
  updatePlaybackTime(timeMs: number, seeking = false): void {
    this.currentTimeMs = Math.max(0, timeMs);
    if (!this.hasTrack()) return;

    if (seeking) {
      const { windowStart, windowEnd } = this.getWindowBounds();
      for (const [cueId, task] of this.inFlight.entries()) {
        const seed = this.seeds[task.index];
        if (!seed) continue;
        const cueEnd = seed.endMs ?? seed.startMs + 4000;
        const inWindow = cueEnd >= windowStart - 2000 && seed.startMs <= windowEnd;
        if (!inWindow) {
          task.abort.abort();
          this.inFlight.delete(cueId);
        }
      }
      // Allow previously failed cues at the seek destination to retry once
      this.failedIds.clear();
    }

    this.schedule();
  }

  /**
   * Hot-swaps the translation provider (e.g., user switches Hy-MT3-7B -> Hy-MT3-30B-A3B).
   * Retranslates the active window using the new model (with monotonic revisions).
   */
  setProvider(provider: TranslationRunner, retranslate = true): void {
    const changed = this.provider.id !== provider.id;
    this.provider = provider;
    if (changed && retranslate && this.hasTrack()) {
      this.retranslateFromCurrentPosition();
    }
  }

  /**
   * Updates runtime config. Triggers retranslation if policy/glossary/domain changed,
   * or simply expands the scheduling window if lookaheadSec increased.
   */
  updateConfig(patch: Partial<LookaheadConfig>): void {
    const prev = this.config;
    this.config = { ...this.config, ...patch };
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

  /**
   * Clears translated state for the current track and re-runs pre-translation around currentTimeMs.
   * Keeps `revisionCounter` monotonic so TimelineStore/overlay accept upgraded translations.
   */
  retranslateFromCurrentPosition(): void {
    if (!this.hasTrack()) return;
    this.abortAllInFlight();
    this.generation += 1;
    this.translatedIds.clear();
    this.translatedTexts.clear();
    this.failedIds.clear();
    this.languageRouter.reset();
    this.deps.onProgress?.(0, this.seeds.length);
    this.schedule();
  }

  clear(): void {
    this.abortAllInFlight();
    this.generation += 1;
    this.trackId = null;
    this.seeds = [];
    this.translatedIds.clear();
    this.translatedTexts.clear();
    this.failedIds.clear();
    this.revisionCounter.clear();
    this.languageRouter.reset();
    this.deps.onProgress?.(0, 0);
  }

  /** Waits until no pre-translation requests are currently in flight (useful for tests). */
  async waitForIdle(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private getWindowBounds(): { windowStart: number; windowEnd: number } {
    const lookbehindMs = Math.max(0, (this.config.lookbehindSec ?? 3) * 1000);
    const lookaheadMs = Math.max(5, this.config.lookaheadSec) * 1000;
    return {
      windowStart: Math.max(0, this.currentTimeMs - lookbehindMs),
      windowEnd: this.currentTimeMs + lookaheadMs
    };
  }

  private nextRevision(cueId: string): number {
    const next = (this.revisionCounter.get(cueId) ?? 0) + 1;
    this.revisionCounter.set(cueId, next);
    return next;
  }

  private abortAllInFlight(): void {
    for (const task of this.inFlight.values()) {
      task.abort.abort();
    }
    this.inFlight.clear();
  }

  private schedule(): void {
    if (!this.hasTrack()) return;
    const maxConcurrency = Math.max(1, this.config.concurrency ?? 3);
    const gen = this.generation;

    while (this.inFlight.size < maxConcurrency) {
      const nextIdx = this.pickNextIndexInWindow();
      if (nextIdx === -1) break;
      const seed = this.seeds[nextIdx]!;
      const abort = new AbortController();
      this.inFlight.set(seed.id, { index: nextIdx, abort });
      void this.processSeed(nextIdx, seed, abort, gen);
    }
  }

  private pickNextIndexInWindow(): number {
    const { windowStart, windowEnd } = this.getWindowBounds();

    // Binary search for the first seed whose startMs >= windowStart - 10_000 (handles long cues)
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

    for (let i = lo; i < this.seeds.length; i++) {
      const seed = this.seeds[i]!;
      if (seed.startMs > windowEnd) break;
      const cueEnd = seed.endMs ?? seed.startMs + 4000;
      if (cueEnd < windowStart) continue;
      if (this.translatedIds.has(seed.id)) continue;
      if (this.inFlight.has(seed.id)) continue;
      if (this.failedIds.has(seed.id)) continue;
      return i;
    }

    return -1;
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

  private async processSeed(
    index: number,
    seed: TrackCueSeed,
    abort: AbortController,
    gen: number
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      const direction = await this.languageRouter.resolve(
        seed.sourceText,
        this.config.bilingualPolicy,
        seed.sourceLang
      );

      if (gen !== this.generation || abort.signal.aborted) return;

      if (!direction.shouldTranslate) {
        this.translatedIds.add(seed.id);
        const cue: SubtitleCue = {
          id: seed.id,
          revision: this.nextRevision(seed.id),
          stage: 'final',
          startMs: seed.startMs,
          endMs: seed.endMs,
          sourceLang: direction.sourceLang,
          targetLang: direction.targetLang,
          sourceText: seed.sourceText,
          sourceType: seed.sourceType,
          latencyMs: 0
        };
        if (this.timeline.upsert(cue)) {
          this.deps.onCueReady(cue);
        }
        this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);
        return;
      }

      const cacheKey = `${direction.targetLang}:${this.provider.id}:${seed.sourceText}`;
      const cached = this.timeline.getCachedTranslation(cacheKey);
      if (cached) {
        this.translatedIds.add(seed.id);
        this.translatedTexts.set(seed.id, cached);
        const cue: SubtitleCue = {
          id: seed.id,
          revision: this.nextRevision(seed.id),
          stage: 'final',
          startMs: seed.startMs,
          endMs: seed.endMs,
          sourceLang: direction.sourceLang,
          targetLang: direction.targetLang,
          sourceText: seed.sourceText,
          translatedText: cached,
          sourceType: seed.sourceType,
          latencyMs: 0
        };
        if (this.timeline.upsert(cue)) {
          this.deps.onCueReady(cue);
        }
        this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);
        return;
      }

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
          // Only stream intermediate drafts if the cue is currently on-screen (e.g. right after seek)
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
      if (cleaned) {
        this.timeline.setCachedTranslation(cacheKey, cleaned);
        this.translatedTexts.set(seed.id, cleaned);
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
        translatedText: cleaned || undefined,
        sourceType: seed.sourceType,
        latencyMs: Date.now() - startedAt
      };
      if (this.timeline.upsert(finalCue)) {
        this.deps.onCueReady(finalCue);
      }
      this.deps.onProgress?.(this.translatedIds.size, this.seeds.length);
    } catch (err) {
      if (gen !== this.generation || abort.signal.aborted) return;
      this.failedIds.add(seed.id);
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), seed.id);
    } finally {
      if (this.inFlight.get(seed.id)?.abort === abort) {
        this.inFlight.delete(seed.id);
      }
      if (gen === this.generation) {
        this.schedule();
      }
    }
  }
}
