import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  type StorySubmitAck,
  type StorySubmitPayload,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import { Model, Types } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import {
  type ClaimResult,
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

  // ---- On-air delivery (at-least-once) ----------------------------------
  // A story moves story:queue:<freq> (head) -> story:onair:<freq> (in-flight
  // list) when claimed, and leaves the in-flight list only after airedAt is
  // written to Mongo. A crash between the two leaves the id in-flight with
  // airedAt set, so recover() puts it back and the next claimNext drops it.
  // Single-instance assumption: one server owns every queue (see PLAN.md).

  // Claim the story at the head of this frequency's queue for airing: LMOVE
  // the head id into the in-flight list, then load its Mongo document.
  // Returns:
  // - { kind: 'story', story, queueLength }: story is now in-flight;
  //   queueLength is what is left in the queue after the move (0 or more).
  //   The caller must call completeAir(frequency, story.storyId) when it ends.
  // - { kind: 'empty' }: nothing left to air on this frequency.
  // - { kind: 'pending', retryAfterMs }: the head id has no document yet but
  //   its ObjectId is under 10 s old (the submit is probably still inserting),
  //   so it was moved back to the queue head; call again after retryAfterMs.
  // Ids that cannot be aired are dropped (warning log) and the next head is
  // tried within the same call: not an ObjectId, an orphan older than 10 s
  // (crash leftover), or a document that already has airedAt.
  // Mongo/Redis errors are thrown; an id already moved stays in-flight and is
  // returned to the queue by the next recover().
  claimNext(frequency: number): Promise<ClaimResult> {
    void frequency;
    throw new Error('not implemented');
  }

  // Mark a claimed story as aired: set airedAt in Mongo first, then remove the
  // id from story:onair:<freq>. Returns the frequency's current queue length
  // (0 or more). Idempotent for an id that is no longer in-flight.
  // Mongo/Redis errors are thrown; the id then stays in-flight (re-aired after
  // recover() unless airedAt was already written).
  completeAir(frequency: number, storyId: string): Promise<{ queueLength: number }> {
    void frequency;
    void storyId;
    throw new Error('not implemented');
  }

  // Startup recovery: for every story:onair:* list, move its ids back to the
  // head of the matching queue (keeping their original order), and return the
  // frequencies whose queue is non-empty afterwards (each once, any order;
  // [] when there is nothing to air). Called once before any claimNext.
  // Mongo/Redis errors are thrown.
  recover(): Promise<number[]> {
    throw new Error('not implemented');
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
