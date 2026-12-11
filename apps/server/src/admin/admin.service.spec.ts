import { Logger } from '@nestjs/common';
import {
  type AdminEventInspection,
  AnomalyKind,
  type AnomalyRecord,
  type BroadcastOnAirPayload,
  type RadioListenersPayload,
} from '@frequency/contracts';
import type { BroadcastService } from '../broadcast';
import type { EventService } from '../event';
import type { RadioService } from '../radio';
import type { StoryService } from '../story';
import { AdminService } from './admin.service';

const NOW = new Date('2026-12-11T03:00:00.000Z');
const TIMEOUT_MS = 1_500;

const inspection = (): AdminEventInspection => ({
  active: [],
  cooldowns: [],
  rumorCooldownMs: null,
  alone: [],
  ghostAloneThresholdMs: 60_000,
  tickMs: 30_000,
  timeScale: 1,
});

const record: AnomalyRecord = {
  anomalyId: 'a-1',
  frequency: 97.3,
  kind: AnomalyKind.Static,
  message: null,
  storyId: null,
  startedAt: '2026-12-11T02:59:00.000Z',
  durationMs: 6_000,
  ruleId: 'crowd',
  listenerCount: 3,
  rumorSent: false,
};

const playing: BroadcastOnAirPayload = {
  storyId: 's-1',
  frequency: 97.3,
  nickname: null,
  content: 'hello',
  submittedAt: '2026-12-11T02:00:00.000Z',
  startedAt: new Date(NOW.getTime() - 2_000).toISOString(),
  durationMs: 10_000,
  voiceId: 0,
  queueLength: 1,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AdminService', () => {
  const radio = { listListeners: jest.fn<Promise<RadioListenersPayload[]>, []>() };
  const story = {
    listQueueLengths: jest.fn<Promise<{ frequency: number; queueLength: number }[]>, []>(),
  };
  const broadcast = { listCurrent: jest.fn<BroadcastOnAirPayload[], []>() };
  const event = {
    inspect: jest.fn<Promise<AdminEventInspection>, []>(),
    listRecent: jest.fn<Promise<AnomalyRecord[]>, [number]>(),
  };
  let warn: jest.SpyInstance;
  let service: AdminService;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    jest.resetAllMocks();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    radio.listListeners.mockResolvedValue([{ frequency: 97.3, count: 2 }]);
    story.listQueueLengths.mockResolvedValue([{ frequency: 97.3, queueLength: 1 }]);
    broadcast.listCurrent.mockReturnValue([playing]);
    event.inspect.mockResolvedValue(inspection());
    event.listRecent.mockResolvedValue([record]);
    service = new AdminService(
      radio as unknown as RadioService,
      story as unknown as StoryService,
      broadcast as unknown as BroadcastService,
      event as unknown as EventService,
      { now: () => NOW, historyTimeoutMs: TIMEOUT_MS },
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('builds the snapshot from every module read, on the injected clock', async () => {
    await expect(service.snapshot(7)).resolves.toEqual({
      generatedAt: NOW.toISOString(),
      totals: { listeners: 2, activeFrequencies: 1, queued: 1, onAir: 1 },
      frequencies: [
        {
          frequency: 97.3,
          listeners: 2,
          queueLength: 1,
          onAir: { ...playing, remainingMs: 8_000 },
          anomaly: null,
        },
      ],
      events: inspection(),
      history: { ok: true, items: [record] },
    });
    expect(event.listRecent).toHaveBeenCalledWith(7);
    expect(warn).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('runs the Redis reads and the history read at the same time', async () => {
    const listeners = deferred<RadioListenersPayload[]>();
    radio.listListeners.mockReturnValue(listeners.promise);

    const result = service.snapshot(5);
    await jest.advanceTimersByTimeAsync(0);
    expect(story.listQueueLengths).toHaveBeenCalled();
    expect(event.inspect).toHaveBeenCalled();
    expect(event.listRecent).toHaveBeenCalled();

    listeners.resolve([]);
    await expect(result).resolves.toEqual(
      expect.objectContaining({
        totals: { listeners: 0, activeFrequencies: 0, queued: 1, onAir: 1 },
      }),
    );
  });

  it.each([
    ['radio.listListeners', () => radio.listListeners.mockRejectedValue(new Error('redis down'))],
    [
      'story.listQueueLengths',
      () => story.listQueueLengths.mockRejectedValue(new Error('redis down')),
    ],
    ['event.inspect', () => event.inspect.mockRejectedValue(new Error('redis down'))],
  ])('throws when %s fails', async (_name, fail) => {
    fail();
    await expect(service.snapshot(5)).rejects.toThrow('redis down');
  });

  it('reports TIMEOUT when the history read takes too long, keeping the rest', async () => {
    event.listRecent.mockReturnValue(new Promise(() => undefined));

    const result = service.snapshot(5);
    await jest.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    let settled = false;
    void result.then(() => (settled = true));
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(
      expect.objectContaining({
        history: { ok: false, error: 'TIMEOUT' },
        totals: expect.objectContaining({ listeners: 2 }) as unknown,
      }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reports MONGO_UNAVAILABLE with one single-line warning when the history read fails', async () => {
    event.listRecent.mockRejectedValue(new Error('server selection failed\n  topology: {...}'));

    await expect(service.snapshot(5)).resolves.toEqual(
      expect.objectContaining({ history: { ok: false, error: 'MONGO_UNAVAILABLE' } }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0] as [string];
    expect(message).toContain('server selection failed');
    expect(message).not.toContain('\n');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reports MONGO_UNAVAILABLE when listRecent throws synchronously', async () => {
    event.listRecent.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(service.snapshot(5)).resolves.toEqual(
      expect.objectContaining({ history: { ok: false, error: 'MONGO_UNAVAILABLE' } }),
    );
  });

  it('handles a history rejection that arrives after the timeout', async () => {
    const late = deferred<AnomalyRecord[]>();
    event.listRecent.mockReturnValue(late.promise);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const result = service.snapshot(5);
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
      await expect(result).resolves.toEqual(
        expect.objectContaining({ history: { ok: false, error: 'TIMEOUT' } }),
      );

      late.reject(new Error('mongo finally failed'));
      jest.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      // Only the timeout was logged; the late failure is dropped quietly.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('leaves no unhandled rejection when Redis fails while history is still pending', async () => {
    const pending = deferred<AnomalyRecord[]>();
    event.listRecent.mockReturnValue(pending.promise);
    event.inspect.mockRejectedValue(new Error('redis down'));

    await expect(service.snapshot(5)).rejects.toThrow('redis down');
    pending.reject(new Error('mongo down'));
    await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('uses the default timeout of 1500 ms without options', async () => {
    service = new AdminService(
      radio as unknown as RadioService,
      story as unknown as StoryService,
      broadcast as unknown as BroadcastService,
      event as unknown as EventService,
    );
    event.listRecent.mockReturnValue(new Promise(() => undefined));

    const result = service.snapshot(5);
    await jest.advanceTimersByTimeAsync(1_500);
    await expect(result).resolves.toEqual(
      expect.objectContaining({ history: { ok: false, error: 'TIMEOUT' } }),
    );
  });
});
