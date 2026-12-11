import {
  AnomalyKind,
  type AdminActiveAnomaly,
  type AdminFrequency,
  type AdminOnAir,
  type AdminSnapshot,
  type AnomalyRecord,
} from '@frequency/contracts';

// Test fixtures typed by the admin contract, so a contract change breaks the tests.

export function adminOnAir(overrides: Partial<AdminOnAir> = {}): AdminOnAir {
  return {
    storyId: 'story-1',
    frequency: 97.3,
    nickname: null,
    content: 'hello',
    submittedAt: '2026-12-11T00:00:00.000Z',
    startedAt: '2026-12-11T00:00:01.000Z',
    durationMs: 8_000,
    voiceId: 0,
    queueLength: 0,
    remainingMs: 5_000,
    ...overrides,
  };
}

export function adminActiveAnomaly(
  overrides: Partial<AdminActiveAnomaly> = {},
): AdminActiveAnomaly {
  return {
    anomalyId: 'anomaly-1',
    frequency: 97.3,
    kind: AnomalyKind.Whisper,
    message: '거기 누구 있어요',
    storyId: null,
    startedAt: '2026-12-11T00:00:02.000Z',
    durationMs: 6_000,
    remainingMs: 4_000,
    ...overrides,
  };
}

export function adminFrequency(overrides: Partial<AdminFrequency> = {}): AdminFrequency {
  return {
    frequency: 97.3,
    listeners: 1,
    queueLength: 0,
    onAir: null,
    anomaly: null,
    ...overrides,
  };
}

export function anomalyRecord(overrides: Partial<AnomalyRecord> = {}): AnomalyRecord {
  return {
    anomalyId: 'anomaly-0',
    frequency: 97.3,
    kind: AnomalyKind.Static,
    message: null,
    storyId: null,
    startedAt: '2026-12-11T00:00:00.000Z',
    durationMs: 3_000,
    ruleId: 'static-burst',
    listenerCount: 2,
    rumorSent: false,
    ...overrides,
  };
}

// A snapshot of an idle server: nothing tuned, nothing queued.
export function emptySnapshot(overrides: Partial<AdminSnapshot> = {}): AdminSnapshot {
  return {
    generatedAt: '2026-12-11T00:00:05.000Z',
    totals: { listeners: 0, activeFrequencies: 0, queued: 0, onAir: 0 },
    frequencies: [],
    events: {
      active: [],
      cooldowns: [],
      rumorCooldownMs: null,
      alone: [],
      ghostAloneThresholdMs: 60_000,
      tickMs: 1_000,
      timeScale: 1,
    },
    history: { ok: true, items: [] },
    ...overrides,
  };
}
