// AudioWorklet for Groot's voice capture. Runs on the audio rendering thread of an AudioContext
// created at 16 kHz (Chromium resamples the microphone), packs 128-sample render quanta into
// 512-sample frames (32 ms) and posts each frame to the page, transferring the buffer (no copy).
export {};

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

const FRAME = 512;

class GrootCaptureProcessor extends AudioWorkletProcessor {
  private buf = new Float32Array(FRAME);
  private n = 0;

  process(inputs: Float32Array[][]): boolean {
    const ch = inputs[0]?.[0];
    if (!ch) return true; // no input connected (yet)
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === FRAME) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(FRAME);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor('groot-capture', GrootCaptureProcessor);
