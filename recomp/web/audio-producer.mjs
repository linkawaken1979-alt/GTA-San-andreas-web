import {mixDSound} from '../../src/audio-mixer.js';
import {AUDIO, audioViews} from './audio-ring.js';

export function createAudioProducer(buffer, ds, mem, clock = () => performance.now()) {
  const {control, samples} = audioViews(buffer), scratch = new Float32Array(8192);
  const stats = {frames:0, nonzero:0, peak:0, resyncs:0};
  let nextTime = null;
  function pump() {
    // ds.mixedUntil: how far the buffers have been read; dsound.js play cursors follow it (wall clock while muted)
    if (!Atomics.load(control, AUDIO.ENABLED)) { nextTime = null; ds.mixedUntil = undefined; return; }
    const rate = Atomics.load(control, AUDIO.RATE), now = clock();
    if (nextTime === null || now - nextTime > 160) { nextTime = now - 50; stats.resyncs++; }
    let write = Atomics.load(control, AUDIO.WRITE) >>> 0;
    const queued = (write - (Atomics.load(control, AUDIO.READ) >>> 0)) >>> 0;
    const frames = Math.min(4096, Math.floor((now - nextTime) * rate / 1000), AUDIO.CAPACITY - queued);
    if (frames < 128) return;
    mixDSound(ds, mem, rate, nextTime, frames, scratch);
    for (let i = 0; i < frames; i++) {
      const at = ((write + i) % AUDIO.CAPACITY) * 2, l = scratch[i * 2], r = scratch[i * 2 + 1];
      samples[at] = l; samples[at + 1] = r;
      const peak = Math.max(Math.abs(l), Math.abs(r));
      stats.peak = Math.max(stats.peak, peak); if (peak > 1e-5) stats.nonzero++;
    }
    Atomics.store(control, AUDIO.WRITE, (write + frames) | 0);
    stats.frames += frames; nextTime += frames * 1000 / rate; ds.mixedUntil = nextTime;
  }
  return {pump, stats, snapshot:() => ({...stats, dsound:ds.stats, played:Atomics.load(control, AUDIO.PLAYED) >>> 0,
    outputNonzero:Atomics.load(control, AUDIO.NONZERO) >>> 0, underruns:Atomics.load(control, AUDIO.UNDERRUNS) >>> 0})};
}
