import { Logger } from '@nestjs/common';
import {
  type AnomalyPayload,
  AnomalyKind,
  type BroadcastOnAirPayload,
  type RumorPayload,
} from '@frequency/contracts';
import type { Redis } from 'ioredis';
import type { Model } from 'mongoose';
import type { BroadcastService } from '../broadcast';
import { activeKey, cooldownKey, RUMOR_COOLDOWN_KEY } from './event.domain';
import { GHOST_LISTENER_LINES, REVERSED_LINES, RUMOR_LINES, WHISPER_LINES } from './event.rules';
import type { Anomaly } from './event.schema';
import { FIRE_ANOMALY_SCRIPT } from './event.scripts';
import { EventService, type EventServiceOptions } from './event.service';

// A story id for which isReversalTarget is true (see event.domain.spec.ts).
const TARGET_STORY = 'story-2';
const T0 = Date.UTC(2026, 11, 11, 3, 0); // 12:00 KST, outside the witching hour.

// In-memory Redis. eval mirrors FIRE_ANOMALY_SCRIPT: the whole check-and-set
// runs synchronously when eval is called, so concurrent calls are applied one
// after another, just like Redis runs one Lua script at a time. This shows the
// service relies on the script's result alone; real Lua atomicity against a
// live Redis is checked in the integration run after the merge.
function createFakeRedis() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  const results: string[] = [];
  const redis = {
    store,
    results,
    eval: jest.fn(
      (
        _script: string,
        _numKeys: number,
        active: string,
        cooldown: string,
        json: string,
      ): Promise<unknown> => {
        let result: string;
        if (store.has(active)) result = 'busy';
        else if (store.has(cooldown)) result = 'cooldown';
        else {
          store.set(cooldown, '1');
          store.set(active, json);
          result = 'fired';
        }
        results.push(result);
        return Promise.resolve(result);
      },
    ),
    set: jest.fn((key: string, value: string): Promise<'OK' | null> => {
      if (store.has(key)) return Promise.resolve(null);
      store.set(key, value);
      return Promise.resolve('OK');
    }),
    get: jest.fn((key: string): Promise<string | null> => Promise.resolve(store.get(key) ?? null)),
    // TTLs in ms for inspect; a stored key without one has no expiry (-1).
    ttls,
    pttl: jest.fn((key: string): Promise<number> =>
      Promise.resolve(ttls.get(key) ?? (store.has(key) ? -1 : -2)),
    ),
    // One page with every stored key matching 'prefix*'.
    scan: jest.fn(
      (_cursor: string, _match: 'MATCH', pattern: string): Promise<[string, string[]]> =>
        Promise.resolve([
          '0',
          [...store.keys()].filter((key) => key.startsWith(pattern.slice(0, -1))),
        ]),
    ),
  };
  return redis;
}

// Let every already-settled promise callback run.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const onAirStory = (storyId: string, frequency = 97.3) =>
  ({ storyId, frequency }) as BroadcastOnAirPayload;

describe('EventService', () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let clock: number;
  let calls: string[];
  let anomalies: AnomalyPayload[];
  let rumors: RumorPayload[];
  let warn: jest.SpyInstance<void, [message: unknown, ...rest: unknown[]]>;
  let service: EventService;
  const model = {
    create: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
    find: jest.fn(),
  };
  const broadcast = {
    getCurrent: jest.fn<BroadcastOnAirPayload | null, [number]>(),
    subscribe: jest.fn(),
  };

  const create = (options: EventServiceOptions = {}) => {
    const created = new EventService(
      redis as unknown as Redis,
      model as unknown as Model<Anomaly>,
      broadcast as unknown as BroadcastService,
      { now: () => new Date(clock), tickMs: 1000, timeScale: 1, ...options },
    );
    created.subscribe({
      onAnomaly: (payload) => {
        calls.push('onAnomaly');
        anomalies.push(payload);
      },
      onRumor: (payload) => {
        calls.push('onRumor');
        rumors.push(payload);
      },
    });
    return created;
  };

  beforeEach(() => {
    jest.resetAllMocks();
    redis = createFakeRedis();
    clock = T0;
    calls = [];
    anomalies = [];
    rumors = [];
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    model.create.mockImplementation(() => {
      calls.push('create');
      return Promise.resolve({});
    });
    broadcast.getCurrent.mockReturnValue(null);
    service = create();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
  });

  describe('judgment', () => {
    it('fires nothing and calls no Redis when no rule matches', async () => {
      service.notifyListeners(97.3, 2);
      await flush();

      expect(redis.eval).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it('fires a matching rule and passes formatted keys and scaled PX to the script', async () => {
      service = create({ timeScale: 0.5 });
      service.notifyListeners(104.40000001, 1);
      await flush();

      expect(redis.eval).toHaveBeenCalledTimes(1);
      const [script, numKeys, active, cooldown, json, durationPx, cooldownPx] = redis.eval.mock
        .calls[0] as unknown as [string, number, string, string, string, number, number];
      expect(script).toBe(FIRE_ANOMALY_SCRIPT);
      expect(numKeys).toBe(2);
      expect(active).toBe('event:active:104.4');
      expect(cooldown).toBe('event:cooldown:104.4:cursed-104.4');
      expect(durationPx).toBe(4500);
      expect(cooldownPx).toBe(45_000);

      expect(anomalies).toHaveLength(1);
      const [anomaly] = anomalies;
      expect(JSON.parse(json)).toEqual(anomaly);
      expect(anomaly).toEqual({
        anomalyId: expect.any(String) as string,
        frequency: 104.4,
        kind: AnomalyKind.Whisper,
        message: expect.any(String) as string,
        storyId: null,
        startedAt: new Date(T0).toISOString(),
        durationMs: 4500,
      });
      expect(WHISPER_LINES).toContain(anomaly.message);
    });

    it('tries the next rule when a rule is on cooldown', async () => {
      redis.store.set(cooldownKey(104.4, 'cursed-104.4'), '1');
      service.notifyListeners(104.4, 3);
      await flush();

      expect(redis.results).toEqual(['cooldown', 'fired']);
      expect(redis.eval.mock.calls[1][3]).toBe(cooldownKey(104.4, 'crowd'));
      expect(anomalies).toMatchObject([{ kind: AnomalyKind.Static, message: null, storyId: null }]);
    });

    it('stops at the first busy result without trying later rules', async () => {
      redis.store.set(activeKey(104.4), '{}');
      service.notifyListeners(104.4, 3);
      await flush();

      expect(redis.results).toEqual(['busy']);
      expect(calls).toEqual([]);
    });

    it('notifies onAnomaly, then onRumor, then writes the history', async () => {
      service.notifyListeners(97.3, 3);
      await flush();

      expect(calls).toEqual(['onAnomaly', 'onRumor', 'create']);
      const [anomaly] = anomalies;
      const [rumor] = rumors;
      expect(redis.set).toHaveBeenCalledWith(
        RUMOR_COOLDOWN_KEY,
        anomaly.anomalyId,
        'PX',
        60_000,
        'NX',
      );
      expect(rumor).toEqual({
        rumorId: expect.any(String) as string,
        frequencyHint: '9▒.3',
        message: expect.any(String) as string,
        startedAt: new Date(T0).toISOString(),
        durationMs: 5000,
      });
      expect(rumor.rumorId).not.toBe(anomaly.anomalyId);
      expect(RUMOR_LINES).toContain(rumor.message);
      expect(model.create).toHaveBeenCalledWith({
        ...anomaly,
        startedAt: new Date(T0),
        ruleId: 'crowd',
        listenerCount: 3,
        rumorSent: true,
      });
    });

    it('skips the rumor and records rumorSent false when the rumor cooldown is taken', async () => {
      redis.store.set(RUMOR_COOLDOWN_KEY, 'earlier');
      service.notifyListeners(97.3, 3);
      await flush();

      expect(calls).toEqual(['onAnomaly', 'create']);
      expect(model.create).toHaveBeenCalledWith(expect.objectContaining({ rumorSent: false }));
    });

    it('fires REVERSED with the on-air storyId and a mixed-in line', async () => {
      broadcast.getCurrent.mockReturnValue(onAirStory(TARGET_STORY));
      service.notifyListeners(97.3, 2);
      await flush();

      expect(broadcast.getCurrent).toHaveBeenCalledWith(97.3);
      expect(anomalies).toMatchObject([{ kind: AnomalyKind.Reversed, storyId: TARGET_STORY }]);
      expect(REVERSED_LINES).toContain(anomalies[0].message);
      expect(model.create).toHaveBeenCalledWith(
        expect.objectContaining({ ruleId: 'reversed-broadcast' }),
      );
    });

    it('still judges without the on-air story when getCurrent throws', async () => {
      broadcast.getCurrent.mockImplementation(() => {
        throw new Error('boom');
      });
      service.notifyListeners(97.3, 3);
      await flush();

      expect(anomalies).toMatchObject([{ kind: AnomalyKind.Static }]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('logs a one-line warning when the history write fails', async () => {
      model.create.mockRejectedValue(new Error('mongo down'));
      service.notifyListeners(97.3, 3);
      await flush();

      expect(anomalies).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toHaveLength(1);
      expect(warn.mock.calls[0][0]).toContain('mongo down');
    });

    it('does not throw and logs when the script call fails', async () => {
      redis.eval.mockRejectedValue(new Error('redis down'));
      expect(() => service.notifyListeners(97.3, 3)).not.toThrow();
      await flush();

      expect(calls).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('redis down');
    });

    it('still sends the anomaly and records rumorSent false when the rumor SET fails', async () => {
      redis.set.mockRejectedValue(new Error('redis down'));
      service.notifyListeners(97.3, 3);
      await flush();

      expect(calls).toEqual(['onAnomaly', 'create']);
      expect(model.create).toHaveBeenCalledWith(expect.objectContaining({ rumorSent: false }));
    });

    it('keeps notifying other listeners when one throws', async () => {
      service.subscribe({
        onAnomaly: () => {
          throw new Error('listener bug');
        },
        onRumor: () => undefined,
      });
      service.notifyListeners(97.3, 3);
      await flush();

      expect(calls).toEqual(['onAnomaly', 'onRumor', 'create']);
    });

    it('fires once when one frequency is judged several times at once', async () => {
      service.notifyListeners(97.3, 3);
      service.notifyListeners(97.3, 4);
      service.notifyListeners(97.3, 3);
      await flush();

      expect(redis.results).toEqual(['fired', 'busy', 'busy']);
      expect(anomalies).toHaveLength(1);
      expect(model.create).toHaveBeenCalledTimes(1);
    });

    it('does nothing after destroy', async () => {
      service.onModuleDestroy();
      service.notifyListeners(97.3, 3);
      await flush();

      expect(redis.eval).not.toHaveBeenCalled();
    });
  });

  describe('alone time', () => {
    it('counts from when the count became 1 and keeps it while it stays 1', async () => {
      service.notifyListeners(97.3, 1);
      clock = T0 + 59_999;
      service.notifyListeners(97.3, 1);
      await flush();
      expect(anomalies).toEqual([]);

      clock = T0 + 60_000;
      service.notifyListeners(97.3, 1);
      await flush();
      expect(anomalies).toMatchObject([{ kind: AnomalyKind.GhostListener }]);
      expect(GHOST_LISTENER_LINES).toContain(anomalies[0].message);
    });

    it('restarts when the count leaves 1 and comes back', async () => {
      service.notifyListeners(97.3, 1);
      clock = T0 + 30_000;
      service.notifyListeners(97.3, 2);
      clock = T0 + 60_000;
      service.notifyListeners(97.3, 1);
      clock = T0 + 119_999;
      service.notifyListeners(97.3, 1);
      await flush();
      expect(anomalies).toEqual([]);

      clock = T0 + 120_000;
      service.notifyListeners(97.3, 1);
      await flush();
      expect(anomalies).toMatchObject([{ kind: AnomalyKind.GhostListener }]);
    });

    it('restarts after the frequency drops to 0', async () => {
      service.notifyListeners(97.3, 1);
      clock = T0 + 30_000;
      service.notifyListeners(97.3, 0);
      service.notifyListeners(97.3, 1);
      clock = T0 + 60_000;
      service.notifyListeners(97.3, 1);
      await flush();

      expect(anomalies).toEqual([]);
    });
  });

  describe('tick and on-air judgment', () => {
    // Fake timers: run due timers and the promise callbacks they trigger.
    const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);
    const unsubscribeBroadcast = jest.fn<void, []>();
    type OnAir = (payload: BroadcastOnAirPayload) => void;
    const onAirListener = (): OnAir => {
      expect(broadcast.subscribe).toHaveBeenCalledTimes(1);
      const [listener] = broadcast.subscribe.mock.calls[0] as [{ onAir: OnAir }];
      return listener.onAir;
    };

    beforeEach(() => {
      jest.useFakeTimers({ now: T0 });
      broadcast.subscribe.mockReturnValue(unsubscribeBroadcast);
      service.onModuleInit();
    });

    afterEach(() => {
      service.onModuleDestroy();
      jest.useRealTimers();
    });

    it('re-judges tracked frequencies every tick', async () => {
      service.notifyListeners(97.3, 1);
      await advance(0);
      expect(redis.eval).not.toHaveBeenCalled();

      clock = T0 + 60_000;
      await advance(1000);
      expect(anomalies).toMatchObject([{ kind: AnomalyKind.GhostListener }]);

      await advance(1000);
      expect(redis.results).toEqual(['fired', 'busy']);
    });

    it('does not judge a frequency that dropped to 0', async () => {
      service.notifyListeners(97.3, 3);
      service.notifyListeners(97.3, 0);
      await advance(3000);

      expect(redis.eval).toHaveBeenCalledTimes(1);
    });

    it('skips a tick while the previous one is still running', async () => {
      const pending: Array<(value: unknown) => void> = [];
      redis.eval.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
      service.notifyListeners(97.3, 3); // eval 1 (not a tick)
      await advance(1000); // tick 1: eval 2, left pending
      await advance(1000); // tick 2: skipped
      expect(redis.eval).toHaveBeenCalledTimes(2);

      for (const resolve of pending) resolve('busy');
      await advance(1000); // tick 3 runs again
      expect(redis.eval).toHaveBeenCalledTimes(3);
    });

    it('unrefs the tick timer', () => {
      const timer = (service as unknown as { tickTimer: NodeJS.Timeout }).tickTimer;
      expect(timer.hasRef()).toBe(false);
    });

    it('stops ticking, judging and on-air handling after destroy', async () => {
      const onAir = onAirListener();
      service.notifyListeners(97.3, 3);
      await advance(0);
      expect(redis.eval).toHaveBeenCalledTimes(1);

      service.onModuleDestroy();
      service.onModuleDestroy();
      expect(unsubscribeBroadcast).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      broadcast.getCurrent.mockReturnValue(onAirStory(TARGET_STORY));
      onAir(onAirStory(TARGET_STORY));
      service.notifyListeners(97.3, 3);
      await advance(5000);
      expect(redis.eval).toHaveBeenCalledTimes(1);
    });

    it('fires REVERSED when a target story goes on air, after the onAir call returns', async () => {
      const onAir = onAirListener();
      service.notifyListeners(97.3, 2);
      await advance(0);
      expect(redis.eval).not.toHaveBeenCalled();

      broadcast.getCurrent.mockReturnValue(onAirStory(TARGET_STORY));
      onAir(onAirStory(TARGET_STORY));
      expect(anomalies).toEqual([]);

      await advance(0);
      expect(anomalies).toMatchObject([
        { kind: AnomalyKind.Reversed, frequency: 97.3, storyId: TARGET_STORY },
      ]);
      expect(REVERSED_LINES).toContain(anomalies[0].message);
    });

    it('does not fire when a non-target story goes on air', async () => {
      const onAir = onAirListener();
      service.notifyListeners(97.3, 2);
      broadcast.getCurrent.mockReturnValue(onAirStory('story-0'));
      onAir(onAirStory('story-0'));
      await advance(0);

      expect(redis.eval).not.toHaveBeenCalled();
      expect(anomalies).toEqual([]);
    });

    it('does not judge an on-air frequency it has no listener count for', async () => {
      const onAir = onAirListener();
      broadcast.getCurrent.mockReturnValue(onAirStory(TARGET_STORY, 88.1));
      onAir(onAirStory(TARGET_STORY, 88.1));
      await advance(0);

      expect(redis.eval).not.toHaveBeenCalled();
    });
  });

  describe('getActive', () => {
    const payload: AnomalyPayload = {
      anomalyId: 'a-1',
      frequency: 97.3,
      kind: AnomalyKind.Silence,
      message: null,
      storyId: null,
      startedAt: '2026-12-11T00:00:00.000Z',
      durationMs: 12_000,
    };

    it('returns the stored payload', async () => {
      redis.store.set('event:active:97.3', JSON.stringify(payload));
      await expect(service.getActive(97.30000001)).resolves.toEqual(payload);
    });

    it('returns the payload stored by a fired anomaly', async () => {
      service.notifyListeners(97.3, 3);
      await flush();
      await expect(service.getActive(97.3)).resolves.toEqual(anomalies[0]);
    });

    it('returns null when nothing is running', async () => {
      await expect(service.getActive(97.3)).resolves.toBeNull();
    });

    it('returns null and warns for an unreadable value', async () => {
      redis.store.set('event:active:97.3', 'not json');
      await expect(service.getActive(97.3)).resolves.toBeNull();
      redis.store.set('event:active:97.3', JSON.stringify({ anomalyId: 1 }));
      await expect(service.getActive(97.3)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('throws on Redis failure', async () => {
      redis.get.mockRejectedValue(new Error('redis down'));
      await expect(service.getActive(97.3)).rejects.toThrow('redis down');
    });
  });

  describe('subscribe', () => {
    it('unsubscribes, and a second unsubscribe is a no-op', async () => {
      const onAnomaly = jest.fn();
      const listener = { onAnomaly, onRumor: jest.fn() };
      const first = service.subscribe(listener);
      const second = service.subscribe(listener);
      first();
      first();
      service.notifyListeners(97.3, 3);
      await flush();

      expect(onAnomaly).toHaveBeenCalledTimes(1);
      second();
    });
  });

  describe('listRecent', () => {
    interface QueryChain {
      sort: jest.Mock<QueryChain, [unknown]>;
      limit: jest.Mock<QueryChain, [number]>;
      lean: jest.Mock<QueryChain, []>;
      exec: jest.Mock<Promise<unknown[]>, []>;
    }
    const mockFind = (docs: unknown[]): QueryChain => {
      const chain: QueryChain = {
        sort: jest.fn<QueryChain, [unknown]>(() => chain),
        limit: jest.fn<QueryChain, [number]>(() => chain),
        lean: jest.fn(() => chain),
        exec: jest.fn(() => Promise.resolve(docs)),
      };
      model.find.mockReturnValue(chain);
      return chain;
    };

    it('returns newest first, limited, as AnomalyRecord', async () => {
      const chain = mockFind([
        {
          _id: 'oid',
          anomalyId: 'a-1',
          frequency: 97.3,
          kind: AnomalyKind.Static,
          ruleId: 'crowd',
          message: null,
          storyId: null,
          rumorSent: true,
          startedAt: new Date('2026-12-11T00:00:00.000Z'),
          durationMs: 6000,
          listenerCount: 3,
        },
      ]);

      await expect(service.listRecent(10.7)).resolves.toEqual([
        {
          anomalyId: 'a-1',
          frequency: 97.3,
          kind: AnomalyKind.Static,
          ruleId: 'crowd',
          message: null,
          storyId: null,
          rumorSent: true,
          startedAt: '2026-12-11T00:00:00.000Z',
          durationMs: 6000,
          listenerCount: 3,
        },
      ]);
      expect(chain.sort).toHaveBeenCalledWith({ startedAt: -1 });
      expect(chain.limit).toHaveBeenCalledWith(10);
    });

    it('returns [] without querying for a non-positive limit', async () => {
      await expect(service.listRecent(0)).resolves.toEqual([]);
      await expect(service.listRecent(-1)).resolves.toEqual([]);
      expect(model.find).not.toHaveBeenCalled();
    });

    it('throws on Mongo failure', async () => {
      const chain = mockFind([]);
      chain.exec.mockRejectedValue(new Error('mongo down'));
      await expect(service.listRecent(5)).rejects.toThrow('mongo down');
    });
  });

  describe('inspect', () => {
    const anomalyOn = (frequency: number, overrides: Partial<AnomalyPayload> = {}) => ({
      anomalyId: `a-${frequency}`,
      frequency,
      kind: AnomalyKind.Static,
      message: null,
      storyId: null,
      startedAt: new Date(T0 - 2_000).toISOString(),
      durationMs: 6_000,
      ...overrides,
    });

    it('returns empty lists and the configured numbers when nothing is stored', async () => {
      await expect(service.inspect()).resolves.toEqual({
        active: [],
        cooldowns: [],
        rumorCooldownMs: null,
        alone: [],
        ghostAloneThresholdMs: 60_000,
        tickMs: 1000,
        timeScale: 1,
      });
    });

    it('follows SCAN cursors with MATCH/COUNT to the end for both patterns', async () => {
      redis.store.set('event:active:97.3', JSON.stringify(anomalyOn(97.3)));
      redis.store.set('event:cooldown:97.3:crowd', '1');
      redis.ttls.set('event:cooldown:97.3:crowd', 5_000);
      redis.scan.mockImplementation((cursor: string, _match: 'MATCH', pattern: string) => {
        if (cursor === '0') return Promise.resolve(['7', []]);
        if (cursor === '7') return Promise.resolve(['3', []]);
        const key =
          pattern === 'event:active:*' ? 'event:active:97.3' : 'event:cooldown:97.3:crowd';
        return Promise.resolve(['0', [key, key]]);
      });

      const result = await service.inspect();

      expect(result.active.map((a) => a.anomalyId)).toEqual(['a-97.3']);
      expect(result.cooldowns).toEqual([{ frequency: 97.3, ruleId: 'crowd', remainingMs: 5_000 }]);
      for (const pattern of ['event:active:*', 'event:cooldown:*']) {
        const calls = redis.scan.mock.calls.filter((call) => call[2] === pattern);
        expect(calls.map((call) => call[0])).toEqual(['0', '7', '3']);
        expect(calls[0]).toEqual(['0', 'MATCH', pattern, 'COUNT', 500]);
      }
      expect(redis.get).toHaveBeenCalledTimes(1);
      expect(redis.pttl).toHaveBeenCalledWith('event:cooldown:97.3:crowd');
      expect(redis.pttl).toHaveBeenCalledTimes(2);
    });

    it('lists running anomalies by frequency with remainingMs from the injected clock', async () => {
      redis.store.set('event:active:104.4', JSON.stringify(anomalyOn(104.4)));
      redis.store.set(
        'event:active:88.1',
        JSON.stringify(anomalyOn(88.1, { startedAt: new Date(T0 - 10_000).toISOString() })),
      );

      const { active } = await service.inspect();

      expect(active).toEqual([
        { ...anomalyOn(88.1, { startedAt: new Date(T0 - 10_000).toISOString() }), remainingMs: 0 },
        { ...anomalyOn(104.4), remainingMs: 4_000 },
      ]);
    });

    it('skips unreadable active values and keys activeKey would not build', async () => {
      redis.store.set('event:active:97.3', 'not json');
      redis.store.set('event:active:88.1', JSON.stringify({ anomalyId: 1 }));
      redis.store.set(
        'event:active:90.1',
        JSON.stringify(anomalyOn(90.1, { startedAt: 'yesterday' })),
      );
      redis.store.set('event:active:97.30', JSON.stringify(anomalyOn(97.3)));
      redis.store.set('event:active:101.1', JSON.stringify(anomalyOn(101.1)));

      const { active } = await service.inspect();

      expect(active.map((a) => a.frequency)).toEqual([101.1]);
      expect(redis.get).not.toHaveBeenCalledWith('event:active:97.30');
      expect(warn).toHaveBeenCalledTimes(3);
    });

    it('skips an active key that expired between SCAN and GET without a warning', async () => {
      redis.scan.mockImplementation((_cursor: string, _match: 'MATCH', pattern: string) =>
        Promise.resolve(['0', pattern === 'event:active:*' ? ['event:active:97.3'] : []]),
      );
      await expect(service.inspect()).resolves.toEqual(expect.objectContaining({ active: [] }));
      expect(warn).not.toHaveBeenCalled();
    });

    it('splits cooldown keys (dotted rule ids too), skips -2 and warns on -1, sorted by remainingMs', async () => {
      const set = (key: string, ttl?: number) => {
        redis.store.set(key, '1');
        if (ttl !== undefined) redis.ttls.set(key, ttl);
      };
      set('event:cooldown:104.4:cursed-104.4', 80_000);
      set('event:cooldown:97.3:crowd', 3_000);
      set('event:cooldown:88.1:ghost-listener', 3_000);
      set('event:cooldown:90.1:crowd'); // no expiry: -1
      set('event:cooldown:91.1:crowd', -2); // expired meanwhile
      set('event:cooldown:97.30:crowd', 1_000); // not a cooldownKey key

      const { cooldowns } = await service.inspect();

      expect(cooldowns).toEqual([
        { frequency: 88.1, ruleId: 'ghost-listener', remainingMs: 3_000 },
        { frequency: 97.3, ruleId: 'crowd', remainingMs: 3_000 },
        { frequency: 104.4, ruleId: 'cursed-104.4', remainingMs: 80_000 },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('event:cooldown:90.1:crowd'));
    });

    it('reports the rumor cooldown PTTL, null when it is gone', async () => {
      redis.store.set(RUMOR_COOLDOWN_KEY, 'a-1');
      redis.ttls.set(RUMOR_COOLDOWN_KEY, 42_000);
      await expect(service.inspect()).resolves.toEqual(
        expect.objectContaining({ rumorCooldownMs: 42_000, cooldowns: [] }),
      );

      redis.store.delete(RUMOR_COOLDOWN_KEY);
      redis.ttls.delete(RUMOR_COOLDOWN_KEY);
      await expect(service.inspect()).resolves.toEqual(
        expect.objectContaining({ rumorCooldownMs: null }),
      );
    });

    it('warns and reports null when the rumor cooldown has no expiry', async () => {
      redis.store.set(RUMOR_COOLDOWN_KEY, 'a-1');
      await expect(service.inspect()).resolves.toEqual(
        expect.objectContaining({ rumorCooldownMs: null }),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(RUMOR_COOLDOWN_KEY));
    });

    it('lists only tracked frequencies with exactly one listener, by frequency', async () => {
      service.notifyListeners(101.1, 1);
      clock = T0 + 5_000;
      service.notifyListeners(88.1, 1);
      service.notifyListeners(97.3, 2);
      service.notifyListeners(95.5, 1);
      service.notifyListeners(95.5, 0);
      clock = T0 + 20_000;
      await flush();

      const { alone } = await service.inspect();

      expect(alone).toEqual([
        { frequency: 88.1, aloneForMs: 15_000 },
        { frequency: 101.1, aloneForMs: 20_000 },
      ]);
    });

    it('applies timeScale to the ghost threshold and reports tickMs and timeScale', async () => {
      service.onModuleDestroy();
      service = create({ tickMs: 250, timeScale: 0.05 });
      await expect(service.inspect()).resolves.toEqual(
        expect.objectContaining({ ghostAloneThresholdMs: 3_000, tickMs: 250, timeScale: 0.05 }),
      );
    });

    it('throws on Redis errors', async () => {
      redis.scan.mockRejectedValue(new Error('redis down'));
      await expect(service.inspect()).rejects.toThrow('redis down');
    });

    it('throws when PTTL fails', async () => {
      redis.pttl.mockRejectedValue(new Error('redis down'));
      await expect(service.inspect()).rejects.toThrow('redis down');
    });
  });
});
