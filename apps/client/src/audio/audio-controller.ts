import { AnomalyKind, formatFrequency } from '@frequency/contracts';
import {
  activeAnomaly,
  anomalyProgress,
  broadcastProgress,
  type ClientState,
  reversedOnAir,
  rumorVisible,
  type Store,
  type Timers,
} from '../store';
import type { AnomalySound, VoicePlayer } from './voice-player';

// Static when the dial is between stations: offline, tuning, not tuned, or the
// dial turned away from the confirmed frequency (debounce not fired yet).
export function hearsStatic(state: ClientState): boolean {
  if (!state.connected || state.pendingTune !== null || state.tunedFrequency === null) return true;
  return formatFrequency(state.dial) !== formatFrequency(state.tunedFrequency);
}

// Sound effect for the anomaly running at nowMs, or null. REVERSED only wobbles
// the voice when it targets the story actually on air (otherwise there is no
// voice to bend).
export function anomalySound(state: ClientState, nowMs: number): AnomalySound | null {
  const anomaly = activeAnomaly(state, nowMs);
  if (!anomaly) return null;
  switch (anomaly.kind) {
    case AnomalyKind.Static:
      return 'static';
    case AnomalyKind.Silence:
      return 'silence';
    case AnomalyKind.Whisper:
      return 'whisper';
    case AnomalyKind.Reversed:
      return reversedOnAir(state, nowMs) === null ? null : 'reversed';
    case AnomalyKind.GhostListener:
      return 'ghost';
  }
}

export interface AudioController {
  // Call from the power button's click handler.
  powerOn(): Promise<void>;
  dispose(): void;
}

// Resolved at call time so test fake timers installed later still apply.
const globalTimers: Timers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// Drives a VoicePlayer from store state. Silent until powerOn().
export function connectAudio(
  store: Store,
  player: VoicePlayer,
  now: () => number = Date.now,
  timers: Timers = globalTimers,
): AudioController {
  let powered = false;
  let playingStoryId: string | null = null;
  let burstRumorId: string | null = null;
  // Re-syncs when the running anomaly ends: no state change marks that moment.
  let endHandle: unknown = null;

  function cancelEnd(): void {
    if (endHandle === null) return;
    timers.clearTimeout(endHandle);
    endHandle = null;
  }

  function sync(state: ClientState): void {
    if (!powered) return;
    const nowMs = now();
    const onAir = state.onAir;
    const storyId = onAir?.storyId ?? null;
    if (storyId !== playingStoryId) {
      playingStoryId = storyId;
      if (onAir) {
        const { elapsedMs, remainingMs } = broadcastProgress(onAir, nowMs);
        player.start({ voiceId: onAir.voiceId, offsetMs: elapsedMs, remainingMs });
      } else {
        player.stop();
      }
    }
    player.setStatic(hearsStatic(state));
    player.setAnomaly(anomalySound(state, nowMs));

    cancelEnd();
    const anomaly = activeAnomaly(state, nowMs);
    if (anomaly) {
      endHandle = timers.setTimeout(() => {
        endHandle = null;
        sync(store.getState());
      }, anomalyProgress(anomaly, nowMs).remainingMs);
    }

    const { rumor } = state;
    if (rumor && rumor.rumorId !== burstRumorId && rumorVisible(rumor, nowMs)) {
      burstRumorId = rumor.rumorId;
      player.playRumorBurst();
    }
  }

  const unsubscribe = store.subscribe((state) => sync(state));

  return {
    async powerOn() {
      if (powered) return;
      await player.powerOn();
      powered = true;
      sync(store.getState());
    },
    dispose() {
      unsubscribe();
      cancelEnd();
      player.stop();
    },
  };
}
