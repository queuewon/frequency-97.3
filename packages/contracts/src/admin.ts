import type { BroadcastOnAirPayload } from './broadcast.js';
import type { AnomalyPayload, AnomalyRecord } from './event.js';

// Admin screen (admin module). This is a REST response contract, not a WebSocket event:
//   GET /api/admin/snapshot?historyLimit=N   with request header x-admin-token: <ADMIN_TOKEN>
// Admin-only data: everything here (ruleId, rule cooldowns, how long a listener has been alone,
// the rumor cooldown) exposes the server's anomaly conditions and must never be sent to regular
// listeners over Socket.IO or any other channel.
//
// Response status codes:
//   200 = snapshot built. Mongo failures do not change the status: only `history` reports them.
//   401 = x-admin-token missing or wrong.
//   404 = ADMIN_TOKEN is not set on the server, so the admin API is turned off.
//   503 = Redis is unavailable, so no snapshot can be built.
//
// Remaining times (remainingMs) are computed on the server clock so browser/server clock skew does
// not matter: the client counts down from (time the response was received + remainingMs).

export const ADMIN_API_PREFIX = '/api/admin';
export const ADMIN_SNAPSHOT_PATH = '/api/admin/snapshot';
export const ADMIN_TOKEN_HEADER = 'x-admin-token';
// Query `historyLimit`: number of history items to return. Out-of-range or invalid values are
// clamped by the server to [1, ADMIN_HISTORY_LIMIT_MAX]; missing means the default.
export const ADMIN_HISTORY_LIMIT_DEFAULT = 20;
export const ADMIN_HISTORY_LIMIT_MAX = 100;

// The story currently on air on a frequency, as seen by the admin.
export interface AdminOnAir extends BroadcastOnAirPayload {
  // Milliseconds of air time left, computed on the server clock (0 or more).
  remainingMs: number;
}

// An anomaly still running on a frequency.
// ruleId is not here because the Redis active key does not store it: look it up in history
// (AnomalyRecord) by anomalyId.
export interface AdminActiveAnomaly extends AnomalyPayload {
  // Milliseconds until the anomaly ends, computed on the server clock (0 or more).
  remainingMs: number;
}

// One frequency's state. Only frequencies with at least one listener, queued story, on-air story
// or running anomaly are included.
export interface AdminFrequency {
  // MHz, normalized to one decimal place.
  frequency: number;
  // Sockets tuned to this frequency.
  listeners: number;
  // Stories waiting in the queue; the on-air story is not counted.
  queueLength: number;
  onAir: AdminOnAir | null;
  anomaly: AdminActiveAnomaly | null;
}

export interface AdminCooldown {
  // MHz, normalized to one decimal place.
  frequency: number;
  ruleId: string;
  // Milliseconds until this rule may fire again on this frequency (more than 0).
  remainingMs: number;
}

export interface AdminAloneTimer {
  // MHz, normalized to one decimal place.
  frequency: number;
  // Milliseconds since the listener count on this frequency became exactly 1.
  aloneForMs: number;
}

// Event module internals for inspection.
// `alone` and the set of frequencies the rules evaluate live in server memory, so they can be
// empty right after a server restart even if listeners are tuned in.
export interface AdminEventInspection {
  // Every running anomaly (same items as AdminFrequency.anomaly).
  active: AdminActiveAnomaly[];
  // Per-frequency rule cooldowns still in effect, sorted by remainingMs ascending.
  cooldowns: AdminCooldown[];
  // Milliseconds left on the global event:rumor cooldown; null means a rumor can be sent now.
  rumorCooldownMs: number | null;
  alone: AdminAloneTimer[];
  // How long a listener must be alone for the ghost-listener rule, with EVENT_TIME_SCALE applied.
  ghostAloneThresholdMs: number;
  // Interval of the server's rule evaluation tick, in milliseconds.
  tickMs: number;
  // EVENT_TIME_SCALE currently in effect on the server.
  timeScale: number;
}

// Partial failure: if Mongo fails, the snapshot is still 200 and only history reports the error.
export type AdminHistory =
  { ok: true; items: AnomalyRecord[] } | { ok: false; error: 'MONGO_UNAVAILABLE' | 'TIMEOUT' };

// Response body of GET ADMIN_SNAPSHOT_PATH (200).
export interface AdminSnapshot {
  // ISO 8601: server time when the snapshot was built.
  generatedAt: string;
  totals: {
    // Sum of listeners over all frequencies. Sockets that have not tuned yet (radio still
    // powered off) are not counted.
    listeners: number;
    // Frequencies with one or more listeners.
    activeFrequencies: number;
    // Sum of all queue lengths.
    queued: number;
    // Frequencies with a story on air.
    onAir: number;
  };
  // Sorted by frequency ascending.
  frequencies: AdminFrequency[];
  events: AdminEventInspection;
  history: AdminHistory;
}
