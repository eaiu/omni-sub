import type { DisplayMode, OverlayStyleConfig, SubtitleCue } from '@omni-sub/protocol';

const OVERLAY_STYLES = `
:host {
  all: initial;
  position: fixed !important;
  inset: auto !important;
  margin: 0 !important;
  padding: 0 !important;
  border: none !important;
  background: transparent !important;
  overflow: visible !important;
  pointer-events: none !important;
  z-index: 2147483647 !important;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif;
}

.omni-box {
  pointer-events: auto;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 8px 16px;
  border-radius: 10px;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.35);
  border: 1px solid rgba(255, 255, 255, 0.14);
  cursor: grab;
  user-select: text;
  text-align: center;
  line-height: 1.42;
  transition: opacity 120ms ease, transform 120ms ease;
  max-width: 100%;
  box-sizing: border-box;
}

.omni-box:active {
  cursor: grabbing;
}

.omni-box.hidden {
  display: none;
}

.omni-line {
  color: #ffffff;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
  word-break: break-word;
  overflow-wrap: anywhere;
}

.omni-source {
  color: rgba(235, 240, 250, 0.92);
  font-weight: 450;
}

.omni-target {
  color: #ffffff;
  font-weight: 600;
}

.omni-draft-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.omni-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #38bdf8;
  flex-shrink: 0;
  animation: omni-pulse 1.1s infinite ease-in-out;
}

@keyframes omni-pulse {
  0%, 100% { opacity: 0.35; transform: scale(0.85); }
  50% { opacity: 1; transform: scale(1.1); }
}

.omni-status-pill {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.88);
  border: 1px solid rgba(56, 189, 248, 0.45);
  color: #e0f2fe;
  font-size: 12px;
  font-weight: 500;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
}

.omni-status-pill.clickable {
  cursor: pointer;
}

.omni-status-pill.clickable:hover {
  border-color: rgba(56, 189, 248, 0.9);
  background: rgba(14, 116, 144, 0.85);
}

.omni-status-pill.hidden {
  display: none;
}

.omni-stack {
  display: flex;
  flex-direction: column;
  align-items: center;
}
`;

export interface PopoverOverlayCallbacks {
  onPositionYChange?: (percent: number) => void;
  onSkipStatus?: () => void;
}

/**
 * Isolated Shadow DOM subtitle overlay using native HTML Top Layer (`popover="manual"`).
 * - Never loses z-index wars or gets clipped by `overflow: hidden` ancestors.
 * - Automatically migrates into `document.fullscreenElement` on container fullscreen (YouTube/B站/Kick).
 * - Automatically degrades to native `video.addTextTrack` (`VTTCue`) when a site fullscreens a bare `<video>`.
 */
export class PopoverSubtitleOverlay {
  private host: HTMLDivElement | null = null;
  private shadow: ShadowRoot | null = null;
  private statusPillEl: HTMLDivElement | null = null;
  private boxEl: HTMLDivElement | null = null;
  private primaryLineEl: HTMLDivElement | null = null;
  private secondaryLineEl: HTMLDivElement | null = null;
  private draftDotEl: HTMLSpanElement | null = null;

  private targetVideo: HTMLVideoElement | null = null;
  private viewportMode = false;
  private nativeFallbackTrack: TextTrack | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private currentCue: SubtitleCue | null = null;
  private statusText: string | null = null;
  private statusClickable = false;
  private displayMode: DisplayMode = 'bilingual';
  private styleConfig: OverlayStyleConfig;
  private wasPausedByHover = false;
  private isDragging = false;
  private dragStartY = 0;
  private dragStartPercent = 86;

  constructor(
    styleConfig: OverlayStyleConfig,
    private readonly callbacks: PopoverOverlayCallbacks = {}
  ) {
    this.styleConfig = { ...styleConfig };
  }

  mount(video: HTMLVideoElement): void {
    if (this.targetVideo === video && !this.viewportMode && this.host?.isConnected) {
      this.reposition();
      return;
    }

    this.unmount();
    this.targetVideo = video;
    this.viewportMode = false;
    this.createHostDom();

    this.resizeObserver = new ResizeObserver(() => this.reposition());
    this.resizeObserver.observe(video);
    window.addEventListener('scroll', this.onWindowLayout, { passive: true });
    window.addEventListener('resize', this.onWindowLayout, { passive: true });
    document.addEventListener('fullscreenchange', this.onFullscreenChange);

    this.reposition();
    this.renderStatusPill();
    if (this.currentCue) {
      this.renderCue(this.currentCue);
    }
  }

  /**
   * Mounts the subtitle overlay centered over the browser viewport when a page has audio
   * (or canvas/WebRTC playback) without an accessible `<video>` element.
   */
  mountViewport(): void {
    if (this.viewportMode && this.host?.isConnected) {
      this.reposition();
      return;
    }

    this.unmount();
    this.targetVideo = null;
    this.viewportMode = true;
    this.createHostDom();

    window.addEventListener('resize', this.onWindowLayout, { passive: true });
    document.addEventListener('fullscreenchange', this.onFullscreenChange);

    this.reposition();
    this.renderStatusPill();
    if (this.currentCue) {
      this.renderCue(this.currentCue);
    }
  }

  setStatusPill(text: string | null, clickable = false): void {
    this.statusText = text;
    this.statusClickable = clickable;
    this.renderStatusPill();
  }

  private renderStatusPill(): void {
    if (!this.statusPillEl) return;
    if (!this.statusText) {
      this.statusPillEl.classList.add('hidden');
      this.statusPillEl.classList.remove('clickable');
      this.statusPillEl.textContent = '';
      return;
    }
    this.statusPillEl.classList.remove('hidden');
    this.statusPillEl.classList.toggle('clickable', this.statusClickable);
    this.statusPillEl.textContent = this.statusText;
    if (this.host?.isConnected) {
      this.safeShowPopover(this.host);
    }
    this.reposition();
  }

  private createHostDom(): void {
    const host = document.createElement('div');
    host.setAttribute('data-omni-sub-host', 'true');
    if ('popover' in HTMLElement.prototype) {
      host.setAttribute('popover', 'manual');
    }

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = OVERLAY_STYLES;

    const stack = document.createElement('div');
    stack.className = 'omni-stack';

    const statusPill = document.createElement('div');
    statusPill.className = 'omni-status-pill hidden';
    statusPill.addEventListener('click', () => {
      if (this.statusClickable) {
        this.callbacks.onSkipStatus?.();
      }
    });

    const box = document.createElement('div');
    box.className = 'omni-box hidden';

    const line1 = document.createElement('div');
    line1.className = 'omni-line omni-source';

    const line2Wrap = document.createElement('div');
    line2Wrap.className = 'omni-draft-row';

    const dot = document.createElement('span');
    dot.className = 'omni-dot';
    dot.style.display = 'none';

    const line2 = document.createElement('div');
    line2.className = 'omni-line omni-target';

    line2Wrap.append(dot, line2);
    box.append(line1, line2Wrap);
    stack.append(statusPill, box);
    shadow.append(style, stack);

    this.host = host;
    this.shadow = shadow;
    this.statusPillEl = statusPill;
    this.boxEl = box;
    this.primaryLineEl = line1;
    this.secondaryLineEl = line2;
    this.draftDotEl = dot;

    this.attachToOptimalParent();
    this.applyStyles();
    this.bindInteractions();
  }

  unmount(): void {
    window.removeEventListener('scroll', this.onWindowLayout);
    window.removeEventListener('resize', this.onWindowLayout);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.clearNativeCueTrack();

    if (this.host) {
      this.safeHidePopover(this.host);
      this.host.remove();
    }
    this.host = null;
    this.shadow = null;
    this.statusPillEl = null;
    this.boxEl = null;
    this.primaryLineEl = null;
    this.secondaryLineEl = null;
    this.draftDotEl = null;
    this.targetVideo = null;
    this.viewportMode = false;
  }

  updateSettings(displayMode: DisplayMode, styleConfig: OverlayStyleConfig): void {
    this.displayMode = displayMode;
    this.styleConfig = { ...styleConfig };
    this.applyStyles();
    this.reposition();
    this.renderCue(this.currentCue);
  }

  renderCue(cue: SubtitleCue | null): void {
    this.currentCue = cue;

    // Bare <video> fullscreen fallback via native TextTrack ::cue
    if (this.isBareVideoFullscreen()) {
      this.renderToNativeCueTrack(cue);
      if (this.boxEl) this.boxEl.classList.add('hidden');
      return;
    }

    this.clearNativeCueTrack();
    if (!this.boxEl || !this.primaryLineEl || !this.secondaryLineEl || !this.draftDotEl) {
      return;
    }

    if (!cue || this.displayMode === 'hidden') {
      this.boxEl.classList.add('hidden');
      return;
    }

    const src = cue.sourceText.trim();
    const dst = (cue.translatedText ?? '').trim();

    if (!src && !dst) {
      this.boxEl.classList.add('hidden');
      return;
    }

    if (this.host?.isConnected && typeof this.host.showPopover === 'function') {
      try {
        if (!this.host.matches(':popover-open')) {
          this.host.showPopover();
        }
      } catch {
        // ignore
      }
    }

    this.boxEl.classList.remove('hidden');

    if (this.displayMode === 'source-only') {
      this.primaryLineEl.className = 'omni-line omni-target';
      this.primaryLineEl.textContent = src;
      this.secondaryLineEl.textContent = '';
      this.secondaryLineEl.style.display = 'none';
    } else if (this.displayMode === 'target-only') {
      this.primaryLineEl.className = 'omni-line omni-target';
      this.primaryLineEl.textContent = dst || src;
      this.secondaryLineEl.textContent = '';
      this.secondaryLineEl.style.display = 'none';
    } else {
      // Bilingual mode
      this.secondaryLineEl.style.display = dst ? 'block' : 'none';
      if (this.styleConfig.order === 'target-top' && dst) {
        this.primaryLineEl.className = 'omni-line omni-target';
        this.primaryLineEl.textContent = dst;
        this.secondaryLineEl.className = 'omni-line omni-source';
        this.secondaryLineEl.textContent = src;
      } else {
        this.primaryLineEl.className = 'omni-line omni-source';
        this.primaryLineEl.textContent = src;
        this.secondaryLineEl.className = 'omni-line omni-target';
        this.secondaryLineEl.textContent = dst;
      }
    }

    const showDot =
      this.styleConfig.showDraftBadge && (cue.stage === 'interim' || cue.stage === 'draft');
    this.draftDotEl.style.display = showDot ? 'inline-block' : 'none';

    this.reposition();
  }

  private readonly onWindowLayout = (): void => {
    this.reposition();
  };

  private readonly onFullscreenChange = (): void => {
    this.attachToOptimalParent();
    this.reposition();
    this.renderCue(this.currentCue);
  };

  private isBareVideoFullscreen(): boolean {
    return Boolean(this.targetVideo && document.fullscreenElement === this.targetVideo);
  }

  private attachToOptimalParent(): void {
    if (!this.host) return;
    const fsEl = document.fullscreenElement;
    // Container fullscreen (YouTube / B站 / Kick): reparent inside fullscreenElement and re-promote to Top Layer
    const desiredParent =
      fsEl && fsEl !== this.targetVideo ? fsEl : document.body || document.documentElement;

    if (this.host.parentElement !== desiredParent) {
      this.safeHidePopover(this.host);
      desiredParent.appendChild(this.host);
    }
    // Always re-promote to top of Top Layer stack after fullscreen transitions
    this.safeHidePopover(this.host);
    this.safeShowPopover(this.host);
  }

  private safeShowPopover(el: HTMLElement): void {
    try {
      if (typeof el.showPopover === 'function') {
        el.showPopover();
      }
    } catch {
      // Fallback gracefully when popover API is unavailable or already open
    }
  }

  private safeHidePopover(el: HTMLElement): void {
    try {
      if (typeof el.hidePopover === 'function' && el.matches(':popover-open')) {
        el.hidePopover();
      }
    } catch {
      // ignore
    }
  }

  private applyStyles(): void {
    if (!this.boxEl || !this.primaryLineEl || !this.secondaryLineEl) return;
    const { fontSizePx, targetFontScale, bgOpacity } = this.styleConfig;
    this.boxEl.style.backgroundColor = `rgba(12, 16, 24, ${Math.min(1, Math.max(0.15, bgOpacity))})`;
    this.primaryLineEl.style.fontSize = `${fontSizePx}px`;
    this.secondaryLineEl.style.fontSize = `${Math.round(fontSizePx * targetFontScale)}px`;
  }

  private reposition(): void {
    if (!this.host) return;
    if (!this.targetVideo && !this.viewportMode) return;

    const rect = this.targetVideo
      ? this.targetVideo.getBoundingClientRect()
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

    if (rect.width < 40 || rect.height < 40) {
      this.host.style.display = 'none';
      return;
    }

    this.host.style.display = 'block';
    const centerX = rect.left + rect.width / 2;
    const clampedY = Math.min(96, Math.max(8, this.styleConfig.positionYPercent));
    const topPx = rect.top + (rect.height * clampedY) / 100;
    const maxW = Math.max(200, Math.round((rect.width * this.styleConfig.maxWidthPercent) / 100));

    this.host.style.left = `${Math.round(centerX)}px`;
    this.host.style.top = `${Math.round(topPx)}px`;
    this.host.style.transform = 'translate(-50%, -100%)';
    this.host.style.maxWidth = `${maxW}px`;
  }

  private bindInteractions(): void {
    if (!this.boxEl) return;

    this.boxEl.addEventListener('mouseenter', () => {
      if (this.styleConfig.hoverPause && this.targetVideo && !this.targetVideo.paused) {
        this.wasPausedByHover = true;
        this.targetVideo.pause();
      }
    });

    this.boxEl.addEventListener('mouseleave', () => {
      if (this.wasPausedByHover && this.targetVideo) {
        this.wasPausedByHover = false;
        void this.targetVideo.play().catch(() => {});
      }
    });

    this.boxEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || (!this.targetVideo && !this.viewportMode)) return;
      this.isDragging = true;
      this.dragStartY = ev.clientY;
      this.dragStartPercent = this.styleConfig.positionYPercent;
      this.boxEl?.setPointerCapture(ev.pointerId);
    });

    this.boxEl.addEventListener('pointermove', (ev) => {
      if (!this.isDragging || (!this.targetVideo && !this.viewportMode)) return;
      const height = this.targetVideo
        ? this.targetVideo.getBoundingClientRect().height
        : window.innerHeight;
      if (height <= 0) return;
      const deltaPercent = ((ev.clientY - this.dragStartY) / height) * 100;
      this.styleConfig.positionYPercent = Math.min(
        96,
        Math.max(12, Math.round(this.dragStartPercent + deltaPercent))
      );
      this.reposition();
    });

    const endDrag = (): void => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.callbacks.onPositionYChange?.(this.styleConfig.positionYPercent);
    };
    this.boxEl.addEventListener('pointerup', endDrag);
    this.boxEl.addEventListener('pointercancel', endDrag);
  }

  private renderToNativeCueTrack(cue: SubtitleCue | null): void {
    if (!this.targetVideo) return;
    if (!this.nativeFallbackTrack) {
      this.nativeFallbackTrack = this.targetVideo.addTextTrack('subtitles', 'OmniSub Bilingual', 'zh');
      this.nativeFallbackTrack.mode = 'showing';
    }
    const track = this.nativeFallbackTrack;
    if (track.cues) {
      while (track.cues.length > 0) {
        const first = track.cues[0];
        if (first) track.removeCue(first);
        else break;
      }
    }
    if (!cue || this.displayMode === 'hidden') return;
    const text =
      this.displayMode === 'target-only'
        ? cue.translatedText || cue.sourceText
        : this.displayMode === 'source-only'
          ? cue.sourceText
          : cue.translatedText
            ? `${cue.sourceText}\n${cue.translatedText}`
            : cue.sourceText;

    const nowSec = this.targetVideo.currentTime || 0;
    if (typeof VTTCue !== 'undefined') {
      track.addCue(new VTTCue(nowSec, nowSec + 10, text));
    }
  }

  private clearNativeCueTrack(): void {
    if (!this.nativeFallbackTrack) return;
    const track = this.nativeFallbackTrack;
    if (track.cues) {
      while (track.cues.length > 0) {
        const first = track.cues[0];
        if (first) track.removeCue(first);
        else break;
      }
    }
    track.mode = 'disabled';
  }
}
