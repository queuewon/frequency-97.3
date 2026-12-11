// Sound of a running anomaly (see anomalySound). null = none.
//   static:   much louder static
//   silence:  voice, static and every effect muted (the voice keeps running underneath)
//   whisper:  low mumbling
//   reversed: the voice wobbles in pitch
//   ghost:    a very quiet breathing noise
export type AnomalySound = 'static' | 'silence' | 'whisper' | 'reversed' | 'ghost';

export interface VoiceStart {
  // Integer in [0, BROADCAST_VOICE_COUNT): every listener hears the same voice.
  voiceId: number;
  // How far into the broadcast playback should start (late tuners join mid-way).
  offsetMs: number;
  // How long to play before stopping on its own.
  remainingMs: number;
}

// Sound output for the radio. Implementations may synthesize (no files yet) or
// play public/voices/voice-<n>.mp3 later; callers do not change.
export interface VoicePlayer {
  // Must be called from a user gesture (browser autoplay policy). No sound before it.
  powerOn(): Promise<void>;
  // Start the on-air voice, replacing any voice already playing.
  start(voice: VoiceStart): void;
  stop(): void;
  // Static heard between stations (dial away from the tuned frequency, tuning, offline).
  setStatic(on: boolean): void;
  // Layer an anomaly effect on top; null restores the normal sound.
  setAnomaly(sound: AnomalySound | null): void;
  // Short crackle for a global rumor; heard even during silence.
  playRumorBurst(): void;
}
