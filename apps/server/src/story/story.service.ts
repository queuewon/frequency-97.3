import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type {
  StorySubmitAck,
  StorySubmitPayload,
  StorySubmittedPayload,
} from '@frequency/contracts';
import { Model, Types } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import {
  isDuplicateKeyError,
  type StoredStory,
  toSubmitResult,
  toSubmittedPayload,
  validateStorySubmission,
} from './story.domain';
import { Story } from './story.schema';

type SubmitOutcome = { ack: StorySubmitAck; submitted: StorySubmittedPayload | null };

@Injectable()
export class StoryService {
  constructor(
    @InjectModel(Story.name) private readonly stories: Model<Story>,
    private readonly queue: StoryQueueService,
  ) {}

  // Validate, persist idempotently on clientRequestId, and append to the
  // frequency's queue. frequency comes from the server session (resolved by the
  // gateway), never from the client. submitted is the story:submitted broadcast
  // payload, present only when a new story entered the queue (null on duplicate
  // or validation failure). Infrastructure errors (Mongo/Redis) are thrown.
  async submit(frequency: number, payload: StorySubmitPayload): Promise<SubmitOutcome> {
    const validation = validateStorySubmission(payload);
    if (!validation.ok) {
      return { ack: { ok: false, error: validation.error }, submitted: null };
    }
    const { clientRequestId, content, nickname } = validation.value;

    const existing = await this.findByRequestId(clientRequestId);
    if (existing) return duplicateOutcome(existing);

    // Enqueue first so the position can be stored with the document; the
    // enqueue is rolled back if the insert does not go through.
    const id = new Types.ObjectId();
    const storyId = id.toHexString();
    const queuePosition = await this.queue.enqueue(frequency, storyId);
    const story: StoredStory = {
      storyId,
      frequency,
      nickname,
      queuePosition,
      submittedAt: new Date(),
    };

    try {
      await this.stories.create({
        _id: id,
        clientRequestId,
        frequency,
        content,
        nickname,
        queuePosition,
        submittedAt: story.submittedAt,
      });
    } catch (err) {
      await this.queue.remove(frequency, storyId);
      // Lost a race against a concurrent submit with the same clientRequestId.
      if (isDuplicateKeyError(err)) {
        const winner = await this.findByRequestId(clientRequestId);
        if (winner) return duplicateOutcome(winner);
      }
      throw err;
    }

    return {
      ack: { ok: true, data: toSubmitResult(story, false) },
      submitted: toSubmittedPayload(story),
    };
  }

  private async findByRequestId(clientRequestId: string): Promise<StoredStory | null> {
    const doc = await this.stories
      .findOne({ clientRequestId })
      .lean<Story & { _id: Types.ObjectId }>()
      .exec();
    if (!doc) return null;
    return {
      storyId: doc._id.toHexString(),
      frequency: doc.frequency,
      nickname: doc.nickname,
      queuePosition: doc.queuePosition,
      submittedAt: doc.submittedAt,
    };
  }
}

function duplicateOutcome(story: StoredStory): SubmitOutcome {
  return { ack: { ok: true, data: toSubmitResult(story, true) }, submitted: null };
}
