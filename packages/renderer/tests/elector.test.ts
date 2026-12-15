import { describe, expect, it } from 'vitest';
import { electPrimaryCandidate } from '../src/index.js';
import type { VideoCandidate } from '@omni-sub/protocol';

function makeCandidate(overrides: Partial<VideoCandidate>): VideoCandidate {
  return {
    tabId: 1,
    frameId: 0,
    videoId: 'v1',
    playing: false,
    muted: false,
    volume: 1,
    visibleArea: 400_000,
    viewportRatio: 1,
    currentTimeMs: 0,
    isLive: false,
    isFullscreen: false,
    pageUrl: 'https://example.com',
    updatedAt: Date.now(),
    ...overrides
  };
}

describe('electPrimaryCandidate', () => {
  it('prefers playing audible video over larger paused or muted feed cards', () => {
    const adMuted = makeCandidate({ frameId: 0, videoId: 'ad', playing: true, muted: true, visibleArea: 900_000 });
    const mainAudible = makeCandidate({ frameId: 2, videoId: 'main', playing: true, muted: false, visibleArea: 320_000 });
    expect(electPrimaryCandidate([adMuted, mainAudible])?.videoId).toBe('main');
  });

  it('always prefers fullscreen video', () => {
    const bg = makeCandidate({ frameId: 0, videoId: 'bg', playing: true, muted: false });
    const fs = makeCandidate({ frameId: 3, videoId: 'fs', playing: false, isFullscreen: true });
    expect(electPrimaryCandidate([bg, fs])?.videoId).toBe('fs');
  });
});

describe('computeDelayedPlaybackClockMs', () => {
  it('tracks live time-shift warmup countdown and shifts playback clock by exact delaySec', async () => {
    const { computeDelayedPlaybackClockMs } = await import('../src/index.js');
    const captureStart = 1_700_000_000_000;

    // 2.5s elapsed with 7s delay -> still warming up with 4.5s remaining
    const warming = computeDelayedPlaybackClockMs(captureStart + 2500, captureStart, 7);
    expect(warming).toEqual({
      elapsedMs: 2500,
      displayClockMs: 0,
      warmupRemainingMs: 4500,
      ready: false
    });

    // Exactly 7.0s elapsed -> ready at displayClockMs = 0
    const boundary = computeDelayedPlaybackClockMs(captureStart + 7000, captureStart, 7);
    expect(boundary).toEqual({
      elapsedMs: 7000,
      displayClockMs: 0,
      warmupRemainingMs: 0,
      ready: true
    });

    // 10.25s elapsed with 7s delay -> delayed audio/video/subtitle clock is exactly 3250ms
    const synced = computeDelayedPlaybackClockMs(captureStart + 10_250, captureStart, 7);
    expect(synced).toEqual({
      elapsedMs: 10_250,
      displayClockMs: 3250,
      warmupRemainingMs: 0,
      ready: true
    });

    // Zero delay -> ready immediately at elapsedMs
    const zeroDelay = computeDelayedPlaybackClockMs(captureStart + 1200, captureStart, 0);
    expect(zeroDelay).toEqual({
      elapsedMs: 1200,
      displayClockMs: 1200,
      warmupRemainingMs: 0,
      ready: true
    });
  });
});
