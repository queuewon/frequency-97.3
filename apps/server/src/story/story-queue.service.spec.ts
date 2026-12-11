import { Test } from '@nestjs/testing';
import { STORY_RECENT_LIMIT } from '@frequency/contracts';
import { REDIS_CLIENT } from '../infra/redis';
import { StoryQueueService } from './story-queue.service';

describe('StoryQueueService', () => {
  const redis = {
    rpush: jest.fn(),
    lrem: jest.fn(),
    lmove: jest.fn(),
    eval: jest.fn(),
    scan: jest.fn(),
    llen: jest.fn(),
    multi: jest.fn(),
  };
  let queue: StoryQueueService;

  beforeEach(async () => {
    jest.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [StoryQueueService, { provide: REDIS_CLIENT, useValue: redis }],
    }).compile();
    queue = moduleRef.get(StoryQueueService);
  });

  it('enqueue appends to the story:-prefixed frequency list and returns the length', async () => {
    redis.rpush.mockResolvedValue(4);
    await expect(queue.enqueue(97.3, 's1')).resolves.toBe(4);
    expect(redis.rpush).toHaveBeenCalledWith('story:queue:97.3', 's1');
  });

  it('remove deletes one occurrence of the id from the queue', async () => {
    redis.lrem.mockResolvedValue(1);
    await queue.remove(97.3, 's1');
    expect(redis.lrem).toHaveBeenCalledWith('story:queue:97.3', 1, 's1');
  });

  describe('claimHead', () => {
    it('moves the queue head to the tail of the in-flight list', async () => {
      redis.lmove.mockResolvedValue('s1');
      await expect(queue.claimHead(97.3)).resolves.toBe('s1');
      expect(redis.lmove).toHaveBeenCalledWith(
        'story:queue:97.3',
        'story:onair:97.3',
        'LEFT',
        'RIGHT',
      );
    });

    it('returns null when the queue is empty', async () => {
      redis.lmove.mockResolvedValue(null);
      await expect(queue.claimHead(100)).resolves.toBeNull();
      expect(redis.lmove).toHaveBeenCalledWith(
        'story:queue:100.0',
        'story:onair:100.0',
        'LEFT',
        'RIGHT',
      );
    });
  });

  it('removeInFlight deletes the id from the in-flight list', async () => {
    redis.lrem.mockResolvedValue(1);
    await queue.removeInFlight(97.3, 's1');
    expect(redis.lrem).toHaveBeenCalledWith('story:onair:97.3', 1, 's1');
  });

  describe('returnToQueueHead', () => {
    it('runs the atomic script with the in-flight list, then the queue, as keys', async () => {
      redis.eval.mockResolvedValue(3);
      await expect(queue.returnToQueueHead(97.3, 's1')).resolves.toBe(true);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining('LPUSH'),
        2,
        'story:onair:97.3',
        'story:queue:97.3',
        's1',
      );
    });

    it('returns false when the id was not in flight', async () => {
      redis.eval.mockResolvedValue(-1);
      await expect(queue.returnToQueueHead(97.3, 's1')).resolves.toBe(false);
    });
  });

  it('restoreInFlight moves tail-first to the queue head until the list is empty', async () => {
    // in-flight [a, b, c]: RIGHT pops c, b, a; each LPUSHed -> queue [a, b, c, ...]
    redis.lmove
      .mockResolvedValueOnce('c')
      .mockResolvedValueOnce('b')
      .mockResolvedValueOnce('a')
      .mockResolvedValueOnce(null);

    await expect(queue.restoreInFlight(97.3)).resolves.toBe(3);
    expect(redis.lmove).toHaveBeenCalledTimes(4);
    for (const call of redis.lmove.mock.calls) {
      expect(call).toEqual(['story:onair:97.3', 'story:queue:97.3', 'RIGHT', 'LEFT']);
    }
  });

  it('restoreInFlight keeps the in-flight order ahead of the queued ids (list model)', async () => {
    // Minimal in-memory model of LMOVE on Redis lists.
    const lists: Record<string, string[]> = {
      'story:onair:97.3': ['a', 'b', 'c'],
      'story:queue:97.3': ['x', 'y'],
    };
    redis.lmove.mockImplementation(
      (src: string, dst: string, from: 'LEFT' | 'RIGHT', to: 'LEFT' | 'RIGHT') => {
        const source = lists[src] ?? [];
        const id = from === 'LEFT' ? source.shift() : source.pop();
        if (id === undefined) return Promise.resolve(null);
        lists[dst] = lists[dst] ?? [];
        if (to === 'LEFT') lists[dst].unshift(id);
        else lists[dst].push(id);
        return Promise.resolve(id);
      },
    );

    await expect(queue.restoreInFlight(97.3)).resolves.toBe(3);
    expect(lists['story:queue:97.3']).toEqual(['a', 'b', 'c', 'x', 'y']);
    expect(lists['story:onair:97.3']).toEqual([]);
  });

  it('scanInFlightKeys follows the cursor with COUNT 500 and de-duplicates', async () => {
    redis.scan
      .mockResolvedValueOnce(['17', ['story:onair:97.3', 'story:onair:88.1']])
      .mockResolvedValueOnce(['0', ['story:onair:97.3', 'story:onair:101.1']]);

    await expect(queue.scanInFlightKeys()).resolves.toEqual([
      'story:onair:97.3',
      'story:onair:88.1',
      'story:onair:101.1',
    ]);
    expect(redis.scan).toHaveBeenNthCalledWith(1, '0', 'MATCH', 'story:onair:*', 'COUNT', 500);
    expect(redis.scan).toHaveBeenNthCalledWith(2, '17', 'MATCH', 'story:onair:*', 'COUNT', 500);
  });

  it('scanQueueKeys follows the cursor with COUNT 500 and de-duplicates', async () => {
    redis.scan
      .mockResolvedValueOnce(['9', ['story:queue:97.3']])
      .mockResolvedValueOnce(['4', []])
      .mockResolvedValueOnce(['0', ['story:queue:97.3', 'story:queue:88.1']]);

    await expect(queue.scanQueueKeys()).resolves.toEqual(['story:queue:97.3', 'story:queue:88.1']);
    expect(redis.scan).toHaveBeenCalledTimes(3);
    expect(redis.scan).toHaveBeenNthCalledWith(1, '0', 'MATCH', 'story:queue:*', 'COUNT', 500);
    expect(redis.scan).toHaveBeenNthCalledWith(2, '9', 'MATCH', 'story:queue:*', 'COUNT', 500);
    expect(redis.scan).toHaveBeenNthCalledWith(3, '4', 'MATCH', 'story:queue:*', 'COUNT', 500);
  });

  it('queueLength reads LLEN of the queue', async () => {
    redis.llen.mockResolvedValue(2);
    await expect(queue.queueLength(97.3)).resolves.toBe(2);
    expect(redis.llen).toHaveBeenCalledWith('story:queue:97.3');
  });

  describe('recent list', () => {
    // In-memory model of a MULTI over Redis lists: commands are queued and run
    // on exec(), which resolves with [error, reply] pairs like ioredis.
    let lists: Record<string, string[]>;
    let failCommand: string | null;
    const commandLog: unknown[][] = [];

    function fakeMulti() {
      const queued: [string, () => unknown][] = [];
      const multi = {
        lpush: (key: string, value: string) => {
          commandLog.push(['lpush', key, value]);
          queued.push(['lpush', () => (lists[key] = [value, ...(lists[key] ?? [])]).length]);
          return multi;
        },
        ltrim: (key: string, start: number, stop: number) => {
          commandLog.push(['ltrim', key, start, stop]);
          queued.push([
            'ltrim',
            () => {
              lists[key] = (lists[key] ?? []).slice(start, stop + 1);
              return 'OK';
            },
          ]);
          return multi;
        },
        llen: (key: string) => {
          commandLog.push(['llen', key]);
          queued.push(['llen', () => (lists[key] ?? []).length]);
          return multi;
        },
        lrange: (key: string, start: number, stop: number) => {
          commandLog.push(['lrange', key, start, stop]);
          queued.push(['lrange', () => (lists[key] ?? []).slice(start, stop + 1)]);
          return multi;
        },
        exec: () =>
          Promise.resolve(
            queued.map(([name, run]) =>
              name === failCommand ? [new Error(`${name} failed`), null] : [null, run()],
            ),
          ),
      };
      return multi;
    }

    beforeEach(() => {
      lists = {};
      failCommand = null;
      commandLog.length = 0;
      redis.multi.mockImplementation(fakeMulti);
    });

    it('pushRecent LPUSHes then LTRIMs to the limit in one MULTI', async () => {
      await queue.pushRecent(97.3, '{"storyId":"s1"}');

      expect(redis.multi).toHaveBeenCalledTimes(1);
      expect(commandLog).toEqual([
        ['lpush', 'story:recent:97.3', '{"storyId":"s1"}'],
        ['ltrim', 'story:recent:97.3', 0, STORY_RECENT_LIMIT - 1],
      ]);
      expect(lists['story:recent:97.3']).toEqual(['{"storyId":"s1"}']);
    });

    it('keeps only the newest STORY_RECENT_LIMIT entries, newest first', async () => {
      const total = STORY_RECENT_LIMIT + 2;
      for (let i = 1; i <= total; i += 1) await queue.pushRecent(97.3, `e${i}`);

      const expected = Array.from({ length: STORY_RECENT_LIMIT }, (_, i) => `e${total - i}`);
      expect(lists['story:recent:97.3']).toEqual(expected);
    });

    it('pushRecent throws when a command in the MULTI fails', async () => {
      failCommand = 'lpush';
      await expect(queue.pushRecent(97.3, 'e1')).rejects.toThrow('lpush failed');
    });

    it('pushRecent throws when the MULTI is aborted', async () => {
      redis.multi.mockImplementation(() => {
        const multi = { lpush: () => multi, ltrim: () => multi, exec: () => Promise.resolve(null) };
        return multi;
      });
      await expect(queue.pushRecent(97.3, 'e1')).rejects.toThrow('aborted');
    });

    it('readSnapshot reads LLEN of the queue and the recent range in one MULTI', async () => {
      lists['story:queue:97.3'] = ['a', 'b'];
      lists['story:recent:97.3'] = ['e3', 'e2', 'e1'];

      await expect(queue.readSnapshot(97.3)).resolves.toEqual({
        queueLength: 2,
        recent: ['e3', 'e2', 'e1'],
      });
      expect(redis.multi).toHaveBeenCalledTimes(1);
      expect(commandLog).toEqual([
        ['llen', 'story:queue:97.3'],
        ['lrange', 'story:recent:97.3', 0, STORY_RECENT_LIMIT - 1],
      ]);
    });

    it('readSnapshot returns 0 and [] for a frequency with no keys', async () => {
      await expect(queue.readSnapshot(100)).resolves.toEqual({ queueLength: 0, recent: [] });
      expect(commandLog).toEqual([
        ['llen', 'story:queue:100.0'],
        ['lrange', 'story:recent:100.0', 0, STORY_RECENT_LIMIT - 1],
      ]);
    });

    it('readSnapshot throws when a command in the MULTI fails', async () => {
      failCommand = 'lrange';
      await expect(queue.readSnapshot(97.3)).rejects.toThrow('lrange failed');
    });
  });
});
