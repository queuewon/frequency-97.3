// Pure functions of the admin module: no IO, no clock (now is passed in).
import { timingSafeEqual } from 'node:crypto';
import {
  ADMIN_HISTORY_LIMIT_DEFAULT,
  ADMIN_HISTORY_LIMIT_MAX,
  type AdminEventInspection,
  type AdminFrequency,
  type AdminHistory,
  type AdminOnAir,
  type AdminSnapshot,
  type BroadcastOnAirPayload,
  formatFrequency,
  type RadioListenersPayload,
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
  const nowMs = input.now.getTime();
  const rows = new Map<string, AdminFrequency>();
  const rowFor = (frequency: number): AdminFrequency => {
    const key = formatFrequency(frequency);
    let row = rows.get(key);
    if (!row) {
      row = { frequency: Number(key), listeners: 0, queueLength: 0, onAir: null, anomaly: null };
      rows.set(key, row);
    }
    return row;
  };

  // Zero entries do not create a row: only frequencies with something on
  // them are listed (contract).
  for (const { frequency, count } of input.listeners) {
    if (count > 0) rowFor(frequency).listeners += count;
  }
  for (const { frequency, queueLength } of input.queues) {
    if (queueLength > 0) rowFor(frequency).queueLength += queueLength;
  }
  for (const payload of input.onAir) {
    rowFor(payload.frequency).onAir = toAdminOnAir(payload, nowMs);
  }
  for (const anomaly of input.events.active) {
    rowFor(anomaly.frequency).anomaly = anomaly;
  }

  const frequencies = [...rows.values()].sort((a, b) => a.frequency - b.frequency);
  return {
    generatedAt: input.now.toISOString(),
    totals: {
      listeners: frequencies.reduce((sum, row) => sum + row.listeners, 0),
      activeFrequencies: frequencies.filter((row) => row.listeners > 0).length,
      queued: frequencies.reduce((sum, row) => sum + row.queueLength, 0),
      onAir: frequencies.filter((row) => row.onAir !== null).length,
    },
    frequencies,
    events: input.events,
    history: input.history,
  };
}

function toAdminOnAir(payload: BroadcastOnAirPayload, nowMs: number): AdminOnAir {
  const endsAt = Date.parse(payload.startedAt) + payload.durationMs;
  const remainingMs = Number.isFinite(endsAt) ? Math.max(0, endsAt - nowMs) : 0;
  return { ...payload, remainingMs };
}

// Query historyLimit -> number of history items: missing, not a whole number,
// or 0 and below -> ADMIN_HISTORY_LIMIT_DEFAULT; above ADMIN_HISTORY_LIMIT_MAX
// -> the max. A repeated query parameter (an array) counts as invalid.
export function clampHistoryLimit(raw: unknown): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isInteger(value) || value <= 0) return ADMIN_HISTORY_LIMIT_DEFAULT;
  return Math.min(value, ADMIN_HISTORY_LIMIT_MAX);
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
  if (expected === undefined || expected === '') return 'disabled';
  if (given === undefined) return 'invalid';
  // Byte lengths: timingSafeEqual compares buffers, not UTF-16 strings.
  const expectedBytes = Buffer.from(expected, 'utf8');
  const givenBytes = Buffer.from(given, 'utf8');
  if (expectedBytes.length !== givenBytes.length) return 'invalid';
  return timingSafeEqual(expectedBytes, givenBytes) ? 'ok' : 'invalid';
}
