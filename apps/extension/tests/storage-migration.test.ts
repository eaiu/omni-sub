import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@omni-sub/protocol';
import { migrateSettings } from '../lib/storage.js';

describe('settings v1 -> v2 migration', () => {
  it('upgrades untouched slow v1 defaults to fast v2 defaults while preserving user models and glossary', () => {
    const legacyV1 = {
      version: 1,
      endpoint: {
        baseUrl: 'http://127.0.0.1:8080',
        apiKey: 'my-secret',
        timeoutMs: 20000
      },
      asr: {
        engine: 'omlx-realtime-ws',
        model: 'Qwen3-ASR-1.7B-MLX-8bit',
        languageHint: 'en',
        hotwords: ['xQc'],
        vadRmsThreshold: 0.012,
        vadSilenceMs: 420,
        maxChunkMs: 6500
      },
      qualityMt: {
        engine: 'omlx-openai',
        model: 'Hy-MT3-7B-MLX-6bit',
        promptPreset: 'hy-mt3',
        customPromptTemplate: '',
        temperature: 0.3,
        contextWindowSize: 4,
        domainHint: 'gaming',
        enableStreaming: true
      },
      bilingualPolicy: 'en-to-zh',
      displayMode: 'bilingual',
      pretranslateLookaheadSec: 45,
      glossary: { jungler: '打野', 'KV cache': 'KV 缓存' }
    };

    const { settings, migrated } = migrateSettings(legacyV1);
    expect(migrated).toBe(true);
    expect(settings.version).toBe(2);
    // Preserves custom user fields
    expect(settings.endpoint.baseUrl).toBe('http://127.0.0.1:8080');
    expect(settings.endpoint.apiKey).toBe('my-secret');
    expect(settings.asr.model).toBe('Qwen3-ASR-1.7B-MLX-8bit');
    expect(settings.qualityMt.model).toBe('Hy-MT3-7B-MLX-6bit');
    expect(settings.glossary).toEqual({ jungler: '打野', 'KV cache': 'KV 缓存' });
    // Upgrades untouched slow v1 ASR & lookahead defaults
    expect(settings.asr.engine).toBe('omlx-chunked-http');
    expect(settings.asr.maxChunkMs).toBe(3600);
    expect(settings.asr.vadSilenceMs).toBe(320);
    expect(settings.pretranslateLookaheadSec).toBe(60);
    // Activates v2 zero-wait acceleration flags
    expect(settings.enablePersistentCache).toBe(true);
    expect(settings.enableBatchTranslation).toBe(true);
    expect(settings.batchSize).toBe(6);
    expect(settings.enableBackgroundPrefetch).toBe(true);
    expect(settings.enableModelWarmup).toBe(true);
  });

  it('does not override customized v1 chunk sizes and is idempotent on v2', () => {
    const customV1 = {
      version: 1,
      asr: {
        engine: 'omlx-realtime-ws',
        maxChunkMs: 2500,
        vadSilenceMs: 250
      }
    };
    const res1 = migrateSettings(customV1);
    expect(res1.migrated).toBe(true);
    expect(res1.settings.asr.engine).toBe('omlx-realtime-ws');
    expect(res1.settings.asr.maxChunkMs).toBe(2500);

    const res2 = migrateSettings(res1.settings as unknown as Record<string, unknown>);
    expect(res2.migrated).toBe(false);
    expect(res2.settings.version).toBe(DEFAULT_SETTINGS.version);
  });
});
