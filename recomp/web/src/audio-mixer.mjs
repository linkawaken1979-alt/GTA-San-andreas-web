// DirectSound PCM -> interleaved stereo float32. Time is in the same milliseconds as dsound.mjs.
// Mixing in the game worker keeps guest memory private; only mixed samples reach the audio worklet.
const gain = db => db <= -10000 ? 0 : 10 ** ((db ?? 0) / 2000);
const length = v => Math.hypot(...v);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

function spatialGains(d, listener) {
  let volume = gain(d.volume), pan = (d.pan ?? 0) / 10000;
  const b = d.spatial;
  if (b && b.mode !== 2) {
    const l = listener ?? {position:[0, 0, 0], front:[0, 0, 1], top:[0, 1, 0], rolloff:1};
    const rel = b.position.map((v, i) => v - (b.mode === 1 ? 0 : l.position[i]));
    const dist = length(rel), min = Math.max(b.min, 1e-6), max = Math.max(b.max, min);
    if ((d.flags & 0x20000) && dist >= max) volume = 0; // DSBCAPS_MUTE3DATMAXDISTANCE
    volume *= min / (min + Math.max(0, Math.min(dist, max) - min) * Math.max(0, l.rolloff));
    const front = b.mode === 1 ? [0, 0, 1] : l.front, top = b.mode === 1 ? [0, 1, 0] : l.top;
    const right = [top[1] * front[2] - top[2] * front[1], top[2] * front[0] - top[0] * front[2], top[0] * front[1] - top[1] * front[0]];
    pan = dist ? Math.max(-1, Math.min(1, dot(rel, right) / (dist * (length(right) || 1)))) : 0;
    if (b.outside < 360 && dist && length(b.cone)) {
      const angle = Math.acos(Math.max(-1, Math.min(1, -dot(rel, b.cone) / (dist * length(b.cone))))) * 180 / Math.PI;
      const blend = Math.max(0, Math.min(1, (angle - b.inside / 2) / Math.max(1e-6, (b.outside - b.inside) / 2)));
      volume *= gain(b.outsideVolume * blend);
    }
    // Preserve centre volume; attenuate the ear opposite the source.
    return [volume * Math.min(1, 1 - pan), volume * Math.min(1, 1 + pan)];
  }
  return [volume * gain(Math.min(0, -(d.pan ?? 0))), volume * gain(Math.min(0, d.pan ?? 0))];
}

export function mixDSound(ds, mem, sampleRate, startTime, frames, out = new Float32Array(frames * 2)) {
  out.fill(0, 0, frames * 2);
  const primary = [...ds.buffers].find(d => d.primary), master = gain(primary?.volume);
  for (const d of ds.buffers) {
    if (d.primary || !d.playing || !d.base || !d.size) continue;
    const f = d.format, bytes = f.bits / 8, count = Math.floor(d.size / f.align);
    if (f.tag !== 1 || ![8, 16, 24, 32].includes(f.bits) || ![1, 2].includes(f.channels) || !count) continue;
    // Gains move from the previous block's to this one's over RAMP samples: the game updates the volume and
    // position of 3D sounds every frame, and a step per block is heard as crackle.
    const [left, right] = spatialGains(d, primary?.listener), [left0, right0] = d.mixGains ?? [left, right];
    d.mixGains = [left, right];
    if (!left && !right && !left0 && !right0) continue;
    const ramp = Math.min(frames, RAMP);
    const raw = mem.u8 ? mem.u8.subarray(d.base, d.base + d.size) : mem.readBytes(d.base, d.size);
    const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const sample = (frame, channel) => {
      const offset = frame * f.align + Math.min(channel, f.channels - 1) * bytes;
      if (f.bits === 8) return (v.getUint8(offset) - 128) / 128;
      if (f.bits === 16) return v.getInt16(offset, true) / 32768;
      if (f.bits === 24) return ((v.getUint8(offset) | v.getUint8(offset + 1) << 8 | v.getInt8(offset + 2) << 16)) / 8388608;
      return v.getInt32(offset, true) / 2147483648;
    };
    const rate = d.frequency || f.rate, step = rate / sampleRate;
    let pos = d.startPosition / f.align + (startTime - d.startedAt) * rate / 1000;
    for (let i = 0; i < frames; i++, pos += step) {
      if (startTime + i * 1000 / sampleRate < d.startedAt || pos < 0) continue;
      if (!d.looping && pos >= count) break;
      const p = d.looping ? pos % count : pos, a = Math.floor(p), b = a + 1 < count ? a + 1 : d.looping ? 0 : a, frac = p - a;
      const l = sample(a, 0), r = sample(a, 1), k = i < ramp ? i / ramp : 1;
      out[i * 2] += (l + (sample(b, 0) - l) * frac) * (left0 + (left - left0) * k) * master;
      out[i * 2 + 1] += (r + (sample(b, 1) - r) * frac) * (right0 + (right - right0) * k) * master;
    }
  }
  limit(ds, sampleRate, out, frames);
  return out;
}

// Several loud 3D voices at 0 dB often add up to 2x full scale (bike sounds, people talking); clipping that
// distorts. Peak limiter: the gain drops at once to keep the sample under LIMIT and recovers over ~150 ms.
const LIMIT = 0.95, RELEASE_SECONDS = 0.15, RAMP = 256;
function limit(ds, sampleRate, out, frames) {
  const release = 1 - Math.exp(-1 / (RELEASE_SECONDS * sampleRate));
  let g = ds.limiterGain ?? 1;
  for (let i = 0; i < frames; i++) {
    const l = out[i * 2], r = out[i * 2 + 1], peak = Math.max(Math.abs(l), Math.abs(r));
    const target = peak > LIMIT ? LIMIT / peak : 1;
    g = target < g ? target : g + (target - g) * release;
    out[i * 2] = l * g; out[i * 2 + 1] = r * g;
  }
  ds.limiterGain = g;
}
