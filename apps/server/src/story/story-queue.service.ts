import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';
import { storyQueueKey } from './story.domain';

// Per-frequency FIFO of story ids in Redis (list at story:queue:<freq>).
@Injectable()
export class StoryQueueService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Append to the tail; returns the 1-based position (= new queue length).
  // Redis errors are thrown.
  enqueue(frequency: number, storyId: string): Promise<number> {
    return this.redis.rpush(storyQueueKey(frequency), storyId);
  }

  // Remove and return the id at the head (LPOP); null when the queue is empty.
  // Redis errors are thrown.
  popFront(frequency: number): Promise<string | null> {
    return this.redis.lpop(storyQueueKey(frequency));
  }

  // Roll back an enqueue whose story was not persisted. No-op if the id is no
  // longer queued (e.g. already popped). Redis errors are thrown.
  async remove(frequency: number, storyId: string): Promise<void> {
    await this.redis.lrem(storyQueueKey(frequency), 1, storyId);
  }
}
