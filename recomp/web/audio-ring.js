// One producer (game worker), one consumer (AudioWorklet). Counts are frames, samples are stereo.
export const AUDIO = {WRITE:0, READ:1, ENABLED:2, RATE:3, UNDERRUNS:4, PLAYED:5, NONZERO:6, HEADER:32, CAPACITY:16384};
export function createAudioRing() {
  const buffer = new SharedArrayBuffer(AUDIO.HEADER + AUDIO.CAPACITY * 2 * 4);
  new Int32Array(buffer, 0, 8)[AUDIO.RATE] = 48000;
  return buffer;
}
export const audioViews = buffer => ({control:new Int32Array(buffer, 0, 8), samples:new Float32Array(buffer, AUDIO.HEADER)});
