import type { SubtitleCue } from '@omni-sub/protocol';
import type { TimelineStore } from '@omni-sub/core';

export class FrameSyncController {
  private video: HTMLVideoElement | null = null;
  private rvfcHandle: number | null = null;
  private running = false;
  private lastKey = '';

  constructor(
    private readonly timeline: TimelineStore,
    private readonly onActiveCue: (cue: SubtitleCue | null) => void
  ) {}

  attach(video: HTMLVideoElement): void {
    this.detach();
    this.video = video;
    this.running = true;
    this.lastKey = '';

    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.scheduleNextFrame();
    } else {
      this.video.addEventListener('timeupdate', this.onTimeUpdateFallback);
    }
    this.video.addEventListener('seeked', this.onSeeked);
  }

  detach(): void {
    this.running = false;
    if (this.video) {
      if (this.rvfcHandle !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
        this.video.cancelVideoFrameCallback(this.rvfcHandle);
      }
      this.video.removeEventListener('timeupdate', this.onTimeUpdateFallback);
      this.video.removeEventListener('seeked', this.onSeeked);
    }
    this.rvfcHandle = null;
    this.video = null;
    this.lastKey = '';
  }

  /** Force re-evaluation (e.g., when a new cue or translation revision arrives) */
  notifyTimelineUpdated(): void {
    if (!this.video) return;
    this.syncAtMs(Math.round((this.video.currentTime || 0) * 1000));
  }

  private scheduleNextFrame(): void {
    if (!this.running || !this.video?.requestVideoFrameCallback) return;
    this.rvfcHandle = this.video.requestVideoFrameCallback((_now, metadata) => {
      if (!this.running) return;
      this.syncAtMs(Math.round(metadata.mediaTime * 1000));
      this.scheduleNextFrame();
    });
  }

  private readonly onTimeUpdateFallback = (): void => {
    if (!this.video) return;
    this.syncAtMs(Math.round((this.video.currentTime || 0) * 1000));
  };

  private readonly onSeeked = (): void => {
    if (!this.video) return;
    this.lastKey = '';
    this.syncAtMs(Math.round((this.video.currentTime || 0) * 1000));
  };

  private syncAtMs(timeMs: number): void {
    const cue = this.timeline.findActiveCueAt(timeMs) ?? null;
    const key = cue ? `${cue.id}:${cue.revision}:${cue.translatedText ?? ''}` : '';
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.onActiveCue(cue);
  }
}
