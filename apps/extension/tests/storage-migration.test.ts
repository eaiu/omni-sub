import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@omni-sub/protocol';
import {
  exportSettingsJson,
  migrateSettings,
  parseImportedSettingsJson
} from '../lib/storage.js';

describe('settings v1 -> v2 -> v3 migration & config persistence', () => {
  it('upgrades untouched slow v1 defaults to fast v3 defaults while preserving user models and glossary', () => {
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
    expect(settings.version).toBe(3);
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
    // Activates v2 zero-wait acceleration flags & v3 subbed-sync defaults
    expect(settings.enablePersistentCache).toBe(true);
    expect(settings.enableBatchTranslation).toBe(true);
    expect(settings.batchSize).toBe(6);
    expect(settings.enableBackgroundPrefetch).toBe(true);
    expect(settings.enableModelWarmup).toBe(true);
    expect(settings.subbedSync).toEqual(DEFAULT_SETTINGS.subbedSync);
  });

  it('migrates v2 settings cleanly to v3 without touching customized fields', () => {
    const legacyV2 = {
      version: 2,
      endpoint: { baseUrl: 'http://127.0.0.1:9000', apiKey: '', timeoutMs: 15000 },
      asr: { engine: 'omlx-realtime-ws', maxChunkMs: 6500, vadSilenceMs: 420 },
      pretranslateLookaheadSec: 45,
      batchSize: 8
    };

    const res = migrateSettings(legacyV2);
    expect(res.migrated).toBe(true);
    expect(res.settings.version).toBe(3);
    // v2 users keep their explicit ASR engine & lookahead untouched
    expect(res.settings.asr.engine).toBe('omlx-realtime-ws');
    expect(res.settings.pretranslateLookaheadSec).toBe(45);
    expect(res.settings.batchSize).toBe(8);
    expect(res.settings.subbedSync.enableBufferLock).toBe(true);
    expect(res.settings.subbedSync.enableVodAudioLookahead).toBe(true);
    expect(res.settings.subbedSync.enableLiveTimeShift).toBe(false);
    expect(res.settings.subbedSync.liveTimeShiftSec).toBe(7);
  });

  it('does not override customized v1 chunk sizes and is idempotent on v3', () => {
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

  it('exports and imports JSON config round-trip, migrates legacy JSON, and rejects invalid payloads', () => {
    const customized = {
      ...DEFAULT_SETTINGS,
      endpoint: { ...DEFAULT_SETTINGS.endpoint, baseUrl: 'http://127.0.0.1:8123' },
      qualityMt: { ...DEFAULT_SETTINGS.qualityMt, model: 'Hy-MT3-30B-A3B-MLX-4bit' },
      subbedSync: {
        ...DEFAULT_SETTINGS.subbedSync,
        enableLiveTimeShift: true,
        liveTimeShiftSec: 9,
        vodAudioLookaheadSec: 60
      },
      glossary: { 'KV cache': 'KV 缓存', 'top diff': '上单差距' }
    };

    const raw = exportSettingsJson(customized);
    const restored = parseImportedSettingsJson(raw);
    expect(restored.version).toBe(3);
    expect(restored.endpoint.baseUrl).toBe('http://127.0.0.1:8123');
    expect(restored.qualityMt.model).toBe('Hy-MT3-30B-A3B-MLX-4bit');
    expect(restored.subbedSync.enableLiveTimeShift).toBe(true);
    expect(restored.subbedSync.liveTimeShiftSec).toBe(9);
    expect(restored.subbedSync.vodAudioLookaheadSec).toBe(60);
    expect(restored.glossary).toEqual({ 'KV cache': 'KV 缓存', 'top diff': '上单差距' });

    // Bare legacy v1 JSON object without envelope wrapper also imports cleanly
    const fromLegacy = parseImportedSettingsJson(
      JSON.stringify({ version: 1, bilingualPolicy: 'zh-to-en' })
    );
    expect(fromLegacy.version).toBe(3);
    expect(fromLegacy.bilingualPolicy).toBe('zh-to-en');
    expect(fromLegacy.subbedSync.bufferLockLeadSec).toBe(8);

    // Rejects corrupted or unrelated JSON cleanly
    expect(() => parseImportedSettingsJson('{not valid json')).toThrow(/JSON/);
    expect(() => parseImportedSettingsJson(JSON.stringify({ foo: 'bar' }))).toThrow(/OmniSub/);
  });
});
