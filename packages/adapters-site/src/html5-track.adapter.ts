import type { CaptionTrackInfo, LangCode } from '@omni-sub/protocol';
import type { ISubtitleSourceAdapter, ParsedCueSeed } from './types.js';
import { coalesceFragmentedCues } from './vtt-parser.js';

function mapTrackLang(raw?: string): LangCode {
  if (!raw) return 'auto';
  const lower = raw.toLowerCase();
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('en')) return 'en';
  return 'auto';
}

function cleanVttCueText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * L2 generic HTML5 <video> textTracks / <track> observer.
 * Works across course platforms, embedded players, and native HTML5 video cards without site-specific hacks.
 * Supports BOTH full upfront cue extraction (for zero-wait lookahead pre-translation) and live cuechange fallback.
 */
export class Html5TrackAdapter implements ISubtitleSourceAdapter {
  readonly id = 'html5-track';
  readonly tier = 2 as const;

  match(_url: URL): boolean {
    return true;
  }

  probeTracks(video: HTMLVideoElement): CaptionTrackInfo[] {
    const tracks: CaptionTrackInfo[] = [];
    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (!track) continue;
      if (track.kind !== 'subtitles' && track.kind !== 'captions') continue;
      tracks.push({
        id: track.id || `track-${i}`,
        label: track.label || track.language || `Track ${i + 1}`,
        language: track.language || 'auto',
        sourceType: 'L2_TRACK'
      });
    }
    return tracks;
  }

  /**
   * Extracts all already-loaded cues from a single HTML5 TextTrack so the background
   * LookaheadPretranslator can batch-translate and cache the entire track ahead of playback.
   */
  extractTrackCues(track: TextTrack, trackIndex: number): ParsedCueSeed[] {
    const cueList = track.cues;
    if (!cueList || cueList.length === 0) return [];
    const lang = mapTrackLang(track.language);
    const trackKey = track.id || `track-${trackIndex}`;
    const raw: ParsedCueSeed[] = [];

    for (let i = 0; i < cueList.length; i++) {
      const c = cueList[i] as VTTCue | undefined;
      if (!c?.text) continue;
      const text = cleanVttCueText(c.text);
      if (!text) continue;
      const startMs = Math.max(0, Math.round(c.startTime * 1000));
      const endMs = Math.max(startMs + 450, Math.round(c.endTime * 1000));
      raw.push({
        id: `l2-${trackKey}-${i}-${startMs}`,
        startMs,
        endMs,
        sourceText: text,
        sourceLang: lang,
        sourceType: 'L2_TRACK'
      });
    }

    return coalesceFragmentedCues(raw, { mergeFragments: false });
  }

  /**
   * Extracts full loaded cue timelines from all subtitle/caption tracks on a `<video>`.
   * Switches `disabled` tracks to `hidden` so the browser loads their VTT cues without showing native text.
   */
  extractLoadedTracks(
    video: HTMLVideoElement
  ): Array<{ track: CaptionTrackInfo; cues: ParsedCueSeed[] }> {
    const result: Array<{ track: CaptionTrackInfo; cues: ParsedCueSeed[] }> = [];
    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (!track) continue;
      if (track.kind !== 'subtitles' && track.kind !== 'captions') continue;
      if (track.mode === 'disabled') {
        track.mode = 'hidden';
      }
      const cues = this.extractTrackCues(track, i);
      if (cues.length === 0) continue;
      result.push({
        track: {
          id: track.id || `track-${i}`,
          label: track.label || track.language || `Track ${i + 1}`,
          language: track.language || 'auto',
          sourceType: 'L2_TRACK'
        },
        cues
      });
    }
    return result;
  }

  /**
   * Observes `<video>` tracks (including asynchronously fetched `<track>` VTT files and
   * HLS/DASH `addtrack` updates) and emits full cue timelines whenever new cues populate.
   */
  observeFullTracks(
    video: HTMLVideoElement,
    onFullTrack: (track: CaptionTrackInfo, cues: ParsedCueSeed[]) => void
  ): () => void {
    const cleanups: Array<() => void> = [];
    const emittedCounts = new Map<string, number>();

    const scan = (): void => {
      const loaded = this.extractLoadedTracks(video);
      for (const item of loaded) {
        const prevCount = emittedCounts.get(item.track.id) ?? 0;
        if (item.cues.length > prevCount) {
          emittedCounts.set(item.track.id, item.cues.length);
          onFullTrack(item.track, item.cues);
        }
      }
    };

    const trackEls = video.querySelectorAll('track');
    for (const el of Array.from(trackEls)) {
      const onLoad = (): void => scan();
      el.addEventListener('load', onLoad);
      cleanups.push(() => el.removeEventListener('load', onLoad));
    }

    const onAddTrack = (): void => {
      scan();
      const t = window.setTimeout(scan, 600);
      cleanups.push(() => window.clearTimeout(t));
    };
    video.textTracks.addEventListener('addtrack', onAddTrack);
    cleanups.push(() => video.textTracks.removeEventListener('addtrack', onAddTrack));

    scan();
    // Re-check after switching disabled -> hidden triggers async VTT download
    const t1 = window.setTimeout(scan, 600);
    const t2 = window.setTimeout(scan, 2000);
    cleanups.push(() => window.clearTimeout(t1));
    cleanups.push(() => window.clearTimeout(t2));

    return () => {
      for (const fn of cleanups) fn();
    };
  }

  subscribe(video: HTMLVideoElement, onCue: (cue: ParsedCueSeed) => void): () => void {
    const cleanups: Array<() => void> = [];
    let seq = 0;

    const attachTrack = (track: TextTrack, idx: number): void => {
      if (track.kind !== 'subtitles' && track.kind !== 'captions') return;
      // Ensure cues are populated without forcing native ugly captions if currently disabled
      if (track.mode === 'disabled') {
        track.mode = 'hidden';
      }

      const emitActive = (): void => {
        const active = track.activeCues;
        if (!active || active.length === 0) return;
        const lines: string[] = [];
        let startMs = Math.round(video.currentTime * 1000);
        let endMs = startMs + 3000;
        for (let j = 0; j < active.length; j++) {
          const c = active[j] as VTTCue | undefined;
          if (!c?.text) continue;
          const clean = cleanVttCueText(c.text);
          if (clean) lines.push(clean);
          startMs = Math.round(c.startTime * 1000);
          endMs = Math.round(c.endTime * 1000);
        }
        const merged = lines.join(' ').trim();
        if (!merged) return;
        onCue({
          id: `l2-${idx}-${startMs}-${++seq}`,
          startMs,
          endMs: Math.max(endMs, startMs + 500),
          sourceText: merged,
          sourceLang: mapTrackLang(track.language),
          sourceType: 'L2_TRACK'
        });
      };

      track.addEventListener('cuechange', emitActive);
      cleanups.push(() => track.removeEventListener('cuechange', emitActive));
      emitActive();
    };

    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (track) attachTrack(track, i);
    }

    const onAddTrack = (ev: TrackEvent): void => {
      if (ev.track) {
        attachTrack(ev.track, list.length);
      }
    };
    list.addEventListener('addtrack', onAddTrack);
    cleanups.push(() => list.removeEventListener('addtrack', onAddTrack));

    return () => {
      for (const fn of cleanups) fn();
    };
  }
}

/**
 * L3 universal audio-capture fallback adapter matching any website/video (Kick, live streams, raw cards).
 */
export class GenericAudioAdapter implements ISubtitleSourceAdapter {
  readonly id = 'generic-audio';
  readonly tier = 3 as const;

  match(_url: URL): boolean {
    return true;
  }

  probeTracks(_video: HTMLVideoElement): CaptionTrackInfo[] {
    return [];
  }
}
