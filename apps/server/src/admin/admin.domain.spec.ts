import {
  ADMIN_HISTORY_LIMIT_DEFAULT,
  ADMIN_HISTORY_LIMIT_MAX,
  type AdminActiveAnomaly,
  type AdminEventInspection,
  type AdminHistory,
  AnomalyKind,
  type BroadcastOnAirPayload,
} from '@frequency/contracts';
import { buildSnapshot, clampHistoryLimit, isTokenValid, type SnapshotInput } from './admin.domain';

const NOW = new Date('2026-12-11T03:00:00.000Z');
const NOW_MS = NOW.getTime();

const emptyEvents = (): AdminEventInspection => ({
  active: [],
  cooldowns: [],
  rumorCooldownMs: null,
  alone: [],
  ghostAloneThresholdMs: 60_000,
  tickMs: 30_000,
  timeScale: 1,
});

const onAir = (frequency: number, startedAtMs: number, durationMs: number) =>
  ({
    storyId: `s-${frequency}`,
    frequency,
    nickname: null,
    content: 'hello',
    submittedAt: '2026-12-11T02:00:00.000Z',
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs,
    voiceId: 1,
    queueLength: 0,
  }) satisfies BroadcastOnAirPayload;

const anomaly = (frequency: number, remainingMs = 3_000): AdminActiveAnomaly => ({
  anomalyId: `a-${frequency}`,
  frequency,
  kind: AnomalyKind.Static,
  message: null,
  storyId: null,
  startedAt: new Date(NOW_MS - 3_000).toISOString(),
  durationMs: 6_000,
  remainingMs,
});

const input = (overrides: Partial<SnapshotInput> = {}): SnapshotInput => ({
  now: NOW,
  listeners: [],
  queues: [],
  onAir: [],
  events: emptyEvents(),
  history: { ok: true, items: [] },
  ...overrides,
});

describe('buildSnapshot', () => {
  it('builds an empty snapshot for an empty server', () => {
    const history: AdminHistory = { ok: false, error: 'TIMEOUT' };
    const events = emptyEvents();
    expect(buildSnapshot(input({ events, history }))).toEqual({
      generatedAt: '2026-12-11T03:00:00.000Z',
      totals: { listeners: 0, activeFrequencies: 0, queued: 0, onAir: 0 },
      frequencies: [],
      events,
      history,
    });
  });

  it('merges per-module lists into one row per frequency', () => {
    const playing = onAir(97.3, NOW_MS - 1_000, 10_000);
    const snapshot = buildSnapshot(
      input({
        listeners: [{ frequency: 97.3, count: 2 }],
        queues: [{ frequency: 97.3, queueLength: 4 }],
        onAir: [playing],
        events: { ...emptyEvents(), active: [anomaly(97.3)] },
      }),
    );
    expect(snapshot.frequencies).toEqual([
      {
        frequency: 97.3,
        listeners: 2,
        queueLength: 4,
        onAir: { ...playing, remainingMs: 9_000 },
        anomaly: anomaly(97.3),
      },
    ]);
  });

  it('lists frequencies that have only listeners, only a queue, only a story or only an anomaly', () => {
    const playing = onAir(101.1, NOW_MS, 5_000);
    const snapshot = buildSnapshot(
      input({
        listeners: [{ frequency: 88.1, count: 1 }],
        queues: [{ frequency: 104.4, queueLength: 3 }],
        onAir: [playing],
        events: { ...emptyEvents(), active: [anomaly(90.1)] },
      }),
    );
    expect(snapshot.frequencies).toEqual([
      { frequency: 88.1, listeners: 1, queueLength: 0, onAir: null, anomaly: null },
      { frequency: 90.1, listeners: 0, queueLength: 0, onAir: null, anomaly: anomaly(90.1) },
      {
        frequency: 101.1,
        listeners: 0,
        queueLength: 0,
        onAir: { ...playing, remainingMs: 5_000 },
        anomaly: null,
      },
      { frequency: 104.4, listeners: 0, queueLength: 3, onAir: null, anomaly: null },
    ]);
    expect(snapshot.totals).toEqual({ listeners: 1, activeFrequencies: 1, queued: 3, onAir: 1 });
  });

  it('matches frequencies by formatFrequency, so float noise does not split a row', () => {
    const snapshot = buildSnapshot(
      input({
        listeners: [{ frequency: 97.30000000000001, count: 1 }],
        queues: [{ frequency: 0.1 * 3 + 97, queueLength: 2 }],
        events: { ...emptyEvents(), active: [anomaly(97.3)] },
      }),
    );
    expect(snapshot.frequencies).toHaveLength(1);
    expect(snapshot.frequencies[0]).toEqual(
      expect.objectContaining({ frequency: 97.3, listeners: 1, queueLength: 2 }),
    );
  });

  it('does not create rows for zero listeners or empty queues', () => {
    const snapshot = buildSnapshot(
      input({
        listeners: [{ frequency: 97.3, count: 0 }],
        queues: [{ frequency: 88.1, queueLength: 0 }],
      }),
    );
    expect(snapshot.frequencies).toEqual([]);
  });

  it('sums totals over the merged rows', () => {
    const snapshot = buildSnapshot(
      input({
        listeners: [
          { frequency: 97.3, count: 2 },
          { frequency: 88.1, count: 3 },
        ],
        queues: [
          { frequency: 97.3, queueLength: 1 },
          { frequency: 100, queueLength: 5 },
        ],
        onAir: [onAir(97.3, NOW_MS, 1_000), onAir(100, NOW_MS, 1_000)],
      }),
    );
    expect(snapshot.totals).toEqual({ listeners: 5, activeFrequencies: 2, queued: 6, onAir: 2 });
    expect(snapshot.frequencies.map((row) => row.frequency)).toEqual([88.1, 97.3, 100]);
  });

  it('computes onAir remainingMs as startedAt + durationMs - now, never below 0', () => {
    const late = onAir(97.3, NOW_MS - 20_000, 8_000);
    const future = onAir(88.1, NOW_MS + 1_000, 8_000);
    const snapshot = buildSnapshot(input({ onAir: [late, future] }));
    expect(snapshot.frequencies.map((row) => row.onAir?.remainingMs)).toEqual([9_000, 0]);
  });

  it('passes events and history through unchanged', () => {
    const events: AdminEventInspection = {
      ...emptyEvents(),
      cooldowns: [{ frequency: 97.3, ruleId: 'crowd', remainingMs: 1 }],
      rumorCooldownMs: 5,
      alone: [{ frequency: 97.3, aloneForMs: 7 }],
    };
    const history: AdminHistory = { ok: false, error: 'MONGO_UNAVAILABLE' };
    const snapshot = buildSnapshot(input({ events, history }));
    expect(snapshot.events).toBe(events);
    expect(snapshot.history).toBe(history);
  });
});

describe('clampHistoryLimit', () => {
  it.each([
    [undefined, ADMIN_HISTORY_LIMIT_DEFAULT],
    ['', ADMIN_HISTORY_LIMIT_DEFAULT],
    ['  ', ADMIN_HISTORY_LIMIT_DEFAULT],
    ['abc', ADMIN_HISTORY_LIMIT_DEFAULT],
    ['10.5', ADMIN_HISTORY_LIMIT_DEFAULT],
    ['0', ADMIN_HISTORY_LIMIT_DEFAULT],
    ['-3', ADMIN_HISTORY_LIMIT_DEFAULT],
    ['Infinity', ADMIN_HISTORY_LIMIT_DEFAULT],
    [['5', '6'], ADMIN_HISTORY_LIMIT_DEFAULT],
    [null, ADMIN_HISTORY_LIMIT_DEFAULT],
    [Number.NaN, ADMIN_HISTORY_LIMIT_DEFAULT],
    ['1', 1],
    ['50', 50],
    [' 7 ', 7],
    [30, 30],
    [String(ADMIN_HISTORY_LIMIT_MAX), ADMIN_HISTORY_LIMIT_MAX],
    [String(ADMIN_HISTORY_LIMIT_MAX + 1), ADMIN_HISTORY_LIMIT_MAX],
    ['100000', ADMIN_HISTORY_LIMIT_MAX],
  ])('%p -> %p', (raw, expected) => {
    expect(clampHistoryLimit(raw)).toBe(expected);
  });
});

describe('isTokenValid', () => {
  it('is disabled when no token is configured', () => {
    expect(isTokenValid(undefined, 'anything')).toBe('disabled');
    expect(isTokenValid('', 'anything')).toBe('disabled');
    expect(isTokenValid('', '')).toBe('disabled');
    expect(isTokenValid(undefined, undefined)).toBe('disabled');
  });

  it('is invalid without a given token', () => {
    expect(isTokenValid('secret', undefined)).toBe('invalid');
    expect(isTokenValid('secret', '')).toBe('invalid');
  });

  it('is invalid for a token of a different length, without throwing', () => {
    expect(isTokenValid('secret', 'secret!')).toBe('invalid');
    expect(isTokenValid('secret', 'secre')).toBe('invalid');
    // Same UTF-16 length, different byte length.
    expect(isTokenValid('secret', 'sécret')).toBe('invalid');
  });

  it('is invalid for a different token of the same length', () => {
    expect(isTokenValid('secret', 'secreT')).toBe('invalid');
  });

  it('is ok for the same token', () => {
    expect(isTokenValid('secret', 'secret')).toBe('ok');
    expect(isTokenValid('비밀-토큰', '비밀-토큰')).toBe('ok');
  });
});
