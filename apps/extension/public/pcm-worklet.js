/**
 * AudioWorkletProcessor running on the dedicated Web Audio rendering thread.
 * Mixes stereo/multi-channel input to mono, linearly downsamples from native
 * AudioContext sampleRate (typically 48kHz on macOS) to 16,000 Hz, converts to
 * Int16 PCM, and transfers 100ms frames (1600 samples) with zero GC thrashing.
 */
class Pcm16DownsampleProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSamples = 1600; // 100ms @ 16kHz for 2x faster VAD trigger responsiveness
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.outBuf = new Int16Array(this.frameSamples);
    this.outOffset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;

    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    const len = ch0.length;

    while (this.phase < len) {
      const idx = Math.floor(this.phase);
      const frac = this.phase - idx;
      const nextIdx = Math.min(len - 1, idx + 1);

      const s0 = ch1 ? (ch0[idx] + ch1[idx]) * 0.5 : ch0[idx];
      const s1 = ch1 ? (ch0[nextIdx] + ch1[nextIdx]) * 0.5 : ch0[nextIdx];
      const interpolated = s0 + (s1 - s0) * frac;

      const clamped = Math.max(-1, Math.min(1, interpolated));
      this.outBuf[this.outOffset++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this.outOffset >= this.frameSamples) {
        const transferBuf = this.outBuf.buffer;
        this.port.postMessage(transferBuf, [transferBuf]);
        this.outBuf = new Int16Array(this.frameSamples);
        this.outOffset = 0;
      }

      this.phase += this.ratio;
    }

    this.phase -= len;
    return true;
  }
}

registerProcessor('pcm16-downsample-processor', Pcm16DownsampleProcessor);
