const WRITE = 0, READ = 1, ENABLED = 2, RATE = 3, UNDERRUNS = 4, PLAYED = 5, NONZERO = 6, HEADER = 32, CAPACITY = 16384;

class SAAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sab = options?.processorOptions?.buffer;
    this.control = sab ? new Int32Array(sab, 0, 8) : null;
    this.samples = sab ? new Float32Array(sab, HEADER) : null;
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const leftOut = out[0], rightOut = out[1] || out[0], frames = leftOut.length;
    if (!this.control || !this.samples || !Atomics.load(this.control, ENABLED)) {
      leftOut.fill(0);
      if (rightOut !== leftOut) rightOut.fill(0);
      return true;
    }
    const write = Atomics.load(this.control, WRITE) >>> 0;
    let read = Atomics.load(this.control, READ) >>> 0;
    const avail = Math.min(frames, (write - read) >>> 0);
    let hadNonzero = 0;
    for (let i = 0; i < avail; i++) {
      const idx = ((read + i) % CAPACITY) * 2;
      const l = this.samples[idx] || 0;
      const r = this.samples[idx + 1] || 0;
      leftOut[i] = l;
      if (rightOut !== leftOut) rightOut[i] = r;
      if (Math.abs(l) > 1e-5 || Math.abs(r) > 1e-5) hadNonzero = 1;
    }
    if (avail < frames) {
      leftOut.fill(0, avail);
      if (rightOut !== leftOut) rightOut.fill(0, avail);
      Atomics.add(this.control, UNDERRUNS, 1);
    }
    read = (read + avail) | 0;
    Atomics.store(this.control, READ, read);
    Atomics.add(this.control, PLAYED, avail);
    if (hadNonzero) Atomics.add(this.control, NONZERO, 1);
    return true;
  }
}

registerProcessor('sa-audio', SAAudioProcessor);
