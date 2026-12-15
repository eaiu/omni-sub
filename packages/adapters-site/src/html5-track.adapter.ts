import type { CaptionTrackInfo, LangCode } from '@omni-sub/protocol';
import type { ISubtitleSourceAdapter, ParsedCueSeed } from './types.js';

function mapTrackLang(raw?: string): LangCode {
  if (!raw) return 'auto';
  const lower = raw.toLowerCase();
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('en')) return 'en';
  return 'auto';
}

/**
 * L2 generic HTML5 <video> textTracks / <track> observer.
 * Works across course platforms, embedded players, and native HTML5 video cards without site-specific hacks.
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
          const clean = c.text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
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
