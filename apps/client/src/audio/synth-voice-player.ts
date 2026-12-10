import { BROADCAST_VOICE_COUNT } from '@frequency/contracts';
import type { VoicePlayer, VoiceStart } from './voice-player';

// Timbre per voiceId: carrier wave, pitch, formant and syllable rate.
interface VoiceTimbre {
  wave: OscillatorType;
  pitchHz: number;
  formantHz: number;
  syllablesPerSecond: number;
}

const TIMBRES: readonly VoiceTimbre[] = [
  { wave: 'sawtooth', pitchHz: 110, formantHz: 700, syllablesPerSecond: 3.2 },
  { wave: 'square', pitchHz: 190, formantHz: 1100, syllablesPerSecond: 4.1 },
  { wave: 'triangle', pitchHz: 150, formantHz: 900, syllablesPerSecond: 2.6 },
  { wave: 'sawtooth', pitchHz: 230, formantHz: 1400, syllablesPerSecond: 4.8 },
];
if (TIMBRES.length < BROADCAST_VOICE_COUNT) {
  throw new Error('Not enough synth timbres for BROADCAST_VOICE_COUNT');
}

const VOICE_LEVEL = 0.18;
const STATIC_LEVEL = 0.06;
const FADE_S = 0.08;

interface PlayingVoice {
  sources: OscillatorNode[];
  output: GainNode;
}

// Placeholder voices made with Web Audio: a filtered carrier whose loudness is
// modulated at a syllable rate, which reads as distant mumbling on a radio.
// offsetMs has no audible meaning for a synthesized loop; a file-based player
// would seek to it.
export class SynthVoicePlayer implements VoicePlayer {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private staticGain: GainNode | null = null;
  private voice: PlayingVoice | null = null;
  private staticOn = false;

  async powerOn(): Promise<void> {
    if (!this.context) {
      const context = new AudioContext();
      const master = context.createGain();
      master.gain.value = 1;
      master.connect(context.destination);
      this.context = context;
      this.master = master;
      this.staticGain = this.createStatic(context, master);
    }
    await this.context.resume();
    this.applyStatic();
  }

  start({ voiceId, remainingMs }: VoiceStart): void {
    this.stop();
    const { context, master } = this;
    if (!context || !master || remainingMs <= 0) return;

    const timbre = TIMBRES[Math.abs(Math.trunc(voiceId)) % TIMBRES.length];
    const now = context.currentTime;
    const end = now + remainingMs / 1000;

    const carrier = context.createOscillator();
    carrier.type = timbre.wave;
    carrier.frequency.value = timbre.pitchHz;

    // Slow pitch drift so it sounds like intonation, not a held note.
    const drift = context.createOscillator();
    drift.frequency.value = 0.7;
    const driftDepth = context.createGain();
    driftDepth.gain.value = timbre.pitchHz * 0.12;
    drift.connect(driftDepth).connect(carrier.frequency);

    const formant = context.createBiquadFilter();
    formant.type = 'bandpass';
    formant.frequency.value = timbre.formantHz;
    formant.Q.value = 1.5;

    // Syllables: amplitude follows a rectified-ish LFO around a base level.
    const syllables = context.createOscillator();
    syllables.type = 'sine';
    syllables.frequency.value = timbre.syllablesPerSecond;
    const syllableDepth = context.createGain();
    syllableDepth.gain.value = 0.5;
    const amplitude = context.createGain();
    amplitude.gain.value = 0.5;
    syllables.connect(syllableDepth).connect(amplitude.gain);

    const output = context.createGain();
    output.gain.setValueAtTime(0, now);
    output.gain.linearRampToValueAtTime(VOICE_LEVEL, now + FADE_S);
    output.gain.setValueAtTime(VOICE_LEVEL, Math.max(now + FADE_S, end - FADE_S));
    output.gain.linearRampToValueAtTime(0, end);

    carrier.connect(formant).connect(amplitude).connect(output).connect(master);

    const sources = [carrier, drift, syllables];
    for (const source of sources) {
      source.start(now);
      source.stop(end + 0.05);
    }
    this.voice = { sources, output };
  }

  stop(): void {
    const { voice, context } = this;
    this.voice = null;
    if (!voice || !context) return;
    const now = context.currentTime;
    voice.output.gain.cancelScheduledValues(now);
    voice.output.gain.setValueAtTime(voice.output.gain.value, now);
    voice.output.gain.linearRampToValueAtTime(0, now + FADE_S);
    for (const source of voice.sources) {
      try {
        source.stop(now + FADE_S + 0.02);
      } catch {
        // Already stopped (it ended on its own).
      }
    }
  }

  setStatic(on: boolean): void {
    this.staticOn = on;
    this.applyStatic();
  }

  private applyStatic(): void {
    const { context, staticGain } = this;
    if (!context || !staticGain) return;
    const now = context.currentTime;
    staticGain.gain.cancelScheduledValues(now);
    staticGain.gain.setTargetAtTime(this.staticOn ? STATIC_LEVEL : 0, now, 0.05);
  }

  // Looping white noise through a band-pass: the hiss between stations.
  private createStatic(context: AudioContext, destination: AudioNode): GainNode {
    const length = context.sampleRate * 2;
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;

    const noise = context.createBufferSource();
    noise.buffer = buffer;
    noise.loop = true;
    const band = context.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1800;
    band.Q.value = 0.6;
    const gain = context.createGain();
    gain.gain.value = 0;
    noise.connect(band).connect(gain).connect(destination);
    noise.start();
    return gain;
  }
}
