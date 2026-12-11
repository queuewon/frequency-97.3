import { type AnomalyPayload, AnomalyKind, type RumorPayload } from '@frequency/contracts';
import { timeWindow } from './broadcast-time';
import type { ClientState } from './state';

// Pure, clock-taking selectors for anomalies and rumors. The server decides
// whether and when an anomaly happens; the client only works out, from the
// payload and "now", whether it is still running (there is no "ended" event).
// Clock skew between server and client shifts these the same way as
// broadcastProgress.

export interface AnomalyProgress {
  // false from startedAt + durationMs on.
  active: boolean;
  elapsedMs: number;
  remainingMs: number;
  // 0..1 share of the duration already elapsed.
  ratio: number;
  // How many characters of message are "typed out" so far (0 without a message).
  typedLength: number;
}

export function anomalyProgress(
  anomaly: Pick<AnomalyPayload, 'startedAt' | 'durationMs' | 'message'>,
  nowMs: number,
): AnomalyProgress {
  const window = timeWindow(anomaly.startedAt, anomaly.durationMs, nowMs);
  return {
    active: window.rawElapsedMs < Math.max(0, anomaly.durationMs),
    elapsedMs: window.elapsedMs,
    remainingMs: window.remainingMs,
    ratio: window.ratio,
    typedLength: Math.floor((anomaly.message ?? '').length * window.ratio),
  };
}

// The anomaly in state if it is still running at nowMs, otherwise null.
export function activeAnomaly(state: ClientState, nowMs: number): AnomalyPayload | null {
  const { anomaly } = state;
  return anomaly && anomalyProgress(anomaly, nowMs).active ? anomaly : null;
}

export function rumorVisible(rumor: RumorPayload | null, nowMs: number): boolean {
  if (!rumor) return false;
  return timeWindow(rumor.startedAt, rumor.durationMs, nowMs).rawElapsedMs < rumor.durationMs;
}

// Listener count to show: one more than the real count while a GHOST_LISTENER
// anomaly runs. The real count in state is never changed.
export function displayedListenerCount(state: ClientState, nowMs: number): number | null {
  if (state.listeners === null) return null;
  return activeAnomaly(state, nowMs)?.kind === AnomalyKind.GhostListener
    ? state.listeners + 1
    : state.listeners;
}

// The on-air content read backwards with the anomaly's line mixed into the
// middle, while a REVERSED anomaly for the story currently on air runs.
// null when nothing should be reversed (other kind, ended, or another story).
export function reversedOnAir(state: ClientState, nowMs: number): string | null {
  const anomaly = activeAnomaly(state, nowMs);
  const { onAir } = state;
  if (anomaly?.kind !== AnomalyKind.Reversed || !onAir || anomaly.storyId !== onAir.storyId) {
    return null;
  }
  const reversed = Array.from(onAir.content).reverse();
  if (!anomaly.message) return reversed.join('');
  const middle = Math.floor(reversed.length / 2);
  return [...reversed.slice(0, middle), ` …${anomaly.message}… `, ...reversed.slice(middle)].join(
    '',
  );
}
