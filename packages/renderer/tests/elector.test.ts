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
