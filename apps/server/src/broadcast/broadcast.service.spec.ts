import { Logger } from '@nestjs/common';
import type {
  BroadcastEndedPayload,
  BroadcastOnAirPayload,
  OnAirStory,
} from '@frequency/contracts';
import type { RadioService } from '../radio';
import type { ClaimResult, StoryService } from '../story';
import { airDurationMs, pickVoiceId } from './broadcast.domain';
import { BroadcastService } from './broadcast.service';

const FREQ = 97.3;
const NOW = new Date('2026-12-11T00:00:00.000Z');

const onAirStory = (storyId: string, content = 'hello'): OnAirStory => ({
  storyId,
  frequency: FREQ,
  nickname: 'kw',
  content,
  submittedAt: '2026-12-10T00:00:00.000Z',
});

const claimed = (storyId: string, queueLength = 0, content = 'hello'): ClaimResult => ({
  kind: 'story',
  story: onAirStory(storyId, content),
  queueLength,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// Run every timer due within ms and the promise callbacks they trigger.
const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const flush = () => advance(0);

describe('BroadcastService', () => {
  const story = {
    claimNext: jest.fn<Promise<ClaimResult>, [number]>(),
    completeAir: jest.fn<Promise<{ queueLength: number }>, [number, string]>(),
    recover: jest.fn<Promise<number[]>, []>(),
  };
  const radio = {
    getListeners: jest.fn<ReturnType<RadioService['getListeners']>, [number]>(),
  };
  let listenerCount: number;
  let events: Array<['onAir', BroadcastOnAirPayload] | ['onEnded', BroadcastEndedPayload]>;
  let service: BroadcastService;
  let logError: jest.SpyInstance;

  const create = () => {
    const created = new BroadcastService(
      story as unknown as StoryService,
      radio as unknown as RadioService,
    );
    created.subscribe({
      onAir: (payload) => events.push(['onAir', payload]),
      onEnded: (payload) => events.push(['onEnded', payload]),
    });
    return created;
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    jest.resetAllMocks();
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    listenerCount = 1;
    radio.getListeners.mockImplementation((frequency) =>
      Promise.resolve({ frequency, count: listenerCount }),
    );
    story.completeAir.mockResolvedValue({ queueLength: 0 });
    story.claimNext.mockResolvedValue({ kind: 'empty' });
    events = [];
    service = create();
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not claim when the frequency has no listeners', async () => {
    listenerCount = 0;

    service.kick(FREQ);
    await flush();

    expect(radio.getListeners).toHaveBeenCalledWith(FREQ);
    expect(story.claimNext).not.toHaveBeenCalled();
    expect(service.getCurrent(FREQ)).toBeNull();

    // Back to idle: a later kick with a listener claims.
    listenerCount = 1;
    service.kick(FREQ);
    await flush();
    expect(story.claimNext).toHaveBeenCalledTimes(1);
  });

  it('claims once when kicks overlap on one frequency', async () => {
    const claim = deferred<ClaimResult>();
    story.claimNext.mockReturnValueOnce(claim.promise);

    service.kick(FREQ);
    service.kick(FREQ);
    await flush();
    // Same frequency, un-normalized float: same key.
    service.kick(97.30000000000001);
    await flush();

    expect(story.claimNext).toHaveBeenCalledTimes(1);

    claim.resolve(claimed('s1'));
    await flush();
    service.kick(FREQ);
    await flush();
    expect(story.claimNext).toHaveBeenCalledTimes(1);
  });

  it('claims independently on different frequencies', async () => {
    service.kick(FREQ);
    service.kick(101.1);
    await flush();

    expect(story.claimNext.mock.calls).toEqual([[FREQ], [101.1]]);
  });

  it('airs a story, completes it after its air time, then claims the next', async () => {
    const content = 'a'.repeat(10);
    story.claimNext
      .mockResolvedValueOnce(claimed('s1', 1, content))
      .mockResolvedValueOnce(claimed('s2', 0))
      .mockResolvedValue({ kind: 'empty' });
    story.completeAir.mockResolvedValueOnce({ queueLength: 1 });

    service.kick(FREQ);
    await flush();

    const durationMs = airDurationMs(content, 1);
    const first: BroadcastOnAirPayload = {
      ...onAirStory('s1', content),
      startedAt: NOW.toISOString(),
      durationMs,
      voiceId: pickVoiceId('s1'),
      queueLength: 1,
    };
    expect(events).toEqual([['onAir', first]]);
    expect(service.getCurrent(FREQ)).toEqual(first);
    expect(service.getCurrent(97.30000000000001)).toEqual(first);

    await advance(durationMs - 1);
    expect(story.completeAir).not.toHaveBeenCalled();

    await advance(1);
    expect(story.completeAir).toHaveBeenCalledWith(FREQ, 's1');
    expect(events[1]).toEqual(['onEnded', { storyId: 's1', frequency: FREQ, queueLength: 1 }]);
    expect(events[2]).toEqual(['onAir', expect.objectContaining({ storyId: 's2' })]);
    expect(story.claimNext).toHaveBeenCalledTimes(2);
    // completeAir -> onEnded -> listener check -> claimNext, in that order.
    expect(story.completeAir.mock.invocationCallOrder[0]).toBeLessThan(
      radio.getListeners.mock.invocationCallOrder[1],
    );
    expect(radio.getListeners.mock.invocationCallOrder[1]).toBeLessThan(
      story.claimNext.mock.invocationCallOrder[1],
    );
  });

  describe('listCurrent', () => {
    const claimedOn = (frequency: number, storyId: string): ClaimResult => ({
      kind: 'story',
      story: { ...onAirStory(storyId), frequency },
      queueLength: 0,
    });

    it('returns [] when nothing is on air', () => {
      expect(service.listCurrent()).toEqual([]);
    });

    it('lists only on-air frequencies, sorted ascending, same payloads as getCurrent', async () => {
      const pending = deferred<ClaimResult>();
      story.claimNext.mockImplementation((frequency) => {
        if (frequency === 101.1) return Promise.resolve(claimedOn(101.1, 's-101'));
        if (frequency === 88.1) return Promise.resolve(claimedOn(88.1, 's-88'));
        if (frequency === 95.5) return pending.promise; // still claiming
        return Promise.resolve({ kind: 'empty' });
      });

      service.kick(101.1);
      service.kick(88.1);
      service.kick(95.5);
      service.kick(FREQ);
      await flush();

      const current = service.listCurrent();
      expect(current.map((payload) => payload.storyId)).toEqual(['s-88', 's-101']);
      expect(current[0]).toBe(service.getCurrent(88.1));
      expect(current[1]).toBe(service.getCurrent(101.1));

      pending.resolve({ kind: 'empty' });
      await flush();
    });

    it('drops a frequency once its story has ended', async () => {
      story.claimNext
        .mockResolvedValueOnce(claimed('s1', 0, 'hi'))
        .mockResolvedValue({ kind: 'empty' });
      service.kick(FREQ);
      await flush();
      expect(service.listCurrent()).toHaveLength(1);

      await advance(airDurationMs('hi', 1));
      expect(service.listCurrent()).toEqual([]);
    });
  });

  it('stays idle after an empty claim', async () => {
    service.kick(FREQ);
    await flush();

    expect(story.claimNext).toHaveBeenCalledTimes(1);
    expect(service.getCurrent(FREQ)).toBeNull();
    expect(jest.getTimerCount()).toBe(0);

    service.kick(FREQ);
    await flush();
    expect(story.claimNext).toHaveBeenCalledTimes(2);
  });

  it('retries a pending claim after retryAfterMs, ignoring kicks meanwhile', async () => {
    story.claimNext
      .mockResolvedValueOnce({ kind: 'pending', retryAfterMs: 1000 })
      .mockResolvedValueOnce(claimed('s1'));

    service.kick(FREQ);
    await flush();
    service.kick(FREQ);
    await advance(999);
    expect(story.claimNext).toHaveBeenCalledTimes(1);

    await advance(1);
    expect(story.claimNext).toHaveBeenCalledTimes(2);
    expect(service.getCurrent(FREQ)).toMatchObject({ storyId: 's1' });
  });

  it('retries 5 s after claimNext throws, rechecking listeners first', async () => {
    story.claimNext
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce(claimed('s1'));

    expect(() => service.kick(FREQ)).not.toThrow();
    await flush();
    expect(logError).toHaveBeenCalled();
    expect(service.getCurrent(FREQ)).toBeNull();

    service.kick(FREQ);
    await advance(4999);
    expect(story.claimNext).toHaveBeenCalledTimes(1);
    expect(radio.getListeners).toHaveBeenCalledTimes(1);

    await advance(1);
    expect(radio.getListeners).toHaveBeenCalledTimes(2);
    expect(story.claimNext).toHaveBeenCalledTimes(2);
    expect(service.getCurrent(FREQ)).toMatchObject({ storyId: 's1' });
  });

  it('retries 5 s after getListeners throws', async () => {
    radio.getListeners.mockRejectedValueOnce(new Error('redis down'));

    service.kick(FREQ);
    await flush();
    expect(story.claimNext).not.toHaveBeenCalled();

    await advance(5000);
    expect(story.claimNext).toHaveBeenCalledTimes(1);
  });

  it('retries completeAir for the same story without claiming the next', async () => {
    story.claimNext.mockResolvedValueOnce(claimed('s1')).mockResolvedValueOnce(claimed('s2'));
    story.completeAir
      .mockRejectedValueOnce(new Error('mongo down'))
      .mockResolvedValueOnce({ queueLength: 1 });
    const durationMs = airDurationMs('hello', 1);

    service.kick(FREQ);
    await flush();
    await advance(durationMs);

    expect(story.completeAir).toHaveBeenCalledTimes(1);
    expect(service.getCurrent(FREQ)).toBeNull();
    expect(events.map(([event]) => event)).toEqual(['onAir']);

    // A kick while retrying must not claim on top of the unfinished story.
    service.kick(FREQ);
    await advance(4999);
    expect(story.claimNext).toHaveBeenCalledTimes(1);
    expect(story.completeAir).toHaveBeenCalledTimes(1);

    await advance(1);
    expect(story.completeAir.mock.calls).toEqual([
      [FREQ, 's1'],
      [FREQ, 's1'],
    ]);
    expect(events[1]).toEqual(['onEnded', { storyId: 's1', frequency: FREQ, queueLength: 1 }]);
    expect(story.claimNext).toHaveBeenCalledTimes(2);
    expect(service.getCurrent(FREQ)).toMatchObject({ storyId: 's2' });
  });

  it('airs to the end when listeners drop to 0, then does not claim again', async () => {
    story.claimNext.mockResolvedValueOnce(claimed('s1', 2));

    service.kick(FREQ);
    await flush();
    listenerCount = 0;
    await advance(airDurationMs('hello', 1));

    expect(story.completeAir).toHaveBeenCalledWith(FREQ, 's1');
    expect(events.map(([event]) => event)).toEqual(['onAir', 'onEnded']);
    expect(story.claimNext).toHaveBeenCalledTimes(1);
    expect(service.getCurrent(FREQ)).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps notifying other listeners and scheduling when a listener throws', async () => {
    const other = jest.fn();
    service.subscribe({
      onAir: () => {
        throw new Error('listener broke');
      },
      onEnded: () => {
        throw new Error('listener broke');
      },
    });
    service.subscribe({ onAir: other, onEnded: other });
    story.claimNext.mockResolvedValueOnce(claimed('s1')).mockResolvedValueOnce(claimed('s2'));

    service.kick(FREQ);
    await flush();
    await advance(airDurationMs('hello', 1));

    expect(other).toHaveBeenCalledTimes(3); // onAir s1, onEnded s1, onAir s2
    expect(events.map(([event]) => event)).toEqual(['onAir', 'onEnded', 'onAir']);
    expect(service.getCurrent(FREQ)).toMatchObject({ storyId: 's2' });
  });

  it('stops notifying after unsubscribe (twice is a no-op)', async () => {
    const listener = { onAir: jest.fn(), onEnded: jest.fn() };
    const unsubscribe = service.subscribe(listener);
    unsubscribe();
    unsubscribe();
    story.claimNext.mockResolvedValueOnce(claimed('s1'));

    service.kick(FREQ);
    await flush();

    expect(listener.onAir).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
  });

  it('scales air time by BROADCAST_DURATION_SCALE read at construction', async () => {
    const saved = process.env.BROADCAST_DURATION_SCALE;
    process.env.BROADCAST_DURATION_SCALE = '0.05';
    try {
      service.onModuleDestroy();
      service = create();
    } finally {
      if (saved === undefined) delete process.env.BROADCAST_DURATION_SCALE;
      else process.env.BROADCAST_DURATION_SCALE = saved;
    }
    story.claimNext.mockResolvedValueOnce(claimed('s1'));

    service.kick(FREQ);
    await flush();

    expect(service.getCurrent(FREQ)?.durationMs).toBe(airDurationMs('hello', 0.05));
    await advance(airDurationMs('hello', 0.05));
    expect(story.completeAir).toHaveBeenCalledWith(FREQ, 's1');
  });

  describe('onModuleDestroy', () => {
    it('clears air and retry timers and ignores later kicks', async () => {
      story.claimNext.mockImplementation((frequency) =>
        Promise.resolve(
          frequency === FREQ ? claimed('s1') : { kind: 'pending' as const, retryAfterMs: 1000 },
        ),
      );
      service.kick(FREQ);
      service.kick(101.1);
      await flush();
      expect(jest.getTimerCount()).toBe(2);

      service.onModuleDestroy();

      expect(jest.getTimerCount()).toBe(0);
      expect(service.getCurrent(FREQ)).toBeNull();
      service.kick(88.1);
      await advance(60_000);
      expect(story.claimNext).toHaveBeenCalledTimes(2);
      expect(story.completeAir).not.toHaveBeenCalled();
    });

    it('does not schedule anything when an in-flight claim settles after destroy', async () => {
      const claim = deferred<ClaimResult>();
      story.claimNext.mockReturnValueOnce(claim.promise);
      service.kick(FREQ);
      await flush();

      service.onModuleDestroy();
      claim.resolve(claimed('s1'));
      await flush();

      expect(jest.getTimerCount()).toBe(0);
      expect(events).toEqual([]);
    });
  });

  describe('onApplicationBootstrap', () => {
    it('recovers, then kicks every reported frequency', async () => {
      story.recover.mockResolvedValue([FREQ, 101.1]);

      await service.onApplicationBootstrap();
      await flush();

      expect(story.recover).toHaveBeenCalledTimes(1);
      expect(story.claimNext.mock.calls).toEqual([[FREQ], [101.1]]);
      expect(story.recover.mock.invocationCallOrder[0]).toBeLessThan(
        story.claimNext.mock.invocationCallOrder[0],
      );
    });

    it('logs and keeps booting when recover throws', async () => {
      story.recover.mockRejectedValue(new Error('redis down'));

      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();

      expect(logError).toHaveBeenCalled();
      expect(story.claimNext).not.toHaveBeenCalled();
      // Later kicks still work.
      service.kick(FREQ);
      await flush();
      expect(story.claimNext).toHaveBeenCalledTimes(1);
    });
  });
});
