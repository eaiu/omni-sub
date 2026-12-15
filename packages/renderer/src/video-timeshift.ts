/**
 * Hardware-accelerated Live Video Time-Shift Engine (WebCodecs VideoEncoder -> FIFO -> VideoDecoder).
 *
 * Designed for L3-Live streams (e.g. Kick Live) where future audio does not yet exist:
 * - Captures origin-clean `<video>` frames on native `requestVideoFrameCallback` cadence.
 * - Compresses into a compact H.264 hardware ring buffer (~10-15 MB for 7s @ 1080p60 via Apple VideoToolbox).
 * - Decodes & paints frames onto a pointer-transparent `<canvas>` aligned over `<video>` delayed by `delaySec`,
 *   matching Offscreen Web Audio `DelayNode(delaySec)` and pre-finalized `TimelineStore` subtitles to the ms!
 * - Fails safely and notifies caller immediately on DRM / cross-origin tainted videos so audio delay resets to 0.
 */

export interface DelayedClockSnapshot {
  elapsedMs: number;
  displayClockMs: number;
  warmupRemainingMs: number;
  ready: boolean;
}

/**
 * Pure deterministic clock computation shared across Offscreen audio delay,
 * WebCodecs video delay, and TimelineStore subtitle synchronization.
 */
export function computeDelayedPlaybackClockMs(
  nowEpochMs: number,
  captureStartedAtMs: number,
  delaySec: number
): DelayedClockSnapshot {
  const delayMs = Math.max(0, Math.round(delaySec * 1000));
  const elapsedMs = Math.max(0, nowEpochMs - captureStartedAtMs);
  if (elapsedMs < delayMs) {
    return {
      elapsedMs,
      displayClockMs: 0,
      warmupRemainingMs: delayMs - elapsedMs,
      ready: false
    };
  }
  return {
    elapsedMs,
    displayClockMs: elapsedMs - delayMs,
    warmupRemainingMs: 0,
    ready: true
  };
}

export interface VideoTimeShiftOptions {
  delaySec: number;
  captureStartedAtMs: number;
  onDelayedClock: (displayClockMs: number) => void;
  onWarmupProgress?: (remainingSec: number) => void;
  onFallback: (reason: string) => void;
}

interface QueuedEncodedFrame {
  chunk: EncodedVideoChunk;
  captureMs: number;
  isKey: boolean;
}

export class VideoTimeShiftEngine {
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private encoder: VideoEncoder | null = null;
  private decoder: VideoDecoder | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private queue: QueuedEncodedFrame[] = [];
  private opts: VideoTimeShiftOptions | null = null;
  private running = false;
  private frameCounter = 0;
  private fedFirstKeyframe = false;
  private rvfcHandle: number | null = null;
  private rafHandle: number | null = null;
  private lastWarmupNotifyAt = 0;

  isActive(): boolean {
    return this.running;
  }

  async start(video: HTMLVideoElement, opts: VideoTimeShiftOptions): Promise<boolean> {
    this.stop();

    if (
      typeof VideoEncoder === 'undefined' ||
      typeof VideoDecoder === 'undefined' ||
      typeof VideoFrame === 'undefined'
    ) {
      opts.onFallback('当前浏览器不支持 WebCodecs，已切回实时模式');
      return false;
    }

    if (video.videoWidth < 64 || video.videoHeight < 64) {
      opts.onFallback('视频画面尚未就绪，已切回实时模式');
      return false;
    }

    // Probe origin cleanliness (fails cleanly on Widevine DRM or non-CORS cross-origin MP4)
    try {
      const probe = new VideoFrame(video, { timestamp: 0 });
      probe.close();
    } catch {
      opts.onFallback('该视频受 DRM 或跨域保护无法延迟画面，已自动切回实时同步模式');
      return false;
    }

    // Clamp to max 1080p with even dimensions (required by H.264 encoders)
    const scale = Math.min(1, 1920 / video.videoWidth, 1080 / video.videoHeight);
    const width = Math.max(64, Math.floor((video.videoWidth * scale) / 2) * 2);
    const height = Math.max(64, Math.floor((video.videoHeight * scale) / 2) * 2);

    const codecCandidates =
      width > 1280 ? ['avc1.4D4028', 'avc1.42E01F', 'vp8'] : ['avc1.42E01F', 'vp8'];

    let chosenConfig: VideoEncoderConfig | null = null;
    for (const codec of codecCandidates) {
      const candidate: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate: width > 1280 ? 6_000_000 : 3_500_000,
        framerate: 30,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime'
      };
      try {
        const support = await VideoEncoder.isConfigSupported(candidate);
        if (support.supported) {
          chosenConfig = support.config ?? candidate;
          break;
        }
      } catch {
        // try next codec
      }
    }

    if (!chosenConfig) {
      opts.onFallback('本机硬件编码器不可用，已切回实时模式');
      return false;
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.setAttribute('data-omni-sub-timeshift', 'true');
    canvas.style.position = 'fixed';
    canvas.style.pointerEvents = 'none';
    canvas.style.zIndex = '2147483640';
    canvas.style.background = '#000';
    canvas.style.objectFit = 'contain';

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      opts.onFallback('无法创建画面缓冲画布，已切回实时模式');
      return false;
    }

    // Paint initial frame immediately so warmup shows crisp paused video instead of black
    try {
      ctx.drawImage(video, 0, 0, width, height);
    } catch {
      opts.onFallback('跨域视频禁止绘制画布，已切回实时模式');
      return false;
    }

    this.video = video;
    this.canvas = canvas;
    this.ctx = ctx;
    this.opts = opts;
    this.running = true;
    this.frameCounter = 0;
    this.fedFirstKeyframe = false;
    this.queue = [];

    const decoder = new VideoDecoder({
      output: (frame) => {
        if (this.running && this.ctx && this.canvas) {
          this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
        }
        frame.close();
      },
      error: () => {
        this.failAndStop('硬件视频解码中断，已切回实时模式');
      }
    });

    const encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (!this.running) return;
        if (metadata?.decoderConfig && decoder.state === 'unconfigured') {
          try {
            decoder.configure(metadata.decoderConfig);
          } catch {
            this.failAndStop('硬件视频解码器配置失败，已切回实时模式');
            return;
          }
        }
        const captureMs = Math.round(chunk.timestamp / 1000);
        this.queue.push({
          chunk,
          captureMs,
          isKey: chunk.type === 'key'
        });

        // Bound queue to delay + 5s max to cap RAM under ~15MB even if tab throttles
        const maxSpanMs = Math.round(opts.delaySec * 1000) + 5000;
        while (
          this.queue.length > 60 &&
          captureMs - this.queue[0]!.captureMs > maxSpanMs
        ) {
          this.queue.shift();
        }
      },
      error: () => {
        this.failAndStop('硬件视频编码中断，已切回实时模式');
      }
    });

    try {
      encoder.configure(chosenConfig);
      // Configure decoder proactively when codec doesn't emit out-of-band description (e.g. vp8)
      if (chosenConfig.codec === 'vp8') {
        decoder.configure({ codec: 'vp8', codedWidth: width, codedHeight: height });
      }
    } catch {
      this.stop();
      opts.onFallback('WebCodecs 初始化失败，已切回实时模式');
      return false;
    }

    this.encoder = encoder;
    this.decoder = decoder;

    this.attachCanvasToParent();
    this.repositionCanvas();

    this.resizeObserver = new ResizeObserver(() => this.repositionCanvas());
    this.resizeObserver.observe(video);
    window.addEventListener('scroll', this.onLayout, { passive: true });
    window.addEventListener('resize', this.onLayout, { passive: true });
    document.addEventListener('fullscreenchange', this.onFullscreenChange);

    this.scheduleCapture();
    this.scheduleRender();
    return true;
  }

  stop(): void {
    this.running = false;
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    if (this.rvfcHandle !== null && this.video) {
      const v = this.video as HTMLVideoElement & {
        cancelVideoFrameCallback?: (id: number) => void;
      };
      v.cancelVideoFrameCallback?.(this.rvfcHandle);
      this.rvfcHandle = null;
    }
    window.removeEventListener('scroll', this.onLayout);
    window.removeEventListener('resize', this.onLayout);
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    if (this.encoder) {
      try {
        if (this.encoder.state !== 'closed') this.encoder.close();
      } catch {
        // ignore
      }
      this.encoder = null;
    }
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    if (this.canvas) {
      this.canvas.remove();
      this.canvas = null;
    }
    this.ctx = null;
    this.video = null;
    this.queue = [];
    this.opts = null;
  }

  private failAndStop(reason: string): void {
    const cb = this.opts?.onFallback;
    this.stop();
    cb?.(reason);
  }

  private readonly onLayout = (): void => {
    this.repositionCanvas();
  };

  private readonly onFullscreenChange = (): void => {
    this.attachCanvasToParent();
    this.repositionCanvas();
  };

  private attachCanvasToParent(): void {
    if (!this.canvas) return;
    const fsEl = document.fullscreenElement;
    const targetParent =
      fsEl && fsEl !== this.video ? fsEl : document.body || document.documentElement;
    if (this.canvas.parentElement !== targetParent) {
      targetParent.appendChild(this.canvas);
    }
  }

  private repositionCanvas(): void {
    if (!this.canvas || !this.video) return;
    const rect = this.video.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) {
      this.canvas.style.display = 'none';
      return;
    }
    this.canvas.style.display = 'block';
    this.canvas.style.left = `${Math.round(rect.left)}px`;
    this.canvas.style.top = `${Math.round(rect.top)}px`;
    this.canvas.style.width = `${Math.round(rect.width)}px`;
    this.canvas.style.height = `${Math.round(rect.height)}px`;
  }

  private scheduleCapture(): void {
    if (!this.running || !this.video) return;
    const rvfcVideo = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };

    const captureFrame = (): void => {
      if (!this.running || !this.video || !this.encoder || !this.opts) return;
      if (this.encoder.state === 'configured' && this.encoder.encodeQueueSize < 8) {
        try {
          const captureMs = Math.max(0, Date.now() - this.opts.captureStartedAtMs);
          const frame = new VideoFrame(this.video, {
            timestamp: captureMs * 1000
          });
          const keyFrame = this.frameCounter % 30 === 0;
          this.frameCounter += 1;
          this.encoder.encode(frame, { keyFrame });
          frame.close();
        } catch {
          this.failAndStop('画面帧采集异常，已切回实时模式');
          return;
        }
      }
      this.scheduleCapture();
    };

    if (typeof rvfcVideo.requestVideoFrameCallback === 'function') {
      this.rvfcHandle = rvfcVideo.requestVideoFrameCallback(captureFrame);
    } else {
      window.setTimeout(captureFrame, 33);
    }
  }

  private scheduleRender(): void {
    if (!this.running) return;
    this.rafHandle = requestAnimationFrame(() => {
      if (!this.running || !this.opts || !this.decoder) return;

      const clock = computeDelayedPlaybackClockMs(
        Date.now(),
        this.opts.captureStartedAtMs,
        this.opts.delaySec
      );

      if (!clock.ready) {
        const now = Date.now();
        if (now - this.lastWarmupNotifyAt >= 200) {
          this.lastWarmupNotifyAt = now;
          this.opts.onWarmupProgress?.(clock.warmupRemainingMs / 1000);
        }
        this.scheduleRender();
        return;
      }

      if (this.decoder.state === 'configured') {
        while (
          this.queue.length > 0 &&
          this.queue[0]!.captureMs <= clock.displayClockMs
        ) {
          const item = this.queue.shift()!;
          if (!this.fedFirstKeyframe) {
            if (!item.isKey) continue;
            this.fedFirstKeyframe = true;
          }
          try {
            this.decoder.decode(item.chunk);
          } catch {
            // Skip corrupted delta frame and wait for next keyframe
            this.fedFirstKeyframe = false;
          }
        }
      }

      this.opts.onDelayedClock(clock.displayClockMs);
      this.scheduleRender();
    });
  }
}
