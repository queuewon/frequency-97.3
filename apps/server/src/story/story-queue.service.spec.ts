import { Test } from '@nestjs/testing';
import { REDIS_CLIENT } from '../infra/redis';
import { StoryQueueService } from './story-queue.service';

describe('StoryQueueService', () => {
  const redis = { rpush: jest.fn(), lrem: jest.fn(), lpop: jest.fn() };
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

  it('remove deletes one occurrence of the id', async () => {
    redis.lrem.mockResolvedValue(1);
    await queue.remove(97.3, 's1');
    expect(redis.lrem).toHaveBeenCalledWith('story:queue:97.3', 1, 's1');
  });

  it('popFront takes the head id of the frequency list', async () => {
    redis.lpop.mockResolvedValue('s1');
    await expect(queue.popFront(97.3)).resolves.toBe('s1');
    expect(redis.lpop).toHaveBeenCalledWith('story:queue:97.3');
  });

  it('popFront returns null when the queue is empty', async () => {
    redis.lpop.mockResolvedValue(null);
    await expect(queue.popFront(100)).resolves.toBeNull();
    expect(redis.lpop).toHaveBeenCalledWith('story:queue:100.0');
  });
});
