import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  formatFrequency,
  type StorySubmitAck,
  type StorySubmitPayload,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import { Model, Types } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import {
  isDuplicateKeyError,
  type OnAirStory,
  type StoredStory,
  toOnAirStory,
  toSubmitResult,
  toSubmittedPayload,
  validateStorySubmission,
} from './story.domain';
import { Story } from './story.schema';

type SubmitOutcome = { ack: StorySubmitAck; submitted: StorySubmittedPayload | null };

@Injectable()
export class StoryService {
  private readonly logger = new Logger(StoryService.name);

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

  // Take the next story to air on this frequency: pops ids from the head of
  // its queue until one has a Mongo document, and returns that story.
  // Returns null when the queue is empty (or holds only orphaned ids).
  // An id without a document (the process died between enqueue and insert) is
  // logged and dropped. Mongo/Redis errors are thrown.
  // Delivery is at-most-once: the id is popped before the read, so a crash or
  // a thrown Mongo error after LPOP loses that story.
  async takeNext(frequency: number): Promise<OnAirStory | null> {
    for (;;) {
      const storyId = await this.queue.popFront(frequency);
      if (storyId === null) return null;

      const doc = Types.ObjectId.isValid(storyId)
        ? await this.stories.findById(storyId).lean<Story>().exec()
        : null;
      if (doc) return toOnAirStory(storyId, doc);

      this.logger.warn(
        `Dropped queued story ${storyId} on ${formatFrequency(frequency)}: no document in MongoDB`,
      );
    }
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
