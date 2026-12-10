import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';
import { storyQueueKey } from './story.domain';

// Per-frequency FIFO of story ids in Redis (list at story:queue:<freq>).
@Injectable()
export class StoryQueueService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Append to the tail; returns the 1-based position (= new queue length).
  enqueue(frequency: number, storyId: string): Promise<number> {
    return this.redis.rpush(storyQueueKey(frequency), storyId);
  }

  // Roll back an enqueue whose story was not persisted.
  async remove(frequency: number, storyId: string): Promise<void> {
    await this.redis.lrem(storyQueueKey(frequency), 1, storyId);
  }
}
