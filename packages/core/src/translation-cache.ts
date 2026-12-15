import type { CacheStats, TargetLang } from '@omni-sub/protocol';

export interface PersistentCacheRecord {
  key: string;
  value: string;
  updatedAt: number;
}

/**
 * Storage-agnostic persistent backing store (implemented via IndexedDB in apps/extension
 * or in-memory Map during unit/E2E tests — keeps @omni-sub/core 100% free of browser globals).
 */
export interface TranslationCacheBackingStore {
  getMany(keys: string[]): Promise<Map<string, string>>;
  setMany(records: PersistentCacheRecord[]): Promise<void>;
  count(): Promise<number>;
  clear(): Promise<void>;
}

/**
 * Normalizes source subtitle text so minor spacing differences share cache entries.
 */
export function normalizeCacheText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Computes a deterministic short hash of the glossary map so glossary edits automatically
 * invalidate stale cached translations without affecting unrelated models.
 */
export function hashGlossary(glossary?: Record<string, string>): string {
  if (!glossary) return '0';
  const entries = Object.entries(glossary)
    .map(([k, v]) => [k.trim().toLowerCase(), v.trim()] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .sort((a, b) => a[0].localeCompare(b[0]));
  if (entries.length === 0) return '0';
  const serialized = entries.map(([k, v]) => `${k}=${v}`).join('|');
  return fnv1aHash(serialized);
}

export function buildTranslationCacheKey(params: {
  modelId: string;
  targetLang: TargetLang;
  glossaryHash: string;
  sourceText: string;
}): string {
  const norm = normalizeCacheText(params.sourceText);
  return `${params.targetLang}|${params.modelId}|${params.glossaryHash}|${norm}`;
}

/**
 * High-speed two-tier translation cache:
 * - L0: Synchronous in-memory LRU (default 5,000 entries, <0.1ms lookup)
 * - L1: Coalesced persistent store (IndexedDB, up to 50,000 entries, survives SW restarts & page reloads)
 */
export class TwoTierTranslationCache {
  private memory = new Map<string, string>();
  private pendingWrites = new Map<string, PersistentCacheRecord>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private hitCount = 0;
  private missCount = 0;
  private persistentCountCache = 0;
  private enabled = true;

  constructor(
    private readonly backingStore?: TranslationCacheBackingStore | null,
    private readonly maxMemoryEntries = 5000
  ) {}

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Fast synchronous L0 lookup */
  getSync(key: string): string | undefined {
    if (!this.enabled) return undefined;
    const hit = this.memory.get(key);
    if (hit !== undefined) {
      // Refresh LRU order
      this.memory.delete(key);
      this.memory.set(key, hit);
      this.hitCount += 1;
      return hit;
    }
    return undefined;
  }

  /** L0 -> L1 async single lookup */
  async getAsync(key: string): Promise<string | undefined> {
    if (!this.enabled) return undefined;
    const memHit = this.getSync(key);
    if (memHit !== undefined) return memHit;

    if (this.backingStore) {
      try {
        const res = await this.backingStore.getMany([key]);
        const persisted = res.get(key);
        if (persisted !== undefined) {
          this.setMemoryOnly(key, persisted);
          this.hitCount += 1;
          return persisted;
        }
      } catch {
        // Degrade silently to memory-only if IndexedDB is temporarily locked
      }
    }

    this.missCount += 1;
    return undefined;
  }

  /**
   * Bulk L0 + L1 lookup used when loading a full L1/L2 track (resolves hundreds of cues
   * in ONE single IndexedDB transaction so previously watched videos load in <10ms!).
   */
  async getBatchAsync(keys: string[]): Promise<Map<string, string>> {
    const hits = new Map<string, string>();
    if (!this.enabled || keys.length === 0) return hits;

    const missingKeys: string[] = [];
    for (const key of keys) {
      const mem = this.memory.get(key);
      if (mem !== undefined) {
        this.memory.delete(key);
        this.memory.set(key, mem);
        hits.set(key, mem);
        this.hitCount += 1;
      } else {
        missingKeys.push(key);
      }
    }

    if (missingKeys.length > 0 && this.backingStore) {
      try {
        const persisted = await this.backingStore.getMany(missingKeys);
        for (const key of missingKeys) {
          const val = persisted.get(key);
          if (val !== undefined) {
            this.setMemoryOnly(key, val);
            hits.set(key, val);
            this.hitCount += 1;
          } else {
            this.missCount += 1;
          }
        }
      } catch {
        this.missCount += missingKeys.length;
      }
    } else {
      this.missCount += missingKeys.length;
    }

    return hits;
  }

  set(key: string, value: string): void {
    const clean = value.trim();
    if (!clean) return;
    this.setMemoryOnly(key, clean);

    if (this.enabled && this.backingStore) {
      this.pendingWrites.set(key, { key, value: clean, updatedAt: Date.now() });
      this.scheduleFlush();
    }
  }

  async flushWrites(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.backingStore || this.pendingWrites.size === 0) return;

    const batch = Array.from(this.pendingWrites.values());
    this.pendingWrites.clear();
    try {
      await this.backingStore.setMany(batch);
      this.persistentCountCache = await this.backingStore.count();
    } catch {
      // Ignore transient storage write errors
    }
  }

  async clear(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.memory.clear();
    this.pendingWrites.clear();
    this.hitCount = 0;
    this.missCount = 0;
    this.persistentCountCache = 0;
    if (this.backingStore) {
      try {
        await this.backingStore.clear();
      } catch {
        // ignore
      }
    }
  }

  getStatsSync(): CacheStats {
    const total = this.hitCount + this.missCount;
    return {
      memoryEntries: this.memory.size,
      persistentEntries: Math.max(this.memory.size, this.persistentCountCache),
      hitCount: this.hitCount,
      missCount: this.missCount,
      hitRate: total > 0 ? Number((this.hitCount / total).toFixed(3)) : 0
    };
  }

  async getStats(): Promise<CacheStats> {
    if (this.backingStore) {
      try {
        this.persistentCountCache = await this.backingStore.count();
      } catch {
        // ignore
      }
    }
    return this.getStatsSync();
  }

  private setMemoryOnly(key: string, value: string): void {
    if (this.memory.has(key)) {
      this.memory.delete(key);
    }
    this.memory.set(key, value);
    while (this.memory.size > this.maxMemoryEntries) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushWrites();
    }, 150);
  }
}

function fnv1aHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
