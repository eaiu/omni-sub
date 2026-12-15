import type { DisplayMode, SubtitleCue } from '@omni-sub/protocol';

interface DocumentPipApi {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
  window?: Window | null;
}

/**
 * Always-on-top floating bilingual subtitle bar powered by Chrome 116+ Document Picture-in-Picture API.
 * Ideal for bare <video> fullscreen fallback, multi-monitor workflows, or reading captions while coding.
 */
export class DocumentPipOverlay {
  private pipWin: Window | null = null;
  private srcEl: HTMLDivElement | null = null;
  private dstEl: HTMLDivElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private displayMode: DisplayMode = 'bilingual';

  static isSupported(): boolean {
    return typeof (window as unknown as { documentPictureInPicture?: DocumentPipApi })
      .documentPictureInPicture !== 'undefined';
  }

  isOpen(): boolean {
    return Boolean(this.pipWin && !this.pipWin.closed);
  }

  async open(initialCue?: SubtitleCue | null): Promise<boolean> {
    const api = (window as unknown as { documentPictureInPicture?: DocumentPipApi })
      .documentPictureInPicture;
    if (!api) return false;

    if (this.isOpen()) {
      this.pipWin?.focus();
      return true;
    }

    const win = await api.requestWindow({ width: 720, height: 156 });
    this.pipWin = win;

    const doc = win.document;
    doc.title = 'OmniSub · 实时双语字幕';
    const style = doc.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body {
        background: #0d1117;
        color: #f8fafc;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
        display: flex;
        flex-direction: column;
        justify-content: center;
        min-height: 100vh;
        padding: 14px 20px;
        gap: 6px;
        overflow: hidden;
      }
      .bar-meta {
        font-size: 11px;
        color: #64748b;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .src {
        font-size: 15px;
        color: #cbd5e1;
        line-height: 1.4;
      }
      .dst {
        font-size: 20px;
        font-weight: 600;
        color: #ffffff;
        line-height: 1.45;
      }
    `;
    doc.head.appendChild(style);

    const meta = doc.createElement('div');
    meta.className = 'bar-meta';
    meta.textContent = 'OmniSub · Document PiP';

    const src = doc.createElement('div');
    src.className = 'src';
    src.textContent = '等待视频语音或字幕...';

    const dst = doc.createElement('div');
    dst.className = 'dst';

    doc.body.append(meta, src, dst);
    this.statusEl = meta;
    this.srcEl = src;
    this.dstEl = dst;

    win.addEventListener('pagehide', () => {
      this.pipWin = null;
      this.srcEl = null;
      this.dstEl = null;
      this.statusEl = null;
    });

    if (initialCue) {
      this.renderCue(initialCue);
    }
    return true;
  }

  setDisplayMode(mode: DisplayMode): void {
    this.displayMode = mode;
  }

  renderCue(cue: SubtitleCue | null): void {
    if (!this.isOpen() || !this.srcEl || !this.dstEl || !this.statusEl) return;
    if (!cue || this.displayMode === 'hidden') {
      this.srcEl.textContent = '';
      this.dstEl.textContent = '';
      return;
    }

    const stageLabel =
      cue.stage === 'final' ? 'FINAL' : cue.stage === 'draft' ? 'DRAFT' : 'LIVE';
    const latency = cue.latencyMs !== undefined ? ` · ${cue.latencyMs}ms` : '';
    this.statusEl.textContent = `OmniSub · ${stageLabel}${latency}`;

    if (this.displayMode === 'source-only') {
      this.srcEl.textContent = '';
      this.dstEl.textContent = cue.sourceText;
    } else if (this.displayMode === 'target-only') {
      this.srcEl.textContent = '';
      this.dstEl.textContent = cue.translatedText || cue.sourceText;
    } else {
      this.srcEl.textContent = cue.sourceText;
      this.dstEl.textContent = cue.translatedText ?? '';
    }
  }

  close(): void {
    if (this.pipWin && !this.pipWin.closed) {
      this.pipWin.close();
    }
    this.pipWin = null;
  }
}
