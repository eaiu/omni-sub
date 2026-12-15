import { describe, expect, it } from 'vitest';
import {
  buildPackedBatchPrompt,
  buildTranslationCacheKey,
  CircuitBreaker,
  hashGlossary,
  IncrementalBatchLineParser,
  isAbortError,
  isRetryableError,
  retryWithBackoff,
  TwoTierTranslationCache,
  type PersistentCacheRecord,
  type TranslationCacheBackingStore
} from '../src/index.js';

function createMemoryBackingStore(): {
  store: TranslationCacheBackingStore;
  map: Map<string, string>;
  getManyCalls: () => number;
  setManyCalls: () => number;
} {
  const map = new Map<string, string>();
  let gets = 0;
  let sets = 0;
  return {
    map,
    getManyCalls: () => gets,
    setManyCalls: () => sets,
    store: {
      async getMany(keys: string[]) {
        gets += 1;
        const out = new Map<string, string>();
        for (const k of keys) {
          const v = map.get(k);
          if (v !== undefined) out.set(k, v);
        }
        return out;
      },
      async setMany(records: PersistentCacheRecord[]) {
        sets += 1;
        for (const r of records) map.set(r.key, r.value);
      },
      async count() {
        return map.size;
      },
      async clear() {
        map.clear();
      }
    }
  };
}

describe('TwoTierTranslationCache', () => {
  it('supports L0 LRU eviction, coalesced L1 persistence, glossary invalidation, and bulk hydration', async () => {
    const backing = createMemoryBackingStore();
    const cache = new TwoTierTranslationCache(backing.store, 2);

    const g1 = hashGlossary({ jungler: '打野' });
    const g2 = hashGlossary({ jungler: '野核' });
    expect(g1).not.toBe(g2);

    const k1 = buildTranslationCacheKey({
      modelId: 'omlx:Hy-MT3-7B',
      targetLang: 'zh',
      glossaryHash: g1,
      sourceText: '  Push   mid now! '
    });
    const k1Same = buildTranslationCacheKey({
      modelId: 'omlx:Hy-MT3-7B',
      targetLang: 'zh',
      glossaryHash: g1,
      sourceText: 'Push mid now!'
    });
    expect(k1).toBe(k1Same);

    cache.set(k1, '现在推中路！');
    cache.set('k2', '小心打野');
    cache.set('k3', '撤退！'); // evicts k1 from L0 (max=2), still flushed to L1!
    await cache.flushWrites();

    expect(backing.setManyCalls()).toBe(1);
    expect(cache.getSync(k1)).toBeUndefined();
    // Bulk hydrate from L1 restores k1 cleanly in ONE store transaction
    const restored = await cache.getBatchAsync([k1, 'k2', 'missing']);
    expect(restored.get(k1)).toBe('现在推中路！');
    expect(restored.get('k2')).toBe('小心打野');
    expect(restored.has('missing')).toBe(false);
    expect(backing.getManyCalls()).toBe(1);

    const stats = await cache.getStats();
    expect(stats.persistentEntries).toBe(3);
    expect(stats.hitCount).toBeGreaterThanOrEqual(2);
    expect(stats.hitRate).toBeGreaterThan(0.5);
  });
});

describe('resilience primitives', () => {
  it('classifies OOM, 4xx, aborts as non-retryable and 503/429/network as retryable', async () => {
    expect(isAbortError(new DOMException('Aborted', 'AbortError'))).toBe(true);
    expect(isRetryableError(new DOMException('Aborted', 'AbortError'))).toBe(false);
    expect(
      isRetryableError(
        new Error('oMLX 翻译请求失败 (HTTP 500): Model does not fit under the dynamic memory ceiling')
      )
    ).toBe(false);
    expect(isRetryableError(new Error('HTTP 400: bad model'))).toBe(false);
    expect(isRetryableError(new Error('HTTP 503: service reloading'))).toBe(true);
    expect(isRetryableError(new Error('HTTP 429: too many requests'))).toBe(true);
    expect(isRetryableError(new TypeError('Failed to fetch'))).toBe(true);

    let attempts = 0;
    const val = await retryWithBackoff(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('HTTP 503: temporary');
        return 'recovered';
      },
      { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 }
    );
    expect(val).toBe('recovered');
    expect(attempts).toBe(3);
  });

  it('transitions CircuitBreaker closed -> open -> half-open -> closed', () => {
    const cb = new CircuitBreaker(2, 1000);
    expect(cb.canAttempt(0)).toBe(true);
    cb.recordFailure(100);
    expect(cb.getState(100)).toBe('closed');
    cb.recordFailure(200);
    expect(cb.getState(200)).toBe('open');
    expect(cb.canAttempt(500)).toBe(false);
    expect(cb.canAttempt(1250)).toBe(true);
    expect(cb.getState(1250)).toBe('half-open');
    cb.recordSuccess();
    expect(cb.getState(1300)).toBe('closed');
  });
});

describe('packed batch prompt & incremental SSE line parser', () => {
  it('places static prefix first for KV cache reuse and streams numbered lines incrementally', () => {
    const prompt = buildPackedBatchPrompt({
      preset: 'hy-mt3',
      sourceLang: 'en',
      targetLang: 'zh',
      history: [{ src: 'Hello', dst: '你好' }],
      glossary: { 'KV cache': 'KV 缓存' },
      items: [
        { index: 1, id: 'c1', text: 'First sentence about KV cache.' },
        { index: 2, id: 'c2', text: 'Second sentence.' },
        { index: 3, id: 'c3', text: 'Third sentence.' }
      ]
    });
    expect(prompt.messages[0]!.content.startsWith('你是专业视频双语字幕翻译')).toBe(true);
    expect(prompt.messages[0]!.content).toContain('[1] First sentence about KV cache.');
    expect(prompt.messages[0]!.content).toContain('[3] Third sentence.');

    const parser = new IncrementalBatchLineParser([1, 2, 3]);
    expect(parser.feed('<think>hmm</think>\n[1] 第一句关于 KV 缓存。\n[2] 第二')).toEqual([
      { index: 1, text: '第一句关于 KV 缓存。' }
    ]);
    // Line 3 omitted by model -> finalize reports missingIndices: [3]
    const finalRes = parser.finalize('<think>hmm</think>\n[1] 第一句关于 KV 缓存。\n[2] 第二句。');
    expect(finalRes.matched.get(1)).toBe('第一句关于 KV 缓存。');
    expect(finalRes.matched.get(2)).toBe('第二句。');
    expect(finalRes.missingIndices).toEqual([3]);
  });
});
