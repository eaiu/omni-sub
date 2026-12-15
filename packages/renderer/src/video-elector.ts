import type { VideoCandidate } from '@omni-sub/protocol';

/**
 * Deterministic scoring function for cross-frame / multi-card main video election.
 * Prioritizes: fullscreen > actively playing with audio > actively playing > visible viewport area.
 */
export function scoreVideoCandidate(c: VideoCandidate): number {
  if (c.visibleArea <= 100 && !c.isFullscreen) return -1;
  let score = 0;
  if (c.isFullscreen) score += 10_000;
  if (c.playing && !c.muted && c.volume > 0) score += 5_000;
  else if (c.playing) score += 2_000;
  score += Math.min(2_000, (c.visibleArea / 500) * Math.max(0.1, c.viewportRatio));
  return score;
}

export function electPrimaryCandidate(candidates: VideoCandidate[]): VideoCandidate | null {
  let best: VideoCandidate | null = null;
  let bestScore = -1;
  for (const c of candidates) {
    const score = scoreVideoCandidate(c);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/**
 * Recursively finds all <video> elements inside a root, piercing open Shadow DOM trees
 * (common on modern custom players like Bilibili & embedded web components).
 */
export function queryAllVideos(root: Document | ShadowRoot = document): HTMLVideoElement[] {
  const found: HTMLVideoElement[] = [];
  const walk = (node: Document | ShadowRoot | Element): void => {
    const videos = node.querySelectorAll('video');
    for (let i = 0; i < videos.length; i++) {
      found.push(videos[i]!);
    }
    const all = node.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i]!;
      if (el.shadowRoot) {
        walk(el.shadowRoot);
      }
    }
  };
  walk(root);
  return found;
}

export interface LocalVideoSnapshot {
  video: HTMLVideoElement;
  candidate: Omit<VideoCandidate, 'tabId' | 'frameId'>;
}

/**
 * Observes all <video> elements in the current frame using MutationObserver, ResizeObserver,
 * and IntersectionObserver — zero polling overhead.
 */
export class FrameVideoTracker {
  private readonly videoIds = new WeakMap<HTMLVideoElement, string>();
  private readonly ratios = new WeakMap<HTMLVideoElement, number>();
  private readonly tracked = new Set<HTMLVideoElement>();
  private readonly cleanups = new Map<HTMLVideoElement, () => void>();
  private nextId = 1;
  private mutationObserver: MutationObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private earlyScanTimers: Array<ReturnType<typeof setTimeout>> = [];

  constructor(
    private readonly onBestVideoChange: (snapshot: LocalVideoSnapshot | null) => void
  ) {}

  start(): void {
    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          this.ratios.set(entry.target as HTMLVideoElement, entry.intersectionRatio);
        }
        this.scheduleEvaluate();
      },
      { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] }
    );

    this.resizeObserver = new ResizeObserver(() => {
      this.scheduleEvaluate();
    });

    this.mutationObserver = new MutationObserver(() => {
      this.scan();
    });

    this.mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true
    });

    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.scan();

    // Catch Shadow DOM / late-mounted SPA players (Kick / Bilibili / embedded cards)
    for (const delay of [800, 2200, 4500]) {
      this.earlyScanTimers.push(
        setTimeout(() => {
          if (this.tracked.size === 0) {
            this.scan();
          }
        }, delay)
      );
    }
  }

  stop(): void {
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.mutationObserver?.disconnect();
    this.intersectionObserver?.disconnect();
    this.resizeObserver?.disconnect();
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    for (const t of this.earlyScanTimers) clearTimeout(t);
    this.earlyScanTimers = [];
    for (const cleanup of this.cleanups.values()) cleanup();
    this.cleanups.clear();
    this.tracked.clear();
  }

  getBestSnapshot(): LocalVideoSnapshot | null {
    const snapshots: LocalVideoSnapshot[] = [];
    for (const video of this.tracked) {
      if (!video.isConnected) continue;
      snapshots.push(this.buildSnapshot(video));
    }
    if (snapshots.length === 0) return null;

    let best: LocalVideoSnapshot | null = null;
    let bestScore = -1;
    for (const snap of snapshots) {
      const score = scoreVideoCandidate({
        ...snap.candidate,
        tabId: 0,
        frameId: 0
      });
      if (score > bestScore) {
        bestScore = score;
        best = snap;
      }
    }
    return best;
  }

  private readonly onFullscreenChange = (): void => {
    this.scheduleEvaluate();
  };

  private scan(): void {
    const current = new Set(queryAllVideos(document));

    // Detach removed videos
    for (const video of this.tracked) {
      if (!current.has(video) || !video.isConnected) {
        this.untrack(video);
      }
    }

    // Attach newly discovered videos
    for (const video of current) {
      if (!this.tracked.has(video)) {
        this.track(video);
      }
    }

    this.scheduleEvaluate();
  }

  private track(video: HTMLVideoElement): void {
    this.tracked.add(video);
    if (!this.videoIds.has(video)) {
      this.videoIds.set(video, `vid-${this.nextId++}`);
    }
    this.intersectionObserver?.observe(video);
    this.resizeObserver?.observe(video);

    const onEvent = (): void => this.scheduleEvaluate();
    const events = [
      'play',
      'pause',
      'volumechange',
      'loadedmetadata',
      'loadeddata',
      'canplay',
      'playing',
      'emptied'
    ];
    for (const ev of events) {
      video.addEventListener(ev, onEvent);
    }
    this.cleanups.set(video, () => {
      for (const ev of events) video.removeEventListener(ev, onEvent);
      this.intersectionObserver?.unobserve(video);
      this.resizeObserver?.unobserve(video);
    });
  }

  private untrack(video: HTMLVideoElement): void {
    this.tracked.delete(video);
    this.cleanups.get(video)?.();
    this.cleanups.delete(video);
  }

  private scheduleEvaluate(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.onBestVideoChange(this.getBestSnapshot());
    }, 100);
  }

  private buildSnapshot(video: HTMLVideoElement): LocalVideoSnapshot {
    const rect = video.getBoundingClientRect();
    const visibleArea = Math.max(0, rect.width * rect.height);
    const fsEl = document.fullscreenElement;
    const isFullscreen = Boolean(fsEl && (fsEl === video || fsEl.contains(video)));
    const durationSec = video.duration;
    const isLive = !Number.isFinite(durationSec) || durationSec === 0;

    return {
      video,
      candidate: {
        videoId: this.videoIds.get(video) ?? 'vid-0',
        playing: !video.paused && !video.ended && video.readyState >= 2,
        muted: video.muted,
        volume: video.volume,
        visibleArea,
        viewportRatio: this.ratios.get(video) ?? (visibleArea > 0 ? 1 : 0),
        currentTimeMs: Math.round((video.currentTime || 0) * 1000),
        durationMs: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : undefined,
        isLive,
        isFullscreen,
        pageUrl: location.href,
        updatedAt: Date.now()
      }
    };
  }
}
