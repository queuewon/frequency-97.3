// Wiring only: transport → store → renderer and audio.
import { SynthVoicePlayer } from './audio/synth-voice-player';
import { connectAudio } from './audio/audio-controller';
import { createStore } from './store';
import { createSocketConnection } from './store/socket-connection';
import { mountApp } from './ui/app';
import './ui/style.css';

const root = document.getElementById('app');
if (!root) throw new Error('#app not found');

const store = createStore({ connection: createSocketConnection() });
const audio = connectAudio(store, new SynthVoicePlayer());

mountApp(root, store, {
  onPowerOn: () => {
    // Tune first so the station does not wait on the audio context.
    store.tuneNow();
    audio.powerOn().catch((err: unknown) => console.error('Audio could not start', err));
  },
});
