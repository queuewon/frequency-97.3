import { Test } from '@nestjs/testing';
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
});
