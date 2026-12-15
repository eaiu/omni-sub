import { describe, expect, it, vi } from 'vitest';
import {
  buildPromptPayload,
  cleanTranslatedOutput,
  detectScriptLanguage,
  DualTrackScheduler,
  isHallucination,
  LanguageRouter,
  runTranslationBenchmark,
  TimelineStore,
  type TranslationRunner
} from '../src/index.js';
import type { SubtitleCue } from '@omni-sub/protocol';

describe('LanguageRouter & script detection', () => {
  it('detects English, Chinese, and code-switching mixed text accurately', () => {
    expect(detectScriptLanguage('Hello chat, do not push mid yet!')).toBe('en');
    expect(detectScriptLanguage('今天我们来测试一下本地大模型的翻译速度')).toBe('zh');
    expect(
      detectScriptLanguage('把 AudioWorklet 的 PCM buffer 通过 WebSocket 推给本地 inference server')
    ).toBe('mixed');
  });

  it('applies hysteresis to short interjections and routes EN/ZH/Mixed cleanly', async () => {
    const router = new LanguageRouter();
    const d1 = await router.resolve('This video explains unified memory bandwidth on M2 Max.', 'auto-bilingual');
    expect(d1).toEqual({ sourceLang: 'en', targetLang: 'zh', shouldTranslate: true });

    // Single short Chinese interjection should NOT immediately flip dominant language
    await router.resolve('嗯对', 'auto-bilingual');
    expect(router.getDominantLang()).toBe('en');

    // Second consecutive short Chinese utterance flips dominant language
    const d3 = await router.resolve('是的没错', 'auto-bilingual');
    expect(router.getDominantLang()).toBe('zh');
    expect(d3).toEqual({ sourceLang: 'zh', targetLang: 'en', shouldTranslate: true });

    // zh-skip-translation skips pure Chinese but translates English & mixed
    const skip = await router.resolve('纯中文不需要翻译', 'zh-skip-translation');
    expect(skip.shouldTranslate).toBe(false);
    const keepMixed = await router.resolve('用 AbortController 把过期的 draft request 取消掉', 'zh-skip-translation');
    expect(keepMixed).toEqual({ sourceLang: 'mixed', targetLang: 'zh', shouldTranslate: true });
  });
});

describe('Prompt builder & postprocess', () => {
  it('builds Hy-MT3 prompt without system message and injects matched glossary', () => {
    const payload = buildPromptPayload({
      preset: 'hy-mt3',
      sourceText: 'Their jungler is camping mid and checking KV cache.',
      sourceLang: 'en',
      targetLang: 'zh',
      history: [{ src: 'Watch out!', dst: '小心！' }],
      glossary: { jungler: '打野', 'KV cache': 'KV 缓存', unrelated: '无关词' }
    });
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0]?.role).toBe('user');
    expect(payload.messages[0]?.content).toContain('jungler 翻译成 打野');
    expect(payload.messages[0]?.content).toContain('KV cache 翻译成 KV 缓存');
    expect(payload.messages[0]?.content).not.toContain('unrelated');
  });

  it('builds qwen-no-think prompt with fixed system prefix and disableThinking flag', () => {
    const payload = buildPromptPayload({
      preset: 'qwen-no-think',
      sourceText: 'No shot he clutched that!',
      sourceLang: 'en',
      targetLang: 'zh',
      history: [],
      domainHint: 'gaming'
    });
    expect(payload.disableThinking).toBe(true);
    expect(payload.messages[0]?.role).toBe('system');
    expect(payload.messages[0]?.content).toContain('livestream/gaming');
  });

  it('filters common Whisper hallucinations and cleans leaked <think> tags', () => {
    expect(isHallucination('Thank you for watching.')).toBe(true);
    expect(isHallucination('you you you you you')).toBe(true);
    expect(isHallucination('啊啊啊啊啊啊啊')).toBe(true);
    expect(isHallucination('Wait, let us benchmark this model.')).toBe(false);

    expect(
      cleanTranslatedOutput('<think>internal reasoning</think>\n译文：“先别推中路！”')
    ).toBe('先别推中路！');
    expect(cleanTranslatedOutput('先别推<think>streaming...')).toBe('先别推');
  });
});

describe('TimelineStore', () => {
  it('enforces monotonic revisions, supports O(log N) lookup, and exports SRT/Markdown', () => {
    const store = new TimelineStore();
    expect(
      store.upsert({
        id: 'c1',
        revision: 2,
        stage: 'final',
        startMs: 1000,
        endMs: 4000,
        sourceLang: 'en',
        targetLang: 'zh',
        sourceText: 'Hello world',
        translatedText: '你好世界',
        sourceType: 'L3_ASR'
      })
    ).toBe(true);

    // Older revision must be rejected
    expect(
      store.upsert({
        id: 'c1',
        revision: 1,
        stage: 'draft',
        startMs: 1000,
        endMs: 4000,
        sourceLang: 'en',
        targetLang: 'zh',
        sourceText: 'Hello',
        translatedText: '旧草稿',
        sourceType: 'L3_ASR'
      })
    ).toBe(false);

    expect(store.findActiveCueAt(2500)?.translatedText).toBe('你好世界');
    expect(store.findActiveCueAt(500)).toBeUndefined();

    const srt = store.exportToSrt();
    expect(srt).toContain('00:00:01,000 --> 00:00:04,000');
    expect(srt).toContain('你好世界');

    const md = store.exportToMarkdown('Demo');
    expect(md).toContain('# Demo');
    expect(md).toContain('[00:01]');
  });
});

describe('DualTrackScheduler & BenchmarkRunner', () => {
  it('emits fast draft then replaces in-place with quality final and caches result', async () => {
    const emitted: SubtitleCue[] = [];
    const fastRunner: TranslationRunner = {
      id: 'fast',
      translateStream: vi.fn(async (_text, _ctx, onDelta) => {
        onDelta('快轨草稿');
        return '快轨草稿';
      })
    };
    const qualityRunner: TranslationRunner = {
      id: 'quality',
      translateStream: vi.fn(async (_text, _ctx, onDelta) => {
        onDelta('慢轨');
        onDelta('慢轨精翻定稿');
        return '慢轨精翻定稿';
      })
    };

    const scheduler = new DualTrackScheduler(
      {
        fastTrack: fastRunner,
        qualityTrack: qualityRunner,
        onCueEmit: (cue) => emitted.push(cue)
      },
      {
        bilingualPolicy: 'en-to-zh',
        contextWindowSize: 4
      }
    );

    await scheduler.handlePartial({
      cueId: 'seg-1',
      text: 'Hold on, check the cache',
      startMs: 1000
    });
    scheduler.handleFinal({
      cueId: 'seg-1',
      text: 'Hold on, check the cache first.',
      startMs: 1000,
      endMs: 3000
    });
    await scheduler.flush();

    const finalCue = emitted[emitted.length - 1];
    expect(finalCue?.id).toBe('seg-1');
    expect(finalCue?.stage).toBe('final');
    expect(finalCue?.translatedText).toBe('慢轨精翻定稿');
    expect(scheduler.context.getHistory()).toHaveLength(1);

    // Repeating the same sentence should hit LRU cache with 0 quality calls
    const callCountBefore = vi.mocked(qualityRunner.translateStream).mock.calls.length;
    scheduler.handleFinal({
      cueId: 'seg-2',
      text: 'Hold on, check the cache first.',
      startMs: 5000,
      endMs: 7000
    });
    await scheduler.flush();
    expect(vi.mocked(qualityRunner.translateStream).mock.calls.length).toBe(callCountBefore);
  });

  it('computes cold/warm TTFT and summary stats in runTranslationBenchmark', async () => {
    const report = await runTranslationBenchmark({
      candidates: [{ model: 'mock-hy-mt3', preset: 'hy-mt3', engine: 'omlx-openai' }],
      endpointBaseUrl: 'http://127.0.0.1:8000',
      createRunner: () => ({
        id: 'mock',
        async translateStream(text, _ctx, onDelta) {
          await new Promise((r) => setTimeout(r, 5));
          const out = `译:${text.slice(0, 12)}`;
          onDelta(out);
          return out;
        }
      })
    });

    expect(report.summaries).toHaveLength(1);
    expect(report.summaries[0]?.successCount).toBeGreaterThan(0);
    expect(report.summaries[0]?.failCount).toBe(0);
    expect(report.summaries[0]?.avgTokPerSec).toBeGreaterThan(0);
  });

  it('falls back to qualityTrack preview for partial cues when fastTrack is unavailable', async () => {
    const emitted: SubtitleCue[] = [];
    const qualityRunner: TranslationRunner = {
      id: 'quality-fallback',
      translateStream: vi.fn(async (_text, _ctx, onDelta) => {
        onDelta('实时兜底译文');
        return '实时兜底译文';
      })
    };

    const scheduler = new DualTrackScheduler(
      {
        fastTrack: null,
        qualityTrack: qualityRunner,
        onCueEmit: (cue) => emitted.push(cue)
      },
      {
        bilingualPolicy: 'en-to-zh',
        contextWindowSize: 4
      }
    );

    await scheduler.handlePartial({
      cueId: 'live-1',
      text: 'This is a streaming sentence with no Chrome Translator',
      startMs: 500
    });

    const draft = emitted.find((c) => c.stage === 'draft');
    expect(draft?.translatedText).toBe('实时兜底译文');
  });
});
