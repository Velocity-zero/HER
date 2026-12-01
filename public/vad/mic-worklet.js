/**
 * HER — Low-Latency Mic Capture AudioWorkletProcessor (20ms frames)
 *
 * Off-main-thread fallback microphone capture used when Silero ONNX VAD
 * is unavailable (e.g. restricted runtimes or headless browser mocks).
 * Emits ~20ms PCM frames (960 samples @ 48kHz) + precomputed RMS to avoid
 * deprecated ScriptProcessorNode quantization and main-thread jank.
 */
class HerMicProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetMs = options?.processorOptions?.frameMs ?? 20;
    this.frameSize = Math.max(256, Math.round((sampleRate * targetMs) / 1000));
    this.buffer = new Float32Array(this.frameSize);
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    let readPos = 0;
    while (readPos < channel.length) {
      const remaining = this.frameSize - this.offset;
      const toCopy = Math.min(remaining, channel.length - readPos);
      this.buffer.set(channel.subarray(readPos, readPos + toCopy), this.offset);
      this.offset += toCopy;
      readPos += toCopy;

      if (this.offset >= this.frameSize) {
        let sum = 0;
        for (let i = 0; i < this.frameSize; i++) {
          const s = this.buffer[i];
          sum += s * s;
        }
        const rms = Math.sqrt(sum / this.frameSize);
        const frame = this.buffer;
        this.buffer = new Float32Array(this.frameSize);
        this.offset = 0;
        this.port.postMessage({ frame, rms }, [frame.buffer]);
      }
    }

    return true;
  }
}

registerProcessor("her-mic-processor", HerMicProcessor);
