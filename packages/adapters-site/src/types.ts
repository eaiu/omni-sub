import type { CaptionTrackInfo, LangCode, SubtitleSourceType } from '@omni-sub/protocol';

export interface ParsedCueSeed {
  id: string;
  startMs: number;
  endMs: number;
  sourceText: string;
  sourceLang: LangCode;
  sourceType: SubtitleSourceType;
}

export interface ISubtitleSourceAdapter {
  readonly id: string;
  /** 1 = platform native API, 2 = generic HTML5 track/VTT, 3 = universal tab audio fallback */
  readonly tier: 1 | 2 | 3;
  match(url: URL): boolean;
  probeTracks(video: HTMLVideoElement): CaptionTrackInfo[];
  subscribe?(
    video: HTMLVideoElement,
    onCue: (cue: ParsedCueSeed) => void
  ): () => void;
}

export class SiteAdapterRegistry {
  private readonly adapters: ISubtitleSourceAdapter[] = [];

  register(adapter: ISubtitleSourceAdapter): this {
    this.adapters.push(adapter);
    this.adapters.sort((a, b) => a.tier - b.tier);
    return this;
  }

  resolveForUrl(url: URL): ISubtitleSourceAdapter[] {
    return this.adapters.filter((a) => a.match(url));
  }

  list(): ISubtitleSourceAdapter[] {
    return this.adapters.slice();
  }
}
