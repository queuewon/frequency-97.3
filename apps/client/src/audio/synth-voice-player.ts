import { BROADCAST_VOICE_COUNT } from '@frequency/contracts';
import type { AnomalySound, VoicePlayer, VoiceStart } from './voice-player';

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
const LOUD_STATIC_LEVEL = 0.3;
const WHISPER_LEVEL = 0.12;
const GHOST_LEVEL = 0.025;
// Pitch wobble depth in Hz for REVERSED.
const WOBBLE_HZ = 45;
const RUMOR_BURST_S = 0.45;
const RUMOR_LEVEL = 0.2;
const FADE_S = 0.08;
// Time constant for effect gains (setTargetAtTime).
const EFFECT_TC = 0.05;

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
  private staticGain: GainNode | null = null;
  // Voices go through this bus so SILENCE can mute them without stopping them.
  private voiceBus: GainNode | null = null;
  // Always-running LFO whose depth bends every voice's pitch (REVERSED).
  private wobbleDepth: GainNode | null = null;
  private whisperGain: GainNode | null = null;
  private ghostGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private voice: PlayingVoice | null = null;
  private staticOn = false;
  private anomaly: AnomalySound | null = null;

  async powerOn(): Promise<void> {
    if (!this.context) {
      const context = new AudioContext();
      const master = context.createGain();
      master.gain.value = 1;
      master.connect(context.destination);
      const voiceBus = context.createGain();
      voiceBus.connect(master);
      this.context = context;
      this.voiceBus = voiceBus;
      this.noiseBuffer = createNoiseBuffer(context);
      this.staticGain = this.createStatic(context, master, this.noiseBuffer);
      this.wobbleDepth = createWobble(context);
      this.whisperGain = createWhisper(context, master);
      this.ghostGain = createBreath(context, master, this.noiseBuffer);
    }
    await this.context.resume();
    this.applyMix();
  }

  start({ voiceId, remainingMs }: VoiceStart): void {
    this.stop();
    const { context, voiceBus, wobbleDepth } = this;
    if (!context || !voiceBus || remainingMs <= 0) return;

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
    wobbleDepth?.connect(carrier.frequency);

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

    carrier.connect(formant).connect(amplitude).connect(output).connect(voiceBus);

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
    if (this.staticOn === on) return;
    this.staticOn = on;
    this.applyMix();
  }

  setAnomaly(sound: AnomalySound | null): void {
    if (this.anomaly === sound) return;
    this.anomaly = sound;
    this.applyMix();
  }

  // Short gated noise burst straight to the destination (not muted by SILENCE).
  playRumorBurst(): void {
    const { context, noiseBuffer } = this;
    if (!context || !noiseBuffer) return;
    const now = context.currentTime;
    const noise = context.createBufferSource();
    noise.buffer = noiseBuffer;
    const band = context.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 2600;
    band.Q.value = 0.9;
    const gain = context.createGain();
    gain.gain.setValueAtTime(0, now);
    // Choppy on/off gate: reads as a crackle rather than a hiss.
    const steps = 9;
    for (let i = 0; i < steps; i += 1) {
      const t = now + (RUMOR_BURST_S * i) / steps;
      gain.gain.setValueAtTime(i % 2 === 0 ? RUMOR_LEVEL * (1 - i / steps) : 0, t);
    }
    gain.gain.setValueAtTime(0, now + RUMOR_BURST_S);
    noise.connect(band).connect(gain).connect(context.destination);
    noise.start(now, Math.random());
    noise.stop(now + RUMOR_BURST_S + 0.05);
  }

  private applyMix(): void {
    const { context } = this;
    if (!context) return;
    const sound = this.anomaly;
    const silent = sound === 'silence';
    let staticLevel = this.staticOn ? STATIC_LEVEL : 0;
    if (sound === 'static') staticLevel = LOUD_STATIC_LEVEL;
    if (silent) staticLevel = 0;
    setLevel(context, this.staticGain, staticLevel);
    setLevel(context, this.voiceBus, silent ? 0 : 1);
    setLevel(context, this.wobbleDepth, sound === 'reversed' ? WOBBLE_HZ : 0);
    setLevel(context, this.whisperGain, sound === 'whisper' ? WHISPER_LEVEL : 0);
    setLevel(context, this.ghostGain, sound === 'ghost' ? GHOST_LEVEL : 0);
  }

  // Looping white noise through a band-pass: the hiss between stations.
  private createStatic(
    context: AudioContext,
    destination: AudioNode,
    buffer: AudioBuffer,
  ): GainNode {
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

function setLevel(context: AudioContext, node: GainNode | null, level: number): void {
  if (!node) return;
  const now = context.currentTime;
  node.gain.cancelScheduledValues(now);
  node.gain.setTargetAtTime(level, now, EFFECT_TC);
}

function createNoiseBuffer(context: AudioContext): AudioBuffer {
  const length = context.sampleRate * 2;
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
  return buffer;
}

// A ~6 Hz LFO feeding a gain (depth 0 = no effect); voices connect the gain to
// their carrier frequency.
function createWobble(context: AudioContext): GainNode {
  const lfo = context.createOscillator();
  lfo.frequency.value = 6;
  const depth = context.createGain();
  depth.gain.value = 0;
  lfo.connect(depth);
  lfo.start();
  return depth;
}

// Low, muffled mumbling: a 70 Hz sawtooth through a low-pass, with an irregular
// syllable envelope made of two slow LFOs.
function createWhisper(context: AudioContext, destination: AudioNode): GainNode {
  const carrier = context.createOscillator();
  carrier.type = 'sawtooth';
  carrier.frequency.value = 70;
  const lowpass = context.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 420;
  const amplitude = context.createGain();
  amplitude.gain.value = 0.5;
  for (const rate of [2.3, 3.7]) {
    const lfo = context.createOscillator();
    lfo.frequency.value = rate;
    const depth = context.createGain();
    depth.gain.value = 0.25;
    lfo.connect(depth).connect(amplitude.gain);
    lfo.start();
  }
  const gain = context.createGain();
  gain.gain.value = 0;
  carrier.connect(lowpass).connect(amplitude).connect(gain).connect(destination);
  carrier.start();
  return gain;
}

// Very quiet low-passed noise that swells and fades slowly, like breathing.
function createBreath(
  context: AudioContext,
  destination: AudioNode,
  buffer: AudioBuffer,
): GainNode {
  const noise = context.createBufferSource();
  noise.buffer = buffer;
  noise.loop = true;
  const lowpass = context.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 600;
  const amplitude = context.createGain();
  amplitude.gain.value = 0.5;
  const lfo = context.createOscillator();
  lfo.frequency.value = 0.25;
  const depth = context.createGain();
  depth.gain.value = 0.5;
  lfo.connect(depth).connect(amplitude.gain);
  const gain = context.createGain();
  gain.gain.value = 0;
  noise.connect(lowpass).connect(amplitude).connect(gain).connect(destination);
  noise.start();
  lfo.start();
  return gain;
}
