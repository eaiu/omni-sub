import { describe, expect, it } from 'vitest';
import {
  buildOmlxRealtimeWsUrl,
  cleanAsrText,
  computePcm16Rms,
  encodePcm16ToWav,
  extractCompletedSentences,
  splitBatchIntoSubtitleSegments,
  VadChunker
} from '../src/index.js';

describe('providers-asr utilities', () => {
  it('builds oMLX realtime WebSocket URL cleanly from http/https baseUrl', () => {
    expect(buildOmlxRealtimeWsUrl('http://127.0.0.1:8000/')).toBe(
      'ws://127.0.0.1:8000/v1/audio/transcriptions/realtime'
    );
    expect(buildOmlxRealtimeWsUrl('https://mac.local:8443')).toBe(
      'wss://mac.local:8443/v1/audio/transcriptions/realtime'
    );
  });

  it('encodes PCM16 samples into valid RIFF/WAVE bytes', () => {
    const samples = new Int16Array([0, 16384, -16384, 32767]);
    const wav = encodePcm16ToWav([samples], 16000);
    expect(wav.byteLength).toBe(44 + samples.length * 2);
    const header = new TextDecoder().decode(wav.slice(0, 4));
    const waveTag = new TextDecoder().decode(wav.slice(8, 12));
    expect(header).toBe('RIFF');
    expect(waveTag).toBe('WAVE');
    expect(computePcm16Rms(samples)).toBeGreaterThan(0.5);
  });

  it('segments speech using pre-roll and silence pause commit', () => {
    const chunker = new VadChunker({
      sampleRate: 16000,
      rmsThreshold: 0.05,
      silenceMs: 400,
      maxChunkMs: 4000,
      minSpeechMs: 300,
      preRollMs: 200
    });

    const silentFrame = new Int16Array(3200); // 200ms silence
    const loudFrame = new Int16Array(3200).fill(6000); // 200ms speech (~0.18 RMS)

    expect(chunker.push(silentFrame, 200).committed).toBeUndefined();
    expect(chunker.push(loudFrame, 400).committed).toBeUndefined();
    expect(chunker.push(loudFrame, 600).committed).toBeUndefined();
    expect(chunker.push(silentFrame, 800).committed).toBeUndefined();
    const result = chunker.push(silentFrame, 1000);
    expect(result.committed).toBeDefined();
    expect(result.committed!.pcmChunks.length).toBe(5);
  });

  it('splits continuous streaming ASR bursts into crisp sentence cues while protecting decimals and abbreviations', () => {
    expect(cleanAsrText('language English<asr_text> <|en|> Hello world!')).toBe('Hello world!');

    const stream =
      "Guys, guys, guys! I'm under cooking. Got locked in. Top left. Okay, that's it. Hold on, wait for";
    const { committed, remainder } = extractCompletedSentences(stream);
    expect(committed.length).toBeGreaterThanOrEqual(2);
    expect(remainder).toBe('Hold on, wait for');

    // Does not split on decimals or Dr.
    const abbrev = extractCompletedSentences('Dr. Smith tested v0.2.1 at 3.5 seconds. Next up');
    expect(abbrev.committed).toEqual(['Dr. Smith tested v0.2.1 at 3.5 seconds.']);
    expect(abbrev.remainder).toBe('Next up');

    // Batch mode flushes trailing clause cleanly and soft-splits overly long unpunctuated speech
    const longUnpunctuated =
      'so basically when the streamer never pauses for breath we still need to cut clean clauses around a comma, so the bilingual subtitle shows up fast without waiting twenty seconds';
    const segs = splitBatchIntoSubtitleSegments(longUnpunctuated);
    expect(segs.length).toBeGreaterThanOrEqual(2);
    expect(segs.every((s) => s.length <= 135)).toBe(true);
  });

  it('deduplicates acoustic boundary overlaps cleanly for English and Chinese chunks', async () => {
    const { deduplicateBoundaryOverlap } = await import('../src/index.js');
    expect(
      deduplicateBoundaryOverlap('we need to rotate top left.', 'rotate top left right now!')
    ).toBe('right now!');
    expect(
      deduplicateBoundaryOverlap('今天我们来看一下这个架构', '一下这个架构的核心优化')
    ).toBe('的核心优化');
    // Completely unrelated next chunk stays intact
    expect(deduplicateBoundaryOverlap('First sentence.', 'Second sentence.')).toBe('Second sentence.');
  });

  it('adapts to quiet lectures, splits at natural breath dips, and retains overlap on hard cuts', () => {
    // 1. Quiet lecture: noise floor 0.0015 -> speaker at 0.006 should trigger even when base threshold is 0.012
    const quietVad = new VadChunker({
      sampleRate: 16000,
      rmsThreshold: 0.012,
      silenceMs: 200,
      maxChunkMs: 3600,
      minSpeechMs: 300,
      preRollMs: 100
    });
    const roomFloor = new Int16Array(1600).fill(50); // ~0.0015 RMS (100ms)
    const quietVoice = new Int16Array(1600).fill(230); // ~0.007 RMS (100ms)
    for (let i = 1; i <= 6; i++) {
      expect(quietVad.push(roomFloor, i * 100).isSpeech).toBe(false);
    }
    expect(quietVad.push(quietVoice, 700).isSpeech).toBe(true);

    // 2. Hard maxChunkMs cut retains trailing overlap into next chunk
    const hardCutVad = new VadChunker({
      sampleRate: 16000,
      rmsThreshold: 0.02,
      silenceMs: 300,
      maxChunkMs: 600,
      minSpeechMs: 300,
      preRollMs: 100,
      overlapMs: 200,
      softDipAfterMs: 5000
    });
    const loud = new Int16Array(1600).fill(4000); // 100ms loud
    let firstCut;
    for (let i = 1; i <= 6; i++) {
      const res = hardCutVad.push(loud, i * 100);
      if (res.committed) firstCut = res.committed;
    }
    expect(firstCut?.hardCut).toBe(true);
    // Next speech push immediately includes retained 200ms overlap -> commits faster!
    const nextRes = hardCutVad.push(loud, 700);
    expect(nextRes.isSpeech).toBe(true);
    const flushed = hardCutVad.flush(800);
    expect(flushed).toBeDefined();
    expect(flushed!.durationMs).toBeGreaterThanOrEqual(300);
  });

  it('demuxes ADTS AAC audio from muxed MPEG-TS packets (PAT/PMT + PES fallback) and discards video', async () => {
    const {
      base64ToUint8Array,
      concatBinaryChunks,
      extractAdtsFromMpegTs,
      isFmp4InitSegment,
      isMpegTsSegment,
      isWebmInitSegment,
      resampleFloat32ToPcm16,
      uint8ArrayToBase64
    } = await import('../src/index.js');

    const buildTsPacket = (pid: number, pusi: boolean, payload: Uint8Array): Uint8Array => {
      const pkt = new Uint8Array(188);
      pkt[0] = 0x47;
      pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
      pkt[2] = pid & 0xff;
      const padLen = 184 - payload.length;
      if (padLen > 0) {
        // Use adaptation field stuffing so payload ends cleanly at byte 188
        pkt[3] = 0x30; // AFC = 3 (adaptation + payload)
        pkt[4] = padLen - 1;
        if (padLen > 1) {
          pkt[5] = 0x00;
          pkt.fill(0xff, 6, 4 + padLen);
        }
        pkt.set(payload, 4 + padLen);
      } else {
        pkt[3] = 0x10; // AFC = 1 (payload only)
        pkt.set(payload.subarray(0, 184), 4);
      }
      return pkt;
    };

    // PAT (PID 0x0000) -> Program 1 uses PMT PID 0x0100
    const patPayload = new Uint8Array([
      0x00, // pointer field
      0x00, // table_id PAT
      0xb0, 0x0d, // section_length = 13
      0x00, 0x01, 0xc1, 0x00, 0x00,
      0x00, 0x01, 0xe1, 0x00, // program 1 -> PMT PID 0x100
      0x00, 0x00, 0x00, 0x00 // CRC
    ]);

    // PMT (PID 0x0100) -> Video PID 0x0102 (0x1b H.264) + Audio PID 0x0101 (0x0f ADTS AAC)
    const pmtPayload = new Uint8Array([
      0x00, // pointer field
      0x02, // table_id PMT
      0xb0, 0x17, // section_length = 23 (9 header + 10 stream entries + 4 CRC)
      0x00, 0x01, 0xc1, 0x00, 0x00,
      0xe1, 0x02, // PCR PID
      0xf0, 0x00, // program_info_length = 0
      0x1b, 0xe1, 0x02, 0xf0, 0x00, // H.264 video PID 0x102
      0x0f, 0xe1, 0x01, 0xf0, 0x00, // ADTS AAC audio PID 0x101
      0x00, 0x00, 0x00, 0x00 // CRC
    ]);

    // Synthetic ADTS audio frame inside PES header (stream_id = 0xC0)
    const fakeAdtsFrame = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0xde, 0xad, 0xbe, 0xef]);
    const pesHeader = new Uint8Array([0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x00, 0x00]);
    const audioPes = concatBinaryChunks(pesHeader, fakeAdtsFrame);

    // Video packet on PID 0x0102 must be completely ignored
    const videoPes = new Uint8Array([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x00, 0x00, 0xaa, 0xbb]);

    const muxedTs = concatBinaryChunks(
      concatBinaryChunks(buildTsPacket(0x0000, true, patPayload), buildTsPacket(0x0100, true, pmtPayload)),
      concatBinaryChunks(buildTsPacket(0x0102, true, videoPes), buildTsPacket(0x0101, true, audioPes))
    );

    expect(isMpegTsSegment(muxedTs)).toBe(true);
    const extracted = extractAdtsFromMpegTs(muxedTs);
    expect(Array.from(extracted)).toEqual(Array.from(fakeAdtsFrame));

    // PES fallback mode when PAT/PMT are absent
    const withoutPatPmt = concatBinaryChunks(
      buildTsPacket(0x0102, true, videoPes),
      buildTsPacket(0x0101, true, audioPes)
    );
    expect(Array.from(extractAdtsFromMpegTs(withoutPatPmt))).toEqual(Array.from(fakeAdtsFrame));

    // fMP4 & WebM init detection
    const fmp4Init = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const fmp4Media = new Uint8Array([0, 0, 0, 12, 0x6d, 0x6f, 0x6f, 0x66, 0, 0, 0, 0]);
    const webmInit = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00]);
    expect(isFmp4InitSegment(fmp4Init)).toBe(true);
    expect(isFmp4InitSegment(fmp4Media)).toBe(false);
    expect(isWebmInitSegment(webmInit)).toBe(true);

    // 48kHz stereo -> 16kHz mono PCM16 resampler
    const chL = new Float32Array(4800).fill(0.5);
    const chR = new Float32Array(4800).fill(0.5);
    const pcm16 = resampleFloat32ToPcm16([chL, chR], 48000, 16000);
    expect(pcm16.length).toBe(1600);
    expect(pcm16[100]).toBeGreaterThan(15000);

    // Stack-safe base64 round-trip on >64KB buffer
    const big = new Uint8Array(70_000);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    const roundTrip = base64ToUint8Array(uint8ArrayToBase64(big));
    expect(roundTrip.length).toBe(big.length);
    expect(roundTrip[65537]).toBe(big[65537]);
  });
});
