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
});
