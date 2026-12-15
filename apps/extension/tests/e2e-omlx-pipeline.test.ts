import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SubtitleCue } from '@omni-sub/protocol';
import {
  DualTrackScheduler,
  LookaheadPretranslator,
  TimelineStore,
  TwoTierTranslationCache,
  VodAudioLookaheadScheduler,
  type PersistentCacheRecord,
  type TranslationCacheBackingStore
} from '@omni-sub/core';
import {
  parseHlsMasterMediaStream,
  parseHlsMediaPlaylistSegments,
  parseYouTubeJson3
} from '@omni-sub/adapters-site';
import {
  fetchOmlxModels,
  healthCheckOmlx,
  OmlxOpenAiCompatProvider
} from '@omni-sub/providers-mt';
import {
  concatBinaryChunks,
  encodePcm16ToWav,
  extractAdtsFromMpegTs,
  OmlxChunkedHttpProvider,
  OmlxRealtimeWsProvider,
  transcribeWavSegmentOmlx
} from '@omni-sub/providers-asr';
import { computeDelayedPlaybackClockMs } from '@omni-sub/renderer';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function sendWsText(socket: Duplex, obj: unknown): void {
  if (socket.destroyed) return;
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function createPersistentStore(): {
  store: TranslationCacheBackingStore;
  data: Map<string, string>;
  getManyCalls: () => number;
} {
  const data = new Map<string, string>();
  let gets = 0;
  return {
    data,
    getManyCalls: () => gets,
    store: {
      async getMany(keys: string[]) {
        gets += 1;
        const out = new Map<string, string>();
        for (const k of keys) {
          const val = data.get(k);
          if (val !== undefined) out.set(k, val);
        }
        return out;
      },
      async setMany(records: PersistentCacheRecord[]) {
        for (const r of records) data.set(r.key, r.value);
      },
      async count() {
        return data.size;
      },
      async clear() {
        data.clear();
      }
    }
  };
}

interface MockServerState {
  chatCalls: number;
  batchCalls: number;
  singleCalls: number;
  warmupCalls: number;
  sttHttpCalls: number;
  wsConnections: number;
  wsBinaryFrames: number;
  ttftDelayMs: number;
  lineDelayMs: number;
  vodSegmentDelayMs: number;
  vodSegmentsFetched: number[];
  transientChat503Remaining: number;
  transientStt503Remaining: number;
  dropBatchIndices: Set<number>;
  oomErrorMode: boolean;
  sttScript: string[];
  wsScriptsByConnection: string[][];
  dropFirstWsAfterDeltas: number;
}

function buildSyntheticMuxedTs(segIdx: number): Uint8Array {
  const buildPkt = (pid: number, pusi: boolean, payload: Uint8Array): Uint8Array => {
    const pkt = new Uint8Array(188);
    pkt[0] = 0x47;
    pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    const padLen = 184 - payload.length;
    if (padLen > 0) {
      pkt[3] = 0x30;
      pkt[4] = padLen - 1;
      if (padLen > 1) {
        pkt[5] = 0x00;
        pkt.fill(0xff, 6, 4 + padLen);
      }
      pkt.set(payload, 4 + padLen);
    } else {
      pkt[3] = 0x10;
      pkt.set(payload.subarray(0, 184), 4);
    }
    return pkt;
  };
  const pat = new Uint8Array([
    0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0
  ]);
  const pmt = new Uint8Array([
    0x00, 0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x02, 0xf0, 0x00, 0x1b, 0xe1,
    0x02, 0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0
  ]);
  const adts = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, segIdx & 0xff, 0x55]);
  const pes = concatBinaryChunks(
    new Uint8Array([0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x00, 0x00]),
    adts
  );
  return concatBinaryChunks(
    concatBinaryChunks(buildPkt(0x0000, true, pat), buildPkt(0x0100, true, pmt)),
    buildPkt(0x0101, true, pes)
  );
}

class MockOmlxServer {
  private server: http.Server;
  private openSockets = new Set<Duplex>();
  baseUrl = '';

  state: MockServerState = this.createDefaultState();

  constructor() {
    this.server = http.createServer((req, res) => void this.handleHttp(req, res));
    this.server.on('upgrade', (req, socket) => this.handleWsUpgrade(req, socket));
  }

  private createDefaultState(): MockServerState {
    return {
      chatCalls: 0,
      batchCalls: 0,
      singleCalls: 0,
      warmupCalls: 0,
      sttHttpCalls: 0,
      wsConnections: 0,
      wsBinaryFrames: 0,
      ttftDelayMs: 6,
      lineDelayMs: 3,
      vodSegmentDelayMs: 5,
      vodSegmentsFetched: [],
      transientChat503Remaining: 0,
      transientStt503Remaining: 0,
      dropBatchIndices: new Set<number>(),
      oomErrorMode: false,
      sttScript: [],
      wsScriptsByConnection: [],
      dropFirstWsAfterDeltas: 0
    };
  }

  reset(): void {
    this.state = this.createDefaultState();
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind MockOmlxServer');
    }
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    for (const sock of this.openSockets) {
      sock.destroy();
    }
    this.openSockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';

    if (req.method === 'GET' && url === '/vod/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(
        [
          '#EXTM3U',
          '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
          '1080p.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=420000,RESOLUTION=640x360',
          '360p.m3u8'
        ].join('\n')
      );
      return;
    }

    if (req.method === 'GET' && url === '/vod/360p.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-PLAYLIST-TYPE:VOD'];
      for (let i = 0; i < 6; i++) {
        lines.push('#EXTINF:4.000,', `seg_${i}.ts`);
      }
      lines.push('#EXT-X-ENDLIST');
      res.end(lines.join('\n'));
      return;
    }

    const vodSegMatch = /^\/vod\/seg_(\d+)\.ts$/.exec(url);
    if (req.method === 'GET' && vodSegMatch) {
      const idx = Number(vodSegMatch[1]);
      let aborted = false;
      req.on('close', () => {
        aborted = true;
      });
      if (this.state.vodSegmentDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.state.vodSegmentDelayMs));
      }
      if (aborted || res.writableEnded) return;
      this.state.vodSegmentsFetched.push(idx);
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end(Buffer.from(buildSyntheticMuxedTs(idx)));
      return;
    }

    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'Qwen3-ASR-1.7B', owned_by: 'omlx' },
            { id: 'distil_streaming_conformer_80ms_v2', owned_by: 'omlx' },
            { id: 'Hy-MT3-7B-MLX-6bit', owned_by: 'omlx' },
            { id: 'Hy-MT3-1.8B-MLX-6bit', owned_by: 'omlx' }
          ]
        })
      );
      return;
    }

    if (req.method === 'POST' && url === '/v1/audio/transcriptions') {
      const rawBuf = await this.readBody(req);
      this.state.sttHttpCalls += 1;

      if (this.state.transientStt503Remaining > 0) {
        this.state.transientStt503Remaining -= 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Temporary ASR busy' } }));
        return;
      }

      // Verify genuine RIFF/WAVE bytes arrived inside multipart FormData
      const hasRiffWave = rawBuf.includes(Buffer.from('RIFF')) && rawBuf.includes(Buffer.from('WAVE'));
      if (!hasRiffWave) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Missing WAV header' } }));
        return;
      }

      const bodyStr = rawBuf.toString('latin1');
      if (bodyStr.includes('verbose_json')) {
        const vodMatch = /filename="vod-seg-(\d+)\.wav"/i.exec(bodyStr);
        const segIdx = vodMatch ? Number(vodMatch[1]) : 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            language: 'en',
            text: `Segment ${segIdx} part A. Segment ${segIdx} part B.`,
            segments: [
              { start: 0.0, end: 1.9, text: `Segment ${segIdx} part A.` },
              { start: 2.0, end: 3.9, text: `Segment ${segIdx} part B.` }
            ]
          })
        );
        return;
      }

      const chunkMatch = /filename="omlx-http-(\d+)\.wav"/i.exec(bodyStr);
      const chunkIdx = chunkMatch ? Number(chunkMatch[1]) - 1 : -1;
      const nextText =
        chunkIdx >= 0 && this.state.sttScript[chunkIdx] !== undefined
          ? this.state.sttScript[chunkIdx]!
          : (this.state.sttScript.shift() ?? 'Default fallback transcript.');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: nextText, language: 'en' }));
      return;
    }

    if (req.method === 'POST' && url === '/v1/chat/completions') {
      const rawBuf = await this.readBody(req);
      const body = JSON.parse(rawBuf.toString('utf8')) as {
        max_tokens?: number;
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };

      if (body.max_tokens === 1 && body.stream === false) {
        this.state.warmupCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '好' } }] }));
        return;
      }

      this.state.chatCalls += 1;

      if (this.state.oomErrorMode) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'Model does not fit under the dynamic memory ceiling (48GB)' }
          })
        );
        return;
      }

      if (this.state.transientChat503Remaining > 0) {
        this.state.transientChat503Remaining -= 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'oMLX worker warming up' } }));
        return;
      }

      const userMsg = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
      const numberedMatches = Array.from(userMsg.matchAll(/^\[(\d+)\]\s*(.+)$/gm));

      // Stream SSE response (respecting client abort cleanly!)
      let aborted = false;
      req.on('close', () => {
        aborted = true;
      });

      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      await sleep(this.state.ttftDelayMs);
      if (aborted || res.writableEnded) return;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });

      if (numberedMatches.length > 1) {
        this.state.batchCalls += 1;
        for (const match of numberedMatches) {
          if (aborted || res.writableEnded) return;
          const idx = Number(match[1]);
          const src = (match[2] ?? '').trim();
          if (this.state.dropBatchIndices.has(idx)) {
            continue; // Deliberately omit this line to test automatic single-cue repair!
          }
          const lineOut = `[${idx}] 译(${src})\n`;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: lineOut } }] })}\n\n`);
          await sleep(this.state.lineDelayMs);
        }
      } else {
        this.state.singleCalls += 1;
        // Extract the actual last line of the user prompt (after instructions/context/label)
        const lines = userMsg
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const srcLine = (lines[lines.length - 1] ?? userMsg).trim();
        const translated = `译(${srcLine})`;
        const mid = Math.max(1, Math.floor(translated.length / 2));
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: translated.slice(0, mid) } }] })}\n\n`
        );
        await sleep(this.state.lineDelayMs);
        if (!aborted && !res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: translated.slice(mid) } }] })}\n\n`
          );
        }
      }

      if (!aborted && !res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  }

  private handleWsUpgrade(req: IncomingMessage, socket: Duplex): void {
    if (req.url !== '/v1/audio/transcriptions/realtime') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    );

    this.openSockets.add(socket);
    const connIndex = this.state.wsConnections;
    this.state.wsConnections += 1;

    const deltasForThisConn = [...(this.state.wsScriptsByConnection[connIndex] ?? [])];
    let emittedOnThisConn = 0;
    let buf = Buffer.alloc(0);

    socket.on('close', () => this.openSockets.delete(socket));
    socket.on('error', () => this.openSockets.delete(socket));

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let payloadLen = buf[1]! & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;

        const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
        const rawPayload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        const payload = Buffer.from(rawPayload);
        if (maskKey) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] = payload[i]! ^ maskKey[i % 4]!;
          }
        }
        buf = buf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (opcode === 0x01) {
          const msg = JSON.parse(payload.toString('utf8')) as { type?: string };
          if (msg.type === 'start') {
            sendWsText(socket, { type: 'ready' });
          } else if (msg.type === 'stop') {
            socket.end();
          }
        } else if (opcode === 0x02) {
          this.state.wsBinaryFrames += 1;
          if (deltasForThisConn.length > 0) {
            const delta = deltasForThisConn.shift()!;
            sendWsText(socket, { type: 'transcript.delta', delta, language: 'en' });
            emittedOnThisConn += 1;
            if (
              connIndex === 0 &&
              this.state.dropFirstWsAfterDeltas > 0 &&
              emittedOnThisConn >= this.state.dropFirstWsAfterDeltas
            ) {
              // Simulate unexpected mid-stream server disconnect!
              setTimeout(() => socket.destroy(), 15);
            }
          }
        }
      }
    });
  }
}

describe('End-to-End OmniSub Pipeline against Real Local Mock oMLX (HTTP + SSE + WebSocket)', () => {
  const server = new MockOmlxServer();

  beforeAll(async () => {
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  beforeEach(() => {
    server.reset();
  });

  it('1. verifies healthCheckOmlx, model auto-classification, and silent 1-token warmup()', async () => {
    const endpoint = { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 };
    const health = await healthCheckOmlx(endpoint);
    expect(health.ok).toBe(true);
    expect(health.modelCount).toBe(4);

    const models = await fetchOmlxModels(endpoint);
    expect(models.filter((m) => m.category === 'asr').map((m) => m.id)).toEqual([
      'Qwen3-ASR-1.7B',
      'distil_streaming_conformer_80ms_v2'
    ]);
    expect(models.find((m) => m.id === 'Hy-MT3-7B-MLX-6bit')?.recommendedPreset).toBe('hy-mt3');

    const provider = new OmlxOpenAiCompatProvider({
      endpoint,
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });
    await provider.warmup();
    expect(server.state.warmupCalls).toBe(1);
    expect(server.state.chatCalls).toBe(0);
  });

  it('2. coalesces YouTube ASR micro-fragments -> packed SSE batching -> 0ms persistent cache replay', async () => {
    // 24 overlapping 1-3 word micro-fragments representing 4 real spoken sentences
    const rawYtJson3 = {
      events: [
        { tStartMs: 1000, dDurationMs: 4500, segs: [{ utf8: 'Welcome' }] },
        { tStartMs: 1300, dDurationMs: 4500, segs: [{ utf8: 'Welcome back' }] },
        { tStartMs: 1700, dDurationMs: 4500, segs: [{ utf8: 'everyone to' }] },
        { tStartMs: 2100, dDurationMs: 4500, segs: [{ utf8: 'our deep dive' }] },
        { tStartMs: 2500, dDurationMs: 4500, segs: [{ utf8: 'on Apple Silicon.' }] },

        { tStartMs: 4200, dDurationMs: 4500, segs: [{ utf8: 'Today we' }] },
        { tStartMs: 4600, dDurationMs: 4500, segs: [{ utf8: 'Today we will' }] },
        { tStartMs: 5000, dDurationMs: 4500, segs: [{ utf8: 'benchmark KV cache' }] },
        { tStartMs: 5400, dDurationMs: 4500, segs: [{ utf8: 'performance on' }] },
        { tStartMs: 5800, dDurationMs: 4500, segs: [{ utf8: 'unified memory.' }] },

        { tStartMs: 8000, dDurationMs: 4500, segs: [{ utf8: 'Notice how' }] },
        { tStartMs: 8400, dDurationMs: 4500, segs: [{ utf8: 'packed batches' }] },
        { tStartMs: 8800, dDurationMs: 4500, segs: [{ utf8: 'cut round trips' }] },
        { tStartMs: 9200, dDurationMs: 4500, segs: [{ utf8: 'by six times.' }] },

        { tStartMs: 11500, dDurationMs: 4500, segs: [{ utf8: 'And when you' }] },
        { tStartMs: 11900, dDurationMs: 4500, segs: [{ utf8: 'reopen the video' }] },
        { tStartMs: 12300, dDurationMs: 4500, segs: [{ utf8: 'every subtitle' }] },
        { tStartMs: 12700, dDurationMs: 4500, segs: [{ utf8: 'loads instantly!' }] }
      ]
    };

    const seeds = parseYouTubeJson3(rawYtJson3, 'en');
    // 18 raw micro-fragments coalesced cleanly down into 4 complete non-overlapping sentences!
    expect(seeds).toHaveLength(4);
    for (let i = 0; i < seeds.length - 1; i++) {
      expect(seeds[i]!.endMs).toBeLessThanOrEqual(seeds[i + 1]!.startMs);
    }

    const persistent = createPersistentStore();
    const cacheRun1 = new TwoTierTranslationCache(persistent.store, 1000);
    const timeline1 = new TimelineStore();
    const provider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });

    const pre1 = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline1,
        translationCache: cacheRun1,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 60,
        contextWindowSize: 3,
        enableBatchTranslation: true,
        batchSize: 6
      }
    );

    pre1.loadTrack('yt:apple-silicon:en', seeds, 0);
    await pre1.waitForIdle();
    await cacheRun1.flushWrites();

    expect(pre1.getProgress()).toEqual({ translated: 4, total: 4 });
    // Urgent tier packs first 3 cues in 1 batch + remaining 1 cue -> <= 2 HTTP calls instead of 18!
    expect(server.state.chatCalls).toBeLessThanOrEqual(2);
    expect(server.state.batchCalls).toBeGreaterThanOrEqual(1);
    expect(timeline1.getById(seeds[0]!.id)?.translatedText).toContain('Welcome back everyone');

    // Simulate full SW restart + reopening the same video: fresh L0 cache & fresh TimelineStore,
    // sharing ONLY the persistent store (IndexedDB equivalent).
    const chatCallsBeforeReplay = server.state.chatCalls;
    const cacheRun2 = new TwoTierTranslationCache(persistent.store, 1000);
    const timeline2 = new TimelineStore();
    const pre2 = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline2,
        translationCache: cacheRun2,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 60,
        contextWindowSize: 3,
        enableBatchTranslation: true,
        batchSize: 6
      }
    );

    const t0 = performance.now();
    pre2.loadTrack('yt:apple-silicon:en', seeds, 0);
    await pre2.waitForIdle();
    const replayElapsedMs = performance.now() - t0;

    // 0ms-class instant replay with ZERO LLM HTTP calls!
    expect(server.state.chatCalls).toBe(chatCallsBeforeReplay);
    expect(pre2.getProgress()).toEqual({ translated: 4, total: 4 });
    expect(replayElapsedMs).toBeLessThan(80);
    expect(cacheRun2.getStatsSync().hitRate).toBe(1);
  });

  it('3. runs Tier 2 background full-VOD prefetch and preempts instantaneously on user seek', async () => {
    server.state.ttftDelayMs = 35;
    server.state.lineDelayMs = 8;

    const seeds = Array.from({ length: 18 }, (_, i) => ({
      id: `vod-${i}`,
      startMs: i * 10_000,
      endMs: i * 10_000 + 6000,
      sourceText: `VOD line number ${i} with unique content.`,
      sourceLang: 'en' as const,
      sourceType: 'L1_API' as const
    }));

    const provider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });
    const timeline = new TimelineStore();
    const pre = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 25,
        contextWindowSize: 2,
        enableBatchTranslation: true,
        batchSize: 6,
        enableBackgroundPrefetch: true
      }
    );

    pre.loadTrack('yt:vod:en', seeds, 0);
    await new Promise((r) => setTimeout(r, 15));

    // User immediately seeks to 150s -> cancels stale early jobs and prioritizes 150s..175s!
    pre.updatePlaybackTime(150_000, true);
    await pre.waitForIdle(10_000);

    // Because enableBackgroundPrefetch=true, Tier 0/1 finished seek target first AND Tier 2 completed all 18 cues!
    expect(pre.getProgress()).toEqual({ translated: 18, total: 18 });
    expect(timeline.getById('vod-15')?.translatedText).toContain('VOD line number 15');
    expect(timeline.getById('vod-17')?.translatedText).toContain('VOD line number 17');
    // Packed batching translated 18 cues in far fewer requests than 18!
    expect(server.state.chatCalls).toBeLessThanOrEqual(6);
  });

  it('4. self-heals transient HTTP 503 + missing packed batch line [3], and never wastes retries on OOM', async () => {
    server.state.transientChat503Remaining = 1;
    server.state.dropBatchIndices = new Set([3]);

    const seeds = Array.from({ length: 6 }, (_, i) => ({
      id: `heal-${i + 1}`,
      startMs: i * 3000,
      endMs: i * 3000 + 2500,
      sourceText: `Resilience test sentence ${i + 1}.`,
      sourceLang: 'en' as const,
      sourceType: 'L2_TRACK' as const
    }));

    const provider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3',
      maxRetries: 2
    });
    const timeline = new TimelineStore();
    const pre = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 60,
        lookbehindSec: 3,
        contextWindowSize: 2,
        enableBatchTranslation: true,
        batchSize: 6
      }
    );

    // Start at t=0 with cues spread across urgent [0..12s] & lookahead; force a 6-item batch by setting playback at 0s and checking all 6 complete!
    // Even better: call translatePackedBatchStream directly via pretranslator with all 6 cues at t=20s (lookahead tier -> full pack of 6!)
    const lookaheadSeeds = seeds.map((s, i) => ({
      ...s,
      startMs: 15_000 + i * 2000,
      endMs: 16_500 + i * 2000
    }));
    pre.loadTrack('l2:heal', lookaheadSeeds, 0);
    await pre.waitForIdle();

    // 100% completion despite HTTP 503 AND missing [3] in batch reply!
    expect(pre.getProgress()).toEqual({ translated: 6, total: 6 });
    expect(timeline.getById('heal-3')?.translatedText).toBe('译(Resilience test sentence 3.)');
    expect(server.state.singleCalls).toBeGreaterThanOrEqual(1);

    // Now test non-retryable OOM 500 -> MUST fail fast in 1 request (0 wasted retries!)
    server.reset();
    server.state.oomErrorMode = true;
    await expect(
      provider.translateStream(
        'Test OOM fast fail.',
        { sourceLang: 'en', targetLang: 'zh', history: [] },
        () => {}
      )
    ).rejects.toThrow(/dynamic memory ceiling/i);
    expect(server.state.chatCalls).toBe(1);
  });

  it('5. runs Kick live HTTP chunked ASR with 503 retry + overlap dedup + DualTrackScheduler (fastTrack: null)', async () => {
    server.state.transientStt503Remaining = 1;
    server.state.sttScript = [
      'Guys push mid right now.',
      'right now! Watch top left, he is flanking us.'
    ];

    const mtProvider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });

    const emitted: SubtitleCue[] = [];
    const scheduler = new DualTrackScheduler(
      {
        fastTrack: null, // Mirrors real MV3 Service Worker where Chrome Translator API is null
        qualityTrack: mtProvider,
        onCueEmit: (cue) => emitted.push(cue)
      },
      {
        bilingualPolicy: 'en-to-zh',
        contextWindowSize: 4
      }
    );

    const asr = new OmlxChunkedHttpProvider();
    const session = await asr.startSession(
      {
        baseUrl: server.baseUrl,
        apiKey: '',
        model: 'Qwen3-ASR-1.7B',
        languageHint: 'en',
        sampleRate: 16000,
        hotwords: ['flanking'],
        vadRmsThreshold: 0.02,
        vadSilenceMs: 200,
        maxChunkMs: 600
      },
      {
        onPartial: () => {},
        onFinal: (cueId, text, lang, startMs, endMs) => {
          scheduler.handleFinal({ cueId, text, hintedLang: lang, startMs, endMs, sourceType: 'L3_ASR' });
        },
        onError: () => {}
      }
    );

    const loudFrame = new Int16Array(1600).fill(5000); // 100ms loud speech
    const silentFrame = new Int16Array(1600); // 100ms silence

    // Utterance 1 (600ms -> hits hard cut, retains 200ms acoustic overlap into pre-roll)
    for (let i = 1; i <= 6; i++) session.pushPcm16(loudFrame, i * 100);
    // Utterance 2 (200ms overlap + 200ms loud + 200ms silence -> commits cleanly on silence)
    session.pushPcm16(loudFrame, 700);
    session.pushPcm16(loudFrame, 800);
    session.pushPcm16(silentFrame, 900);
    session.pushPcm16(silentFrame, 1000);

    await session.flush();
    await scheduler.flush();
    await session.stop();

    // 1 initial 503 + 2 successful WAV transcriptions = 3 HTTP STT calls
    expect(server.state.sttHttpCalls).toBe(3);

    const finals = emitted.filter((c) => c.stage === 'final');
    expect(finals.length).toBeGreaterThanOrEqual(2);
    expect(finals[0]!.sourceText).toBe('Guys push mid right now.');
    expect(finals[0]!.translatedText).toBe('译(Guys push mid right now.)');
    // Overlapping "right now!" stripped cleanly from Chunk 2!
    expect(finals[1]!.sourceText).toBe('Watch top left, he is flanking us.');
    expect(finals[1]!.translatedText).toBe('译(Watch top left, he is flanking us.)');
  });

  it('6. runs Kick non-stop Realtime WebSocket ASR with mid-stream server drop, auto-reconnect, and bilingual output', async () => {
    server.state.wsScriptsByConnection = [
      // Connection 1 streams continuous deltas WITHOUT transcript.done, then gets forcefully dropped!
      ['Guys, guys, guys! ', "I'm locked in top left. ", 'Hold on wait'],
      // Connection 2 resumes seamlessly after automatic reconnect!
      ['Okay we actually won that fight! ', 'Let us push the nexus now.']
    ];
    server.state.dropFirstWsAfterDeltas = 3;

    const mtProvider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });

    const emitted: SubtitleCue[] = [];
    const nonFatalErrors: string[] = [];
    let sawFatal = false;

    const scheduler = new DualTrackScheduler(
      {
        fastTrack: null,
        qualityTrack: mtProvider,
        onCueEmit: (cue) => emitted.push(cue)
      },
      {
        bilingualPolicy: 'en-to-zh',
        contextWindowSize: 4
      }
    );

    const wsProvider = new OmlxRealtimeWsProvider();
    const session = await wsProvider.startSession(
      {
        baseUrl: server.baseUrl,
        apiKey: '',
        model: 'distil_streaming_conformer_80ms_v2',
        languageHint: 'en',
        sampleRate: 16000,
        vadRmsThreshold: 0.015,
        vadSilenceMs: 320,
        maxChunkMs: 3600
      },
      {
        onPartial: (cueId, text, lang, timestampMs) => {
          void scheduler.handlePartial({ cueId, text, hintedLang: lang, startMs: timestampMs });
        },
        onFinal: (cueId, text, lang, startMs, endMs) => {
          scheduler.handleFinal({ cueId, text, hintedLang: lang, startMs, endMs, sourceType: 'L3_ASR' });
        },
        onError: (err, fatal) => {
          if (fatal) sawFatal = true;
          else nonFatalErrors.push(err.message);
        }
      }
    );

    const speechFrame = new Int16Array(1600).fill(4500);
    // Feed 3 frames on connection 1 -> triggers 3 deltas + forced server socket close
    session.pushPcm16(speechFrame, 100);
    session.pushPcm16(speechFrame, 200);
    session.pushPcm16(speechFrame, 300);

    // Wait for auto-reconnect (first backoff is 500ms)
    const reconnectDeadline = Date.now() + 2500;
    while (server.state.wsConnections < 2 && Date.now() < reconnectDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(server.state.wsConnections).toBe(2);
    expect(sawFatal).toBe(false);
    expect(nonFatalErrors.some((m) => m.includes('自动重连'))).toBe(true);

    // Wait briefly for ready handshake on connection 2, then send frames to receive connection 2 deltas
    await new Promise((r) => setTimeout(r, 80));
    session.pushPcm16(speechFrame, 1000);
    session.pushPcm16(speechFrame, 1100);
    await new Promise((r) => setTimeout(r, 120));

    await session.flush();
    await scheduler.flush();
    await session.stop();

    const finals = emitted.filter((c) => c.stage === 'final' && Boolean(c.translatedText));
    // Must have cleanly split & translated sentences from BOTH connection 1 and connection 2!
    expect(finals.length).toBeGreaterThanOrEqual(4);
    expect(finals.some((c) => c.sourceText.includes("I'm locked in top left."))).toBe(true);
    expect(finals.some((c) => c.sourceText.includes('Hold on wait'))).toBe(true);
    expect(finals.some((c) => c.sourceText.includes('Okay we actually won that fight!'))).toBe(true);
    expect(finals.some((c) => c.sourceText.includes('Let us push the nexus now.'))).toBe(true);
    expect(finals.every((c) => Boolean(c.translatedText && c.translatedText.startsWith('译(')))).toBe(
      true
    );
  });

  it('7. stress tests a 120-cue VOD track with packed batching + cache dedup under high throughput', async () => {
    server.state.ttftDelayMs = 2;
    server.state.lineDelayMs = 1;

    // 120 cues where 30% reuse recurring phrases (realistic movie/course/livestream repetition)
    const seeds = Array.from({ length: 120 }, (_, i) => {
      const text =
        i % 3 === 0
          ? `Recurring phrase number ${i % 12} in the stream.`
          : `Unique spoken cue #${i} discussing architecture.`;
      return {
        id: `stress-${i}`,
        startMs: i * 1500,
        endMs: i * 1500 + 1400,
        sourceText: text,
        sourceLang: 'en' as const,
        sourceType: 'L1_API' as const
      };
    });

    const persistent = createPersistentStore();
    const cache = new TwoTierTranslationCache(persistent.store, 5000);
    const timeline = new TimelineStore();
    const provider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 8000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });

    const pre = new LookaheadPretranslator(
      {
        provider,
        timelineStore: timeline,
        translationCache: cache,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 60,
        contextWindowSize: 3,
        enableBatchTranslation: true,
        batchSize: 8,
        enableBackgroundPrefetch: true
      }
    );

    pre.loadTrack('yt:stress-120', seeds, 0);
    await pre.waitForIdle(15_000);
    await cache.flushWrites();

    expect(pre.getProgress()).toEqual({ translated: 120, total: 120 });
    // 120 cues translated in <= 22 packed HTTP requests (>5.4x compression vs 120 single calls!)
    expect(server.state.chatCalls).toBeLessThanOrEqual(22);
    expect(cache.getStatsSync().hitCount).toBeGreaterThanOrEqual(25);
  });

  it('8. runs L3-VOD HLS audio look-ahead (master -> 360p -> MPEG-TS demux -> verbose_json ASR -> Buffer Lock -> seek preemption)', async () => {
    server.state.vodSegmentDelayMs = 8;
    server.state.ttftDelayMs = 4;
    server.state.lineDelayMs = 2;

    // Step 1: Fetch HLS master & auto-select lowest bitrate variant (360p)
    const masterUrl = `${server.baseUrl}/vod/master.m3u8`;
    const masterRes = await fetch(masterUrl);
    const masterChoice = parseHlsMasterMediaStream(await masterRes.text(), masterUrl);
    expect(masterChoice.isMaster).toBe(true);
    expect(masterChoice.lowestVariantUrl).toBe(`${server.baseUrl}/vod/360p.m3u8`);

    // Step 2: Parse media playlist into chronological VOD segments
    const mediaRes = await fetch(masterChoice.lowestVariantUrl!);
    const playlist = parseHlsMediaPlaylistSegments(
      await mediaRes.text(),
      masterChoice.lowestVariantUrl!
    );
    expect(playlist.isVod).toBe(true);
    expect(playlist.segments).toHaveLength(6);

    const persistent = createPersistentStore();
    const cache = new TwoTierTranslationCache(persistent.store, 1000);
    const timeline = new TimelineStore();
    const mtProvider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });

    const pre = new LookaheadPretranslator(
      {
        provider: mtProvider,
        timelineStore: timeline,
        translationCache: cache,
        onBatchSync: () => {},
        onCueReady: () => {}
      },
      {
        bilingualPolicy: 'en-to-zh',
        lookaheadSec: 45,
        contextWindowSize: 2,
        enableBatchTranslation: true,
        batchSize: 6
      }
    );

    const vodTrackId = 'vod:hls:kick-replay';
    pre.loadTrack(vodTrackId, [], 0);
    // Before any segment is transcribed, Buffer Lock sees 0s buffered ahead -> NOT ready!
    expect(pre.getBufferStatus(0, 8).bufferedAheadSec).toBe(0);

    const vodScheduler = new VodAudioLookaheadScheduler(
      {
        processSegment: async (seg, signal) => {
          const resp = await fetch(seg.url, { signal });
          const tsBytes = new Uint8Array(await resp.arrayBuffer());
          const adts = extractAdtsFromMpegTs(tsBytes);
          expect(adts.length).toBeGreaterThan(0);
          // Encode synthetic decoded 16kHz PCM16 WAV (simulating Offscreen decodeAudioData)
          const wavBytes = encodePcm16ToWav([new Int16Array(1600).fill(1200)], 16000);
          const transcribed = await transcribeWavSegmentOmlx({
            baseUrl: server.baseUrl,
            apiKey: '',
            model: 'Qwen3-ASR-1.7B',
            languageHint: 'en',
            wavBytes,
            segmentId: `vod-seg-${seg.index}`,
            segmentStartMs: seg.startMs,
            segmentEndMs: seg.endMs,
            signal
          });
          return transcribed.map((c) => ({
            ...c,
            sourceType: 'L3_VOD_LOOKAHEAD' as const
          }));
        },
        onSegmentSeeds: (trackId, seeds) => {
          pre.appendSeeds(trackId, seeds);
        }
      },
      {
        lookaheadSec: 12, // Covers segments 0, 1, 2 (0..12s) at t=0
        concurrency: 2
      }
    );

    vodScheduler.loadPlaylist(vodTrackId, playlist.segments, 0);
    await vodScheduler.waitForIdle(8000);
    await pre.waitForIdle(8000);

    // Lead 8s is now both ASR-transcribed AND translated -> Buffer Lock unlocks cleanly!
    expect(vodScheduler.isLeadTranscribed(0, 8)).toBe(true);
    const bufAt0 = pre.getBufferStatus(0, 8);
    expect(bufAt0.ready).toBe(true);
    expect(bufAt0.bufferedAheadSec).toBeGreaterThanOrEqual(8);
    expect(timeline.findActiveCueAt(500)?.sourceText).toBe('Segment 0 part A.');
    expect(timeline.findActiveCueAt(500)?.translatedText).toBe('译(Segment 0 part A.)');
    expect(timeline.findActiveCueAt(6500)?.translatedText).toBe('译(Segment 1 part B.)');

    // User seeks forward to t=16s -> prioritizes segments 4 & 5 immediately!
    vodScheduler.updatePlaybackTime(16_000, true);
    pre.updatePlaybackTime(16_000, true);
    await vodScheduler.waitForIdle(8000);
    await pre.waitForIdle(8000);
    await cache.flushWrites();

    expect(vodScheduler.isLeadTranscribed(16_000, 8)).toBe(true);
    const bufAt16 = pre.getBufferStatus(16_000, 8);
    expect(bufAt16.ready).toBe(true);
    expect(timeline.findActiveCueAt(16_500)?.sourceText).toBe('Segment 4 part A.');
    expect(timeline.findActiveCueAt(16_500)?.translatedText).toBe('译(Segment 4 part A.)');
    expect(timeline.findActiveCueAt(22_500)?.translatedText).toBe('译(Segment 5 part B.)');
    expect(persistent.data.size).toBeGreaterThanOrEqual(8);
  });

  it('9. synchronizes L3-Live Time-Shift delayed audio/video clock with already-finalized bilingual subtitles', async () => {
    const captureStartedAtMs = 1_750_000_000_000;
    const delaySec = 7;

    const mtProvider = new OmlxOpenAiCompatProvider({
      id: 'omlx-quality:Hy-MT3-7B-MLX-6bit',
      endpoint: { baseUrl: server.baseUrl, apiKey: '', timeoutMs: 5000 },
      model: 'Hy-MT3-7B-MLX-6bit',
      preset: 'hy-mt3'
    });
    const timeline = new TimelineStore();
    const scheduler = new DualTrackScheduler(
      {
        fastTrack: null,
        qualityTrack: mtProvider,
        onCueEmit: (cue) => timeline.upsert(cue)
      },
      {
        bilingualPolicy: 'en-to-zh',
        contextWindowSize: 4
      }
    );

    // Live audio captured at session clock t=1000..3400ms finishes ASR + MT long before t+7000ms!
    scheduler.handleFinal({
      cueId: 'live-1',
      text: 'He is flanking from top river right now!',
      hintedLang: 'en',
      startMs: 1000,
      endMs: 3400,
      sourceType: 'L3_ASR'
    });
    await scheduler.flush();

    // During warmup (now = captureStart + 3s), delayed clock is NOT ready yet (4s remaining)
    const warmupSnap = computeDelayedPlaybackClockMs(
      captureStartedAtMs + 3000,
      captureStartedAtMs,
      delaySec
    );
    expect(warmupSnap.ready).toBe(false);
    expect(warmupSnap.warmupRemainingMs).toBe(4000);

    // At now = captureStart + 8.5s (delaySec = 7s), delayed video + audio hit t = 1500ms:
    // TimelineStore returns the ALREADY-FINALIZED bilingual cue at the exact millisecond!
    const syncedSnap = computeDelayedPlaybackClockMs(
      captureStartedAtMs + 8500,
      captureStartedAtMs,
      delaySec
    );
    expect(syncedSnap.ready).toBe(true);
    expect(syncedSnap.displayClockMs).toBe(1500);

    const activeCue = timeline.findActiveCueAt(syncedSnap.displayClockMs);
    expect(activeCue).toBeDefined();
    expect(activeCue!.stage).toBe('final');
    expect(activeCue!.sourceText).toBe('He is flanking from top river right now!');
    expect(activeCue!.translatedText).toBe('译(He is flanking from top river right now!)');
  });
});
