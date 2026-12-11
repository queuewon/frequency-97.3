import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  type StorySnapshotPayload,
  type StorySubmitAck,
  type StorySubmitPayload,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import { Model, Types } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import {
  type ClaimResult,
  classifyOrphan,
  frequencyFromOnAirKey,
  frequencyFromQueueKey,
  isDuplicateKeyError,
  ORPHAN_GRACE_MS,
  parseRecentEntry,
  PENDING_RETRY_AFTER_MS,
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
  //
  // A new story is also recorded in story:recent:<freq> (for story:snapshot)
  // after the insert and before this returns, i.e. before the gateway
  // broadcasts story:submitted. So a socket that joins the room too late for
  // that broadcast reads a snapshot that already contains the story; one that
  // gets both is fine because the client merges the snapshot by storyId.
  // That write is best effort: a failure is a warning and the submit still
  // succeeds (only late joiners miss the story in their recent list).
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

    const submitted = toSubmittedPayload(story);
    await this.tryRecordRecent(submitted);
    return { ack: { ok: true, data: toSubmitResult(story, false) }, submitted };
  }

  private async tryRecordRecent(submitted: StorySubmittedPayload): Promise<void> {
    try {
      await this.queue.pushRecent(submitted.frequency, JSON.stringify(submitted));
    } catch (err) {
      this.logger.warn(`recent list write for story ${submitted.storyId} failed: ${String(err)}`);
    }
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
  //
  // Failure behaviour: the loop runs LMOVE before the Mongo lookup, so when
  // findById (or any later Redis call) throws, that id is left in
  // story:onair:<freq>. It is not lost: recover() at the next start moves it
  // back to the queue head. Until then later claims skip over it.
  async claimNext(frequency: number): Promise<ClaimResult> {
    for (;;) {
      const storyId = await this.queue.claimHead(frequency);
      if (storyId === null) return { kind: 'empty' };

      const verdict = classifyOrphan(storyId, Date.now());
      if (verdict === 'invalid') {
        await this.drop(frequency, storyId, 'not an ObjectId');
        continue;
      }

      const doc = await this.stories.findById(storyId).lean<Story>().exec();
      if (!doc) {
        if (verdict === 'recent') {
          await this.queue.returnToQueueHead(frequency, storyId);
          return { kind: 'pending', retryAfterMs: PENDING_RETRY_AFTER_MS };
        }
        await this.drop(frequency, storyId, `no document after ${ORPHAN_GRACE_MS} ms`);
        continue;
      }
      if (doc.airedAt) {
        await this.drop(frequency, storyId, `already aired at ${doc.airedAt.toISOString()}`);
        continue;
      }

      const queueLength = await this.queue.queueLength(frequency);
      return { kind: 'story', story: toOnAirStory(storyId, doc), queueLength };
    }
  }

  // Mark a claimed story as aired: set airedAt in Mongo first, then remove the
  // id from story:onair:<freq>. Returns the frequency's current queue length
  // (0 or more). Idempotent for an id that is no longer in-flight.
  // Mongo/Redis errors are thrown; the id then stays in-flight (re-aired after
  // recover() unless airedAt was already written).
  //
  // The airedAt: null filter keeps the first airing time when called twice.
  // The in-flight LREM runs even when no document matched, so a missing
  // document cannot pin an id in the in-flight list.
  async completeAir(frequency: number, storyId: string): Promise<{ queueLength: number }> {
    await this.stories
      .updateOne({ _id: storyId, airedAt: null }, { $set: { airedAt: new Date() } })
      .exec();
    await this.queue.removeInFlight(frequency, storyId);
    return { queueLength: await this.queue.queueLength(frequency) };
  }

  // Startup recovery: for every story:onair:* list, move its ids back to the
  // head of the matching queue (keeping their original order), and return the
  // frequencies whose queue is non-empty afterwards (each once, any order;
  // [] when there is nothing to air). Called once before any claimNext.
  // Mongo/Redis errors are thrown.
  //
  // Keys are found with SCAN; a key storyOnAirKey would not build is skipped
  // with a warning. Whether a frequency is returned is decided by its queue
  // length after the restore, not by the key having been found.
  async recover(): Promise<number[]> {
    const frequencies: number[] = [];
    for (const key of await this.queue.scanInFlightKeys()) {
      const frequency = frequencyFromOnAirKey(key);
      if (frequency === null) {
        this.logger.warn(`recover: skipping unrecognized in-flight key ${key}`);
        continue;
      }
      const moved = await this.queue.restoreInFlight(frequency);
      if (moved > 0) {
        this.logger.log(`recover: returned ${moved} in-flight story id(s) to ${key}'s queue`);
      }
      if ((await this.queue.queueLength(frequency)) > 0) frequencies.push(frequency);
    }
    return frequencies;
  }

  // Read-only, for the admin snapshot (stage 8). Every frequency with at least
  // one queued story as { frequency, queueLength }, sorted by frequency
  // ascending ([] when every queue is empty). queueLength counts waiting ids
  // only: the in-flight (on-air) id is in story:onair:<freq>, not the queue.
  // The SCAN MATCH story:queue:* walk (to cursor 0) and the LLENs live in
  // StoryQueueService; keys frequencyFromQueueKey rejects are skipped, and
  // lists that empty out between SCAN and LLEN are left out. Not atomic across
  // frequencies. Throws on Redis errors.
  async listQueueLengths(): Promise<{ frequency: number; queueLength: number }[]> {
    const frequencies = (await this.queue.scanQueueKeys())
      .map((key) => frequencyFromQueueKey(key))
      .filter((frequency): frequency is number => frequency !== null);
    const lengths = await Promise.all(
      frequencies.map((frequency) => this.queue.queueLength(frequency)),
    );
    return frequencies
      .map((frequency, index) => ({ frequency, queueLength: lengths[index] }))
      .filter((entry) => entry.queueLength > 0)
      .sort((a, b) => a.frequency - b.frequency);
  }

  // For the story:snapshot sent to a socket on tune (stage 9). queueLength has
  // the same meaning as StorySubmittedPayload.queueLength (waiting ids only,
  // the on-air id excluded); recent is the frequency's last submissions,
  // newest first, at most STORY_RECENT_LIMIT, read from Redis (not Mongo, so a
  // Mongo outage does not slow tune). Throws on Redis errors; the caller
  // treats the snapshot as best effort.
  // Both values are read in one MULTI round trip. Entries that do not parse
  // as a story:submitted payload are skipped (so recent may hold fewer than
  // the stored entries).
  async getSnapshot(frequency: number): Promise<StorySnapshotPayload> {
    const { queueLength, recent } = await this.queue.readSnapshot(frequency);
    return {
      frequency,
      queueLength,
      recent: recent
        .map((raw) => parseRecentEntry(raw))
        .filter((entry): entry is StorySubmittedPayload => entry !== null),
    };
  }

  // Discard an id that can never air: warn, then take it out of the in-flight list.
  private async drop(frequency: number, storyId: string, reason: string): Promise<void> {
    this.logger.warn(`claimNext(${frequency}): dropping story ${storyId}: ${reason}`);
    await this.queue.removeInFlight(frequency, storyId);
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
