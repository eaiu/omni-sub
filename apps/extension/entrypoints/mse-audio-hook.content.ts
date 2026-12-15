/**
 * Passive MAIN-world MSE audio SourceBuffer tap for L3-VOD Audio Look-Ahead.
 * - Strictly non-destructive: never modifies, delays, or rejects host MediaSource calls.
 * - Zero steady-state overhead when inactive: only caches tiny (<64KB) init segments until
 *   explicitly enabled by Background via `SET_MSE_TAP_ENABLED`.
 * - When active on captionless DASH/MSE VODs (YouTube/Bilibili/courses), captures the player's
 *   already-buffered 30-60s future audio segments along with exact timeline `[startMs, endMs]`.
 */

interface TrackedAudioBuffer {
  mimeType: string;
  initBase64: string | null;
  initSent: boolean;
}

const MAX_SEGMENT_BYTES = 3_500_000;
const MAX_INIT_BYTES = 128_000;

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + CHUNK));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function looksLikeAudioInit(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  // WebM EBML header
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return true;
  }
  // ISO-BMFF ftyp or moov box
  const type = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
  return type === 'ftyp' || type === 'moov';
}

function extractBytes(data: BufferSource): Uint8Array | null {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export default defineContentScript({
  matches: ['<all_urls>'],
  world: 'MAIN',
  runAt: 'document_start',
  allFrames: true,

  main() {
    const win = window as unknown as Record<string, unknown>;
    if (win.__OMNISUB_MSE_HOOK_INSTALLED__) return;
    win.__OMNISUB_MSE_HOOK_INSTALLED__ = true;

    if (typeof MediaSource === 'undefined' || typeof SourceBuffer === 'undefined') {
      return;
    }

    let tapEnabled = false;
    const trackedMap = new WeakMap<SourceBuffer, TrackedAudioBuffer>();
    const activeBuffers = new Set<SourceBuffer>();

    const postSegment = (
      mimeType: string,
      startMs: number,
      endMs: number,
      isInit: boolean,
      dataBase64: string
    ): void => {
      try {
        window.postMessage(
          {
            source: 'omnisub-mse-hook',
            type: 'MSE_AUDIO_SEGMENT',
            mimeType,
            startMs,
            endMs,
            isInit,
            dataBase64
          },
          '*'
        );
      } catch {
        // Ignore cross-frame postMessage errors
      }
    };

    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function omniSubAddSourceBuffer(
      mimeType: string
    ): SourceBuffer {
      const sb = origAddSourceBuffer.call(this, mimeType);
      try {
        if (typeof mimeType === 'string' && /^audio\//i.test(mimeType.trim())) {
          trackedMap.set(sb, {
            mimeType: mimeType.trim(),
            initBase64: null,
            initSent: false
          });
          activeBuffers.add(sb);
        }
      } catch {
        // Non-destructive guard
      }
      return sb;
    };

    const origAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function omniSubAppendBuffer(data: BufferSource): void {
      const meta = trackedMap.get(this);
      if (meta) {
        try {
          const bytes = extractBytes(data);
          if (bytes && bytes.byteLength > 0 && bytes.byteLength <= MAX_SEGMENT_BYTES) {
            const isInit = !meta.initBase64 || (bytes.byteLength <= MAX_INIT_BYTES && looksLikeAudioInit(bytes));
            if (isInit && bytes.byteLength <= MAX_INIT_BYTES) {
              // Copy init bytes synchronously before appendBuffer mutates/detaches view
              const initCopy = bytes.slice();
              meta.initBase64 = bytesToBase64(initCopy);
              meta.initSent = false;
              if (tapEnabled) {
                meta.initSent = true;
                postSegment(meta.mimeType, 0, 0, true, meta.initBase64);
              }
            } else if (tapEnabled) {
              const prevEndSec =
                this.buffered.length > 0 ? this.buffered.end(this.buffered.length - 1) : 0;
              const copy = bytes.slice();
              if (meta.initBase64 && !meta.initSent) {
                meta.initSent = true;
                postSegment(meta.mimeType, 0, 0, true, meta.initBase64);
              }
              this.addEventListener(
                'updateend',
                () => {
                  try {
                    if (!tapEnabled || this.buffered.length === 0) return;
                    const newEndSec = this.buffered.end(this.buffered.length - 1);
                    const startSec =
                      newEndSec > prevEndSec
                        ? prevEndSec
                        : this.buffered.start(this.buffered.length - 1);
                    const startMs = Math.max(0, Math.round(startSec * 1000));
                    const endMs = Math.max(startMs + 500, Math.round(newEndSec * 1000));
                    postSegment(meta.mimeType, startMs, endMs, false, bytesToBase64(copy));
                  } catch {
                    // ignore buffered read error after detach
                  }
                },
                { once: true }
              );
            }
          }
        } catch {
          // Non-destructive guard
        }
      }
      return origAppendBuffer.call(this, data);
    };

    window.addEventListener('message', (ev: MessageEvent) => {
      if (ev.source !== window) return;
      const data = ev.data as { source?: string; type?: string; enabled?: boolean } | null;
      if (!data || data.source !== 'omnisub-content-bridge') return;
      if (data.type === 'SET_MSE_TAP_ENABLED') {
        tapEnabled = Boolean(data.enabled);
        if (tapEnabled) {
          for (const sb of activeBuffers) {
            const meta = trackedMap.get(sb);
            if (meta?.initBase64 && !meta.initSent) {
              meta.initSent = true;
              postSegment(meta.mimeType, 0, 0, true, meta.initBase64);
            }
          }
        }
      }
    });
  }
});
