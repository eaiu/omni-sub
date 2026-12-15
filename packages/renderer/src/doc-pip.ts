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
      if (initialCue) this.renderCue(initialCue);
      return true;
    }

    const win = await api.requestWindow({ width: 760, height: 176 });
    this.pipWin = win;

    const doc = win.document;
    doc.title = 'OmniSub · 实时双语字幕';
    const style = doc.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body {
        width: 100%;
        min-height: 100%;
        background: #0d1117;
        color: #f8fafc;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      }
      body {
        display: flex;
        flex-direction: column;
        justify-content: flex-start;
        padding: 12px 18px;
        gap: 6px;
        overflow-y: auto;
      }
      .bar-meta {
        font-size: 11px;
        color: #64748b;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        flex-shrink: 0;
      }
      .src {
        font-size: 15px;
        color: #cbd5e1;
        line-height: 1.42;
        word-break: break-word;
        overflow-wrap: anywhere;
      }
      .dst {
        font-size: 20px;
        font-weight: 600;
        color: #ffffff;
        line-height: 1.45;
        word-break: break-word;
        overflow-wrap: anywhere;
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
      this.statusEl.textContent = 'OmniSub · 等待字幕...';
      this.srcEl.textContent = cue ? '' : '等待视频语音或字幕...';
      this.dstEl.textContent = '';
      return;
    }

    const stageLabel =
      cue.stage === 'final' ? 'FINAL' : cue.stage === 'draft' ? 'DRAFT' : 'LIVE';
    const latency = cue.latencyMs !== undefined && cue.latencyMs > 0 ? ` · ${cue.latencyMs}ms` : '';
    this.statusEl.textContent = `OmniSub · ${stageLabel}${latency}`;

    const srcText = cue.sourceText.trim();
    const dstText = (cue.translatedText ?? '').trim();

    if (this.displayMode === 'source-only') {
      this.srcEl.textContent = '';
      this.dstEl.textContent = srcText;
    } else if (this.displayMode === 'target-only') {
      this.srcEl.textContent = '';
      this.dstEl.textContent = dstText || srcText;
    } else {
      this.srcEl.textContent = srcText;
      this.dstEl.textContent = dstText;
    }

    try {
      this.pipWin?.scrollTo(0, this.pipWin.document.body.scrollHeight);
    } catch {
      // ignore
    }
  }

  close(): void {
    if (this.pipWin && !this.pipWin.closed) {
      this.pipWin.close();
    }
    this.pipWin = null;
  }
}
