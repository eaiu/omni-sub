import type { TranslationInvokeContext, TranslationRunner } from '@omni-sub/core';

export interface ITranslationProvider extends TranslationRunner {
  readonly id: string;
  readonly displayName: string;
  readonly tier: 'fast' | 'quality';
  readonly supportsStreaming: boolean;
  readonly supportsBatch: boolean;
  translateBatch?(
    items: Array<{ id: string; text: string }>,
    ctx: TranslationInvokeContext,
    signal?: AbortSignal
  ): Promise<Record<string, string>>;
}

export class TranslationProviderRegistry {
  private readonly providers = new Map<string, ITranslationProvider>();

  register(provider: ITranslationProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id: string): ITranslationProvider | undefined {
    return this.providers.get(id);
  }

  list(): ITranslationProvider[] {
    return Array.from(this.providers.values());
  }
}
