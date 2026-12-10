import { formatFrequency } from '@frequency/contracts';
import type { ClientState, Store } from '../store';
import { broadcastProgress } from '../store/broadcast-time';
import type { VoicePlayer } from './voice-player';

// Static when the dial is between stations: offline, tuning, not tuned, or the
// dial turned away from the confirmed frequency (debounce not fired yet).
export function hearsStatic(state: ClientState): boolean {
  if (!state.connected || state.pendingTune !== null || state.tunedFrequency === null) return true;
  return formatFrequency(state.dial) !== formatFrequency(state.tunedFrequency);
}

export interface AudioController {
  // Call from the power button's click handler.
  powerOn(): Promise<void>;
  dispose(): void;
}

// Drives a VoicePlayer from store state. Silent until powerOn().
export function connectAudio(
  store: Store,
  player: VoicePlayer,
  now: () => number = Date.now,
): AudioController {
  let powered = false;
  let playingStoryId: string | null = null;

  function sync(state: ClientState): void {
    if (!powered) return;
    const onAir = state.onAir;
    const storyId = onAir?.storyId ?? null;
    if (storyId !== playingStoryId) {
      playingStoryId = storyId;
      if (onAir) {
        const { elapsedMs, remainingMs } = broadcastProgress(onAir, now());
        player.start({ voiceId: onAir.voiceId, offsetMs: elapsedMs, remainingMs });
      } else {
        player.stop();
      }
    }
    player.setStatic(hearsStatic(state));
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
      player.stop();
    },
  };
}
