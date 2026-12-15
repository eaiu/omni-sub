/**
 * Zero-dependency binary media utilities for L3-VOD Audio Look-Ahead:
 * - ISO/IEC 13818-1 MPEG-TS (.ts) audio demuxer (extracts ADTS AAC / MPEG audio frames, discards video)
 * - ISO-BMFF fMP4 (.m4s/.mp4) & WebM init-segment detection and concatenation
 * - Fast Float32 multi-channel AudioBuffer -> 16kHz mono Int16 PCM resampler
 * - Stack-safe Base64 encoding/decoding for cross-process binary transfer
 */

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;

// MPEG-TS PMT audio stream types
const AUDIO_STREAM_TYPES = new Set([
  0x03, // MPEG-1 Audio (MP3)
  0x04, // MPEG-2 Audio
  0x0f, // ISO/IEC 13818-7 ADTS AAC
  0x11 // ISO/IEC 14496-3 LATM AAC
]);

export function isMpegTsSegment(bytes: Uint8Array): boolean {
  if (bytes.length < TS_PACKET_SIZE) return false;
  if (bytes[0] === TS_SYNC_BYTE && (bytes.length < TS_PACKET_SIZE * 2 || bytes[TS_PACKET_SIZE] === TS_SYNC_BYTE)) {
    return true;
  }
  return false;
}

export function isFmp4InitSegment(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  let offset = 0;
  for (let boxes = 0; boxes < 6 && offset + 8 <= bytes.length; boxes++) {
    const size =
      ((bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]!) >>>
      0;
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!
    );
    if (type === 'ftyp' || type === 'moov') return true;
    if (type === 'moof' || type === 'mdat') return false;
    if (size < 8) break;
    offset += size;
  }
  return false;
}

export function isWebmInitSegment(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

export function concatBinaryChunks(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function findTsSyncOffset(bytes: Uint8Array): number {
  const maxScan = Math.min(bytes.length - TS_PACKET_SIZE, TS_PACKET_SIZE * 4);
  for (let i = 0; i <= maxScan; i++) {
    if (bytes[i] !== TS_SYNC_BYTE) continue;
    if (i + TS_PACKET_SIZE >= bytes.length || bytes[i + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
      return i;
    }
  }
  return -1;
}

function getTsPayloadOffset(bytes: Uint8Array, pktStart: number): number {
  const afc = (bytes[pktStart + 3]! >> 4) & 0x03;
  // 0x01 = payload only, 0x03 = adaptation field + payload
  if (afc !== 1 && afc !== 3) return -1;
  let offset = pktStart + 4;
  if (afc === 3) {
    const afLen = bytes[offset]!;
    offset += 1 + afLen;
  }
  return offset < pktStart + TS_PACKET_SIZE ? offset : -1;
}

/**
 * Extracts raw audio elementary stream bytes (ADTS AAC / MPEG audio) from a muxed MPEG-TS (.ts)
 * HLS media segment, discarding all video packets so Chrome's `AudioContext.decodeAudioData()`
 * can decode 10 seconds of audio in ~5ms.
 */
export function extractAdtsFromMpegTs(tsBytes: Uint8Array): Uint8Array {
  const startOffset = findTsSyncOffset(tsBytes);
  if (startOffset < 0) return new Uint8Array(0);

  let pmtPid = -1;
  let audioPid = -1;

  // Pass 1: Locate PAT -> PMT -> Audio PID
  for (let pos = startOffset; pos + TS_PACKET_SIZE <= tsBytes.length; pos += TS_PACKET_SIZE) {
    if (tsBytes[pos] !== TS_SYNC_BYTE) continue;
    const pusi = (tsBytes[pos + 1]! & 0x40) !== 0;
    const pid = ((tsBytes[pos + 1]! & 0x1f) << 8) | tsBytes[pos + 2]!;
    const payloadStart = getTsPayloadOffset(tsBytes, pos);
    if (payloadStart < 0) continue;

    if (pid === 0 && pusi && pmtPid < 0) {
      const pointer = tsBytes[payloadStart]!;
      const tableStart = payloadStart + 1 + pointer;
      if (tableStart + 12 <= pos + TS_PACKET_SIZE && tsBytes[tableStart] === 0x00) {
        const sectionLen =
          ((tsBytes[tableStart + 1]! & 0x0f) << 8) | tsBytes[tableStart + 2]!;
        const entriesEnd = Math.min(pos + TS_PACKET_SIZE, tableStart + 3 + sectionLen - 4);
        for (let e = tableStart + 8; e + 4 <= entriesEnd; e += 4) {
          const programNum = (tsBytes[e]! << 8) | tsBytes[e + 1]!;
          if (programNum !== 0) {
            pmtPid = ((tsBytes[e + 2]! & 0x1f) << 8) | tsBytes[e + 3]!;
            break;
          }
        }
      }
    } else if (pid === pmtPid && pmtPid >= 0 && pusi && audioPid < 0) {
      const pointer = tsBytes[payloadStart]!;
      const tableStart = payloadStart + 1 + pointer;
      if (tableStart + 12 <= pos + TS_PACKET_SIZE && tsBytes[tableStart] === 0x02) {
        const sectionLen =
          ((tsBytes[tableStart + 1]! & 0x0f) << 8) | tsBytes[tableStart + 2]!;
        const progInfoLen =
          ((tsBytes[tableStart + 10]! & 0x0f) << 8) | tsBytes[tableStart + 11]!;
        const entriesEnd = Math.min(pos + TS_PACKET_SIZE, tableStart + 3 + sectionLen - 4);
        let cursor = tableStart + 12 + progInfoLen;
        while (cursor + 5 <= entriesEnd) {
          const streamType = tsBytes[cursor]!;
          const elemPid = ((tsBytes[cursor + 1]! & 0x1f) << 8) | tsBytes[cursor + 2]!;
          const esInfoLen = ((tsBytes[cursor + 3]! & 0x0f) << 8) | tsBytes[cursor + 4]!;
          if (AUDIO_STREAM_TYPES.has(streamType)) {
            audioPid = elemPid;
            break;
          }
          cursor += 5 + esInfoLen;
        }
      }
    }

    if (audioPid >= 0) break;
  }

  // Fallback: if PAT/PMT wasn't in this slice, detect PES audio stream_id (0xC0..0xDF)
  if (audioPid < 0) {
    for (let pos = startOffset; pos + TS_PACKET_SIZE <= tsBytes.length; pos += TS_PACKET_SIZE) {
      if (tsBytes[pos] !== TS_SYNC_BYTE) continue;
      const pusi = (tsBytes[pos + 1]! & 0x40) !== 0;
      if (!pusi) continue;
      const pid = ((tsBytes[pos + 1]! & 0x1f) << 8) | tsBytes[pos + 2]!;
      const payloadStart = getTsPayloadOffset(tsBytes, pos);
      if (payloadStart < 0 || payloadStart + 4 > pos + TS_PACKET_SIZE) continue;
      if (
        tsBytes[payloadStart] === 0x00 &&
        tsBytes[payloadStart + 1] === 0x00 &&
        tsBytes[payloadStart + 2] === 0x01 &&
        tsBytes[payloadStart + 3]! >= 0xc0 &&
        tsBytes[payloadStart + 3]! <= 0xdf
      ) {
        audioPid = pid;
        break;
      }
    }
  }

  if (audioPid < 0) return new Uint8Array(0);

  // Pass 2: Collect elementary audio stream payload from all packets matching audioPid
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (let pos = startOffset; pos + TS_PACKET_SIZE <= tsBytes.length; pos += TS_PACKET_SIZE) {
    if (tsBytes[pos] !== TS_SYNC_BYTE) continue;
    const pid = ((tsBytes[pos + 1]! & 0x1f) << 8) | tsBytes[pos + 2]!;
    if (pid !== audioPid) continue;

    const pusi = (tsBytes[pos + 1]! & 0x40) !== 0;
    let payloadStart = getTsPayloadOffset(tsBytes, pos);
    const pktEnd = pos + TS_PACKET_SIZE;
    if (payloadStart < 0 || payloadStart >= pktEnd) continue;

    if (
      pusi &&
      payloadStart + 9 <= pktEnd &&
      tsBytes[payloadStart] === 0x00 &&
      tsBytes[payloadStart + 1] === 0x00 &&
      tsBytes[payloadStart + 2] === 0x01
    ) {
      const pesHeaderDataLen = tsBytes[payloadStart + 8]!;
      payloadStart += 9 + pesHeaderDataLen;
      if (payloadStart >= pktEnd) continue;
    }

    const slice = tsBytes.subarray(payloadStart, pktEnd);
    chunks.push(slice);
    totalBytes += slice.length;
  }

  const out = new Uint8Array(totalBytes);
  let writePos = 0;
  for (const c of chunks) {
    out.set(c, writePos);
    writePos += c.length;
  }
  return out;
}

/**
 * Downmixes multi-channel Float32 PCM (e.g. from AudioContext.decodeAudioData) to mono
 * and linearly resamples from `inputSampleRate` (44.1/48kHz) to `targetSampleRate` (16kHz) Int16.
 */
export function resampleFloat32ToPcm16(
  channels: Float32Array[],
  inputSampleRate: number,
  targetSampleRate = 16000
): Int16Array {
  if (channels.length === 0 || channels[0]!.length === 0 || inputSampleRate <= 0) {
    return new Int16Array(0);
  }
  const ch0 = channels[0]!;
  const ch1 = channels.length > 1 ? channels[1]! : null;
  const inputLen = ch0.length;
  const ratio = inputSampleRate / targetSampleRate;
  const outLen = Math.max(1, Math.floor(inputLen / ratio));
  const out = new Int16Array(outLen);

  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const nextIdx = Math.min(inputLen - 1, idx + 1);

    const s0 = ch1 ? (ch0[idx]! + ch1[idx]!) * 0.5 : ch0[idx]!;
    const s1 = ch1 ? (ch0[nextIdx]! + ch1[nextIdx]!) * 0.5 : ch0[nextIdx]!;
    const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
  }

  return out;
}

/** Stack-safe Uint8Array -> Base64 encoder (handles multi-MB audio segments without stack overflow). */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + CHUNK));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Stack-safe Base64 -> Uint8Array decoder. */
export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
