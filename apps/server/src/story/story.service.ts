import { Inject, Injectable } from '@nestjs/common';
import type {
  StorySubmitAck,
  StorySubmitPayload,
  StorySubmittedPayload,
} from '@frequency/contracts';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';

@Injectable()
export class StoryService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Validate, persist idempotently on clientRequestId, and append to the
  // frequency's queue. frequency comes from the server session (resolved by the
  // gateway), never from the client. submitted is the story:submitted broadcast
  // payload, present only when a new story entered the queue (null on duplicate
  // or validation failure).
  submit(
    frequency: number,
    payload: StorySubmitPayload,
  ): Promise<{ ack: StorySubmitAck; submitted: StorySubmittedPayload | null }> {
    void frequency;
    void payload;
    throw new Error('not implemented');
  }
}
