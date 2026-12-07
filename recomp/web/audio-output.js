import {AUDIO, audioViews, createAudioRing} from './audio-ring.js';

// AudioContext is created/resumed inside a user gesture, as required by browser autoplay policy.
export function createAudioOutput(button = null) {
  const buffer = createAudioRing(), {control} = audioViews(buffer);
  let context = null, node = null, loading = null, muted = false, stopped = false;
  const update = () => {
    const running = context?.state === 'running' && !!node && !muted && !stopped;
    Atomics.store(control, AUDIO.ENABLED, running ? 1 : 0);
    if (button) {
      button.textContent = stopped ? 'Audio stopped' : muted ? 'Unmute' : running ? 'Mute' : 'Unmute';
      button.dataset.state = stopped ? 'stopped' : running ? 'running' : 'suspended';
      button.setAttribute('aria-pressed', String(running));
    }
  };
  async function resume() {
    if (muted || stopped) return;
    try {
      if (!context) {
        context = new AudioContext({sampleRate:48000, latencyHint:'interactive'});
        Atomics.store(control, AUDIO.RATE, context.sampleRate);
        context.onstatechange = update;
        loading = context.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url)).then(() => {
          node = new AudioWorkletNode(context, 'sa-audio', {numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[2], processorOptions:{buffer}});
          node.connect(context.destination);
        });
      }
      const resumed = context.resume(); // call before awaiting module loading to retain the user gesture
      await Promise.all([loading, resumed]); update();
    } catch (e) {
      if (button) {
        button.textContent = 'Retry audio'; button.title = String(e.message ?? e); button.dataset.state = 'error';
      }
    }
  }
  button?.addEventListener('click', () => { muted = context?.state === 'running' && !!node ? !muted : false; update(); if (!muted) void resume(); });
  update();
  return {buffer, resume, stop() { stopped = true; update(); void context?.suspend(); }};
}
