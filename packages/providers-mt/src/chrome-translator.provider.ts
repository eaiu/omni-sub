import type { LangCode } from '@omni-sub/protocol';
import type { ExternalLanguageDetector, TranslationInvokeContext } from '@omni-sub/core';
import type { ITranslationProvider } from './types.js';

interface ChromeTranslatorInstance {
  translate(input: string, options?: { signal?: AbortSignal }): Promise<string>;
  translateStreaming?(input: string, options?: { signal?: AbortSignal }): ReadableStream<string>;
  destroy?(): void;
}

interface ChromeTranslatorGlobal {
  availability(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<'unavailable' | 'downloadable' | 'downloading' | 'available'>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
    signal?: AbortSignal;
  }): Promise<ChromeTranslatorInstance>;
}

interface ChromeLanguageDetectorInstance {
  detect(input: string): Promise<Array<{ detectedLanguage: string; confidence: number }>>;
}

interface ChromeLanguageDetectorGlobal {
  availability(): Promise<'unavailable' | 'downloadable' | 'downloading' | 'available'>;
  create(): Promise<ChromeLanguageDetectorInstance>;
}

/**
 * Wraps Chrome 138+ built-in on-device Translator API for <50ms zero-VRAM fast-track drafts
 * and offline fallback.
 */
export class ChromeBuiltInTranslatorProvider implements ITranslationProvider {
  readonly id = 'chrome-translator';
  readonly displayName = 'Chrome 138+ 内置本地 Translator API';
  readonly tier = 'fast' as const;
  readonly supportsStreaming = false;
  readonly supportsBatch = false;

  private readonly instanceCache = new Map<string, Promise<ChromeTranslatorInstance>>();

  static isSupported(): boolean {
    return typeof (globalThis as unknown as { Translator?: ChromeTranslatorGlobal }).Translator !== 'undefined';
  }

  async isPairAvailable(sourceLang: 'en' | 'zh', targetLang: 'en' | 'zh'): Promise<boolean> {
    const api = (globalThis as unknown as { Translator?: ChromeTranslatorGlobal }).Translator;
    if (!api) return false;
    try {
      const status = await api.availability({
        sourceLanguage: sourceLang,
        targetLanguage: targetLang
      });
      return status !== 'unavailable';
    } catch {
      return false;
    }
  }

  private async getTranslator(
    sourceLanguage: 'en' | 'zh',
    targetLanguage: 'en' | 'zh'
  ): Promise<ChromeTranslatorInstance> {
    const key = `${sourceLanguage}->${targetLanguage}`;
    let pending = this.instanceCache.get(key);
    if (!pending) {
      const api = (globalThis as unknown as { Translator?: ChromeTranslatorGlobal }).Translator;
      if (!api) {
        throw new Error('当前浏览器不支持 Chrome 138+ Translator API');
      }
      pending = api.create({ sourceLanguage, targetLanguage });
      this.instanceCache.set(key, pending);
      pending.catch(() => this.instanceCache.delete(key));
    }
    return pending;
  }

  async translateStream(
    text: string,
    ctx: TranslationInvokeContext,
    onDelta: (partial: string) => void,
    signal?: AbortSignal
  ): Promise<string> {
    const src: 'en' | 'zh' = ctx.sourceLang === 'zh' ? 'zh' : 'en';
    const dst: 'en' | 'zh' = ctx.targetLang;
    if (src === dst) return text;

    const translator = await this.getTranslator(src, dst);
    const out = await translator.translate(text, signal ? { signal } : undefined);
    const clean = out.trim();
    if (clean) onDelta(clean);
    return clean;
  }
}

/**
 * Wraps Chrome 138+ built-in LanguageDetector API as an optional plug-in for LanguageRouter.
 */
export function createChromeLanguageDetector(): ExternalLanguageDetector {
  let detectorPromise: Promise<ChromeLanguageDetectorInstance | null> | null = null;

  const getDetector = (): Promise<ChromeLanguageDetectorInstance | null> => {
    if (!detectorPromise) {
      const api = (
        globalThis as unknown as { LanguageDetector?: ChromeLanguageDetectorGlobal }
      ).LanguageDetector;
      if (!api) {
        detectorPromise = Promise.resolve(null);
      } else {
        detectorPromise = api
          .availability()
          .then((avail) => (avail === 'unavailable' ? null : api.create()))
          .catch(() => null);
      }
    }
    return detectorPromise;
  };

  return async (text: string): Promise<LangCode | null> => {
    const detector = await getDetector();
    if (!detector) return null;
    const ranked = await detector.detect(text);
    const top = ranked[0];
    if (!top || top.confidence < 0.55) return null;
    if (top.detectedLanguage.startsWith('zh')) return 'zh';
    if (top.detectedLanguage.startsWith('en')) return 'en';
    return null;
  };
}
