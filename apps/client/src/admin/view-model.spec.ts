import { AnomalyKind, type AnomalyKind as AnomalyKindType } from '@frequency/contracts';
import { describe, expect, it } from 'vitest';
import {
  adminActiveAnomaly,
  adminFrequency,
  adminOnAir,
  anomalyRecord,
  emptySnapshot,
} from './testing/fixtures';
import {
  buildAdminView,
  CAN_FIRE_TEXT,
  excerpt,
  failureBanner,
  formatElapsed,
  formatKst,
  freshness,
  kindName,
  READY_TEXT,
  remainingAt,
} from './view-model';

const received = 1_000_000;

describe('remainingAt', () => {
  it('counts down from the time the response arrived and never goes below 0', () => {
    expect(remainingAt(5_000, received, received)).toBe(5_000);
    expect(remainingAt(5_000, received, received + 1_200)).toBe(3_800);
    expect(remainingAt(5_000, received, received + 9_000)).toBe(0);
  });
});

describe('formatKst', () => {
  it('formats in Asia/Seoul regardless of the machine time zone', () => {
    expect(formatKst('2026-12-11T00:00:05.000Z')).toBe('12-11 09:00:05');
    expect(formatKst('2026-12-11T15:30:00.000Z')).toBe('12-12 00:30:00');
  });

  it('returns the raw value when it is not a date', () => {
    expect(formatKst('nope')).toBe('nope');
  });
});

describe('small formatters', () => {
  it('formatElapsed floors to m:ss', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(59_999)).toBe('0:59');
    expect(formatElapsed(61_000)).toBe('1:01');
  });

  it('kindName uses the Korean names and falls back to the raw kind', () => {
    expect(kindName(AnomalyKind.Whisper)).toBe('속삭임');
    expect(kindName('NEW_KIND' as AnomalyKindType)).toBe('NEW_KIND');
  });

  it('excerpt keeps the first 30 characters and adds … only when cut', () => {
    expect(excerpt('짧은 사연')).toBe('짧은 사연');
    const long = '가'.repeat(31);
    expect(excerpt(long)).toBe(`${'가'.repeat(30)}…`);
    expect(excerpt('가'.repeat(30))).toBe('가'.repeat(30));
  });

  it('freshness counts seconds since the response and marks stale from 2 failures', () => {
    expect(freshness(received, received + 2_900, 0)).toEqual({
      text: '마지막 갱신 2초 전',
      stale: false,
    });
    expect(freshness(received, received + 4_000, 1).stale).toBe(false);
    expect(freshness(received, received + 4_000, 2)).toEqual({
      text: '마지막 갱신 4초 전 (연속 실패 2회)',
      stale: true,
    });
    expect(freshness(received, received - 500, 0).text).toBe('마지막 갱신 0초 전');
  });
});

describe('buildAdminView', () => {
  it('shows an idle server as empty tables', () => {
    const view = buildAdminView(emptySnapshot(), received, received);
    expect(view).toEqual({
      generatedAt: '12-11 09:00:05',
      summary: { listeners: '0', activeFrequencies: '0', queued: '0', onAir: '0' },
      freshness: { text: '마지막 갱신 0초 전', stale: false },
      frequencies: [],
      active: [],
      cooldowns: [],
      rumorCooldown: { text: READY_TEXT, ready: true },
      alone: [],
      ghostAloneThreshold: '1:00',
      tick: '1000ms',
      timeScale: '×1',
      history: { ok: true, rows: [] },
    });
  });

  it('builds frequency rows with on-air excerpt, countdowns and the running anomaly', () => {
    const snapshot = emptySnapshot({
      totals: { listeners: 3, activeFrequencies: 1, queued: 2, onAir: 1 },
      frequencies: [
        adminFrequency({
          frequency: 97.30000000000001,
          listeners: 3,
          queueLength: 2,
          onAir: adminOnAir({ content: '1234567890'.repeat(4), remainingMs: 5_000 }),
          anomaly: adminActiveAnomaly({ kind: AnomalyKind.Silence, remainingMs: 4_000 }),
        }),
        adminFrequency({ frequency: 101, listeners: 0, queueLength: 1 }),
      ],
    });
    const view = buildAdminView(snapshot, received, received + 1_500);
    expect(view.summary).toEqual({
      listeners: '3',
      activeFrequencies: '1',
      queued: '2',
      onAir: '1',
    });
    expect(view.frequencies).toEqual([
      {
        key: '97.3',
        frequency: '97.3',
        listeners: '3',
        queueLength: '2',
        onAir: `${'1234567890'.repeat(3)}…`,
        onAirRemaining: '0:04',
        anomaly: '침묵 0:03',
      },
      {
        key: '101.0',
        frequency: '101.0',
        listeners: '0',
        queueLength: '1',
        onAir: '—',
        onAirRemaining: '—',
        anomaly: '—',
      },
    ]);
  });

  it('counts active anomalies down and marks them ended at 0', () => {
    const snapshot = emptySnapshot({
      events: {
        ...emptySnapshot().events,
        active: [adminActiveAnomaly({ remainingMs: 2_000 })],
      },
    });
    expect(buildAdminView(snapshot, received, received + 500).active).toEqual([
      {
        key: 'anomaly-1',
        frequency: '97.3',
        kind: '속삭임',
        message: '거기 누구 있어요',
        remaining: '0:02',
        ended: false,
      },
    ]);
    expect(buildAdminView(snapshot, received, received + 5_000).active[0]).toMatchObject({
      remaining: '0:00',
      ended: true,
    });
  });

  it('shows cooldowns counting down and "ready" once they reach 0', () => {
    const snapshot = emptySnapshot({
      events: {
        ...emptySnapshot().events,
        cooldowns: [
          { frequency: 104.4, ruleId: 'cursed-104.4', remainingMs: 1_000 },
          { frequency: 97.3, ruleId: 'static-burst', remainingMs: 90_000 },
        ],
      },
    });
    const view = buildAdminView(snapshot, received, received + 1_000);
    expect(view.cooldowns).toEqual([
      {
        key: '104.4|cursed-104.4',
        frequency: '104.4',
        ruleId: 'cursed-104.4',
        remaining: READY_TEXT,
        ready: true,
      },
      {
        key: '97.3|static-burst',
        frequency: '97.3',
        ruleId: 'static-burst',
        remaining: '1:29',
        ready: false,
      },
    ]);
  });

  it('shows the rumor cooldown: null is ready, otherwise counts down to ready', () => {
    const withCooldown = emptySnapshot({
      events: { ...emptySnapshot().events, rumorCooldownMs: 30_000 },
    });
    expect(buildAdminView(withCooldown, received, received + 10_000).rumorCooldown).toEqual({
      text: '0:20',
      ready: false,
    });
    expect(buildAdminView(withCooldown, received, received + 30_000).rumorCooldown).toEqual({
      text: READY_TEXT,
      ready: true,
    });
  });

  it('keeps counting the alone time and flags it once it reaches the threshold', () => {
    const snapshot = emptySnapshot({
      events: {
        ...emptySnapshot().events,
        ghostAloneThresholdMs: 60_000,
        alone: [{ frequency: 88.1, aloneForMs: 58_000 }],
      },
    });
    expect(buildAdminView(snapshot, received, received + 1_000).alone).toEqual([
      { key: '88.1', frequency: '88.1', aloneFor: '0:59', canFire: false, note: '—' },
    ]);
    expect(buildAdminView(snapshot, received, received + 2_000).alone).toEqual([
      { key: '88.1', frequency: '88.1', aloneFor: '1:00', canFire: true, note: CAN_FIRE_TEXT },
    ]);
  });

  it('shows the event inspection settings as given', () => {
    const snapshot = emptySnapshot({
      events: {
        ...emptySnapshot().events,
        ghostAloneThresholdMs: 6_000,
        tickMs: 250,
        timeScale: 0.1,
      },
    });
    const view = buildAdminView(snapshot, received, received);
    expect([view.ghostAloneThreshold, view.tick, view.timeScale]).toEqual([
      '0:06',
      '250ms',
      '×0.1',
    ]);
  });

  it('builds history rows in KST', () => {
    const snapshot = emptySnapshot({
      history: {
        ok: true,
        items: [
          anomalyRecord({
            anomalyId: 'a-2',
            kind: AnomalyKind.GhostListener,
            message: '누군가 사연을 보냈습니다',
            ruleId: 'ghost-alone',
            listenerCount: 1,
            rumorSent: true,
            startedAt: '2026-12-11T03:04:05.000Z',
          }),
          anomalyRecord(),
        ],
      },
    });
    expect(buildAdminView(snapshot, received, received).history).toEqual({
      ok: true,
      rows: [
        {
          key: 'a-2',
          time: '12-11 12:04:05',
          frequency: '97.3',
          kind: '없는 청취자',
          ruleId: 'ghost-alone',
          listenerCount: '1',
          rumorSent: '예',
          message: '누군가 사연을 보냈습니다',
        },
        {
          key: 'anomaly-0',
          time: '12-11 09:00:00',
          frequency: '97.3',
          kind: '잡음 폭주',
          ruleId: 'static-burst',
          listenerCount: '2',
          rumorSent: '아니오',
          message: '—',
        },
      ],
    });
  });

  it.each(['MONGO_UNAVAILABLE', 'TIMEOUT'] as const)('reports a %s history failure', (error) => {
    const snapshot = emptySnapshot({ history: { ok: false, error } });
    expect(buildAdminView(snapshot, received, received).history).toEqual({
      ok: false,
      text: `이력을 불러오지 못함(${error})`,
    });
  });

  it('passes the failure count through to freshness', () => {
    expect(buildAdminView(emptySnapshot(), received, received + 6_000, 3).freshness).toEqual({
      text: '마지막 갱신 6초 전 (연속 실패 3회)',
      stale: true,
    });
  });
});

describe('failureBanner', () => {
  it('warns on unavailable and network and stays quiet otherwise', () => {
    expect(failureBanner({ kind: 'unavailable' })).toContain('503');
    expect(failureBanner({ kind: 'network', reason: 'HTTP 500' })).toContain('HTTP 500');
    expect(failureBanner({ kind: 'unauthorized' })).toBeNull();
    expect(failureBanner({ kind: 'disabled' })).toBeNull();
    expect(
      failureBanner({ kind: 'ok', snapshot: emptySnapshot(), receivedAt: received }),
    ).toBeNull();
  });
});
