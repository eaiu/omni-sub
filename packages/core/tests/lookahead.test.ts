import { describe, expect, it } from 'vitest';
import type { SubtitleCue } from '@omni-sub/protocol';
import {
  LookaheadPretranslator,
  TimelineStore,
  type TrackCueSeed,
  type TranslationInvokeContext,
  type TranslationRunner
} from '../src/index.js';

function makeSeeds(count: number, stepMs = 10_000): TrackCueSeed[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `c-${i}`,
    startMs: i * stepMs,
    endMs: i * stepMs + 5000,
    sourceText: `Sentence number ${i} in English.`,
    sourceLang: 'en',
    sourceType: 'L1_API'
  }));
}

describe('LookaheadPretranslator', () => {
  it('translates only cues inside the sliding look-ahead window and advances with playback time', async () => {
    const timeline = new TimelineStore();
    const called: string[] = [];
    const emitted: SubtitleCue[] = [];
    let batchCount = 0;

    const provider: TranslationRunner = {
      id: 'mock-mt-1',
      async translateStream(text) {
        called.push(text);
        return `译:${text}`;
      }
    };

    const pre = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline,
        onBatchSync: (cues) => {
          batchCount = cues.length;
        },
        onCueReady: (cue) => emitted.push(cue)
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 25,
        contextWindowSize: 3,
        concurrency: 2
      }
    );

    // 10 cues: 0s, 10s, 20s, 30s, ..., 90s
    pre.loadTrack('yt:demo:en', makeSeeds(10, 10_000), 0);
    await pre.waitForIdle();

    expect(batchCount).toBe(10);
    // Only cues at 0s, 10s, 20s fall within [0, 25s]
    expect(called).toHaveLength(3);
    expect(pre.getProgress()).toEqual({ translated: 3, total: 10 });
    expect(timeline.getById('c-0')?.translatedText).toBe('译:Sentence number 0 in English.');
    expect(timeline.getById('c-3')?.translatedText).toBeUndefined();

    // Advance video playback to 30s -> window [27s, 55s] should pick up c-3 (30s), c-4 (40s), c-5 (50s)
    pre.updatePlaybackTime(30_000, false);
    await pre.waitForIdle();

    expect(called).toHaveLength(6);
    expect(pre.getProgress()).toEqual({ translated: 6, total: 10 });
    expect(timeline.getById('c-5')?.translatedText).toBe('译:Sentence number 5 in English.');
    expect(timeline.getById('c-6')?.translatedText).toBeUndefined();
    expect(emitted.filter((c) => c.stage === 'final')).toHaveLength(6);
  });

  it('aborts stale out-of-window tasks immediately on seek and reprioritizes the seek target', async () => {
    const timeline = new TimelineStore();
    const abortedTexts: string[] = [];
    const startedTexts: string[] = [];

    const provider: TranslationRunner = {
      id: 'slow-mt',
      translateStream(text, _ctx, _onDelta, signal) {
        startedTexts.push(text);
        return new Promise<string>((resolve, reject) => {
          const delay = text.includes('number 0') || text.includes('number 1') ? 120 : 10;
          const timer = setTimeout(() => resolve(`译:${text}`), delay);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              abortedTexts.push(text);
              reject(new Error('Aborted'));
            },
            { once: true }
          );
        });
      }
    };

    const pre = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 15,
        contextWindowSize: 2,
        concurrency: 2
      }
    );

    pre.loadTrack('yt:seek:en', makeSeeds(10, 10_000), 0);
    // Allow initial tasks c-0 and c-1 to start in-flight
    await new Promise((r) => setTimeout(r, 15));
    expect(startedTexts.length).toBeGreaterThanOrEqual(2);

    // User seeks directly to 80s -> c-0 and c-1 must be aborted, c-8 & c-9 prioritized
    pre.updatePlaybackTime(80_000, true);
    await pre.waitForIdle();

    expect(abortedTexts.length).toBeGreaterThanOrEqual(1);
    expect(timeline.getById('c-8')?.translatedText).toBe('译:Sentence number 8 in English.');
    expect(timeline.getById('c-9')?.translatedText).toBe('译:Sentence number 9 in English.');
    // Aborted c-0 was NOT falsely marked as translated
    expect(timeline.getById('c-0')?.translatedText).toBeUndefined();
  });

  it('passes rolling history, hits LRU cache, skips pure Chinese on zh-skip-translation, and hot-swaps models', async () => {
    const timeline = new TimelineStore();
    const seenContexts: TranslationInvokeContext[] = [];
    let callCount = 0;

    const providerA: TranslationRunner = {
      id: 'model-a',
      async translateStream(text, ctx) {
        callCount += 1;
        seenContexts.push(ctx);
        return `A:${text}`;
      }
    };

    const seeds: TrackCueSeed[] = [
      { id: 's1', startMs: 0, endMs: 2000, sourceText: 'First sentence.', sourceLang: 'en', sourceType: 'L1_API' },
      { id: 's2', startMs: 2500, endMs: 4500, sourceText: '这是一句纯中文字幕。', sourceLang: 'zh', sourceType: 'L1_API' },
      { id: 's3', startMs: 5000, endMs: 7000, sourceText: 'Second sentence.', sourceLang: 'en', sourceType: 'L1_API' },
      { id: 's4', startMs: 7500, endMs: 9500, sourceText: 'First sentence.', sourceLang: 'en', sourceType: 'L1_API' }
    ];

    const pre = new LookaheadPretranslator(
      {
        provider: providerA,
        timelineStore: timeline,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'zh-skip-translation',
        lookaheadSec: 30,
        contextWindowSize: 3,
        concurrency: 1 // Sequential so rolling context & LRU order are deterministic
      }
    );

    pre.loadTrack('bili:mixed', seeds, 0);
    await pre.waitForIdle();

    // s1 translated, s2 skipped (pure ZH), s3 translated with s1 in history, s4 hit LRU cache!
    expect(callCount).toBe(2);
    expect(timeline.getById('s1')?.translatedText).toBe('A:First sentence.');
    expect(timeline.getById('s2')?.stage).toBe('final');
    expect(timeline.getById('s2')?.translatedText).toBeUndefined();
    expect(timeline.getById('s3')?.translatedText).toBe('A:Second sentence.');
    expect(timeline.getById('s4')?.translatedText).toBe('A:First sentence.');
    expect(timeline.getById('s4')?.latencyMs).toBe(0);
    expect(seenContexts[1]?.history).toEqual([{ src: 'First sentence.', dst: 'A:First sentence.' }]);

    // Hot-swap to model-b -> active window retranslates with monotonic revision upgrade
    const revBefore = timeline.getById('s1')!.revision;
    const providerB: TranslationRunner = {
      id: 'model-b',
      async translateStream(text) {
        return `B:${text}`;
      }
    };
    pre.setProvider(providerB, true);
    await pre.waitForIdle();

    expect(timeline.getById('s1')?.translatedText).toBe('B:First sentence.');
    expect(timeline.getById('s1')!.revision).toBeGreaterThan(revBefore);
  });
});
