// Pure functions of the admin module: no IO, no clock (now is passed in).
import type {
  AdminEventInspection,
  AdminHistory,
  AdminSnapshot,
  BroadcastOnAirPayload,
  RadioListenersPayload,
} from '@frequency/contracts';

export interface SnapshotInput {
  now: Date;
  // RadioService.listListeners
  listeners: RadioListenersPayload[];
  // StoryService.listQueueLengths
  queues: { frequency: number; queueLength: number }[];
  // BroadcastService.listCurrent
  onAir: BroadcastOnAirPayload[];
  // EventService.inspect
  events: AdminEventInspection;
  history: AdminHistory;
}

// Merge the per-module lists into one AdminSnapshot:
// - frequencies: one row per frequency that has listeners, a queue, an on-air
//   story or an active anomaly (rows matched by formatFrequency, so float noise
//   cannot split one frequency into two rows), sorted by frequency ascending.
//   Missing parts are 0 / null.
// - onAir.remainingMs = startedAt + durationMs - now, never below 0.
// - anomaly: the matching item of events.active (already has remainingMs).
// - totals are computed from the merged rows, so they always agree with
//   frequencies within one snapshot.
// - generatedAt = now.toISOString(); events and history are passed through.
export function buildSnapshot(input: SnapshotInput): AdminSnapshot {
  void input;
  throw new Error('not implemented');
}

// Query historyLimit -> number of history items: missing, not a whole number,
// or 0 and below -> ADMIN_HISTORY_LIMIT_DEFAULT; above ADMIN_HISTORY_LIMIT_MAX
// -> the max.
export function clampHistoryLimit(raw: unknown): number {
  void raw;
  throw new Error('not implemented');
}

// Token check for the admin guard:
// - 'disabled': expected is missing or '' (the admin API is off -> 404)
// - 'invalid': given is missing, a different length, or different (-> 401)
// - 'ok': equal, compared with crypto.timingSafeEqual (lengths checked first,
//   since timingSafeEqual throws on different lengths).
export function isTokenValid(
  expected: string | undefined,
  given: string | undefined,
): 'disabled' | 'invalid' | 'ok' {
  void expected;
  void given;
  throw new Error('not implemented');
}
