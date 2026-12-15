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
});
