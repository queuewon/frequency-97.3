import { Inject, Injectable } from '@nestjs/common';
import { STORY_RECENT_LIMIT } from '@frequency/contracts';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';
import {
  STORY_ONAIR_KEY_PATTERN,
  STORY_QUEUE_KEY_PATTERN,
  storyOnAirKey,
  storyQueueKey,
  storyRecentKey,
} from './story.domain';

// SCAN batch hint for startup recovery and the admin queue listing.
const SCAN_COUNT = 500;

// KEYS[1] in-flight list, KEYS[2] queue, ARGV[1] story id. Takes that one id
// out of the in-flight list (searching from the tail, where claimHead put it)
// and pushes it onto the queue head, atomically. Pushes nothing if the id is
// not in flight, so it can never duplicate an id. Returns the queue length,
// or -1 when the id was not in flight.
const RETURN_TO_QUEUE_HEAD = `
if redis.call('LREM', KEYS[1], -1, ARGV[1]) == 0 then return -1 end
return redis.call('LPUSH', KEYS[2], ARGV[1])
`;

// Per-frequency story lists in Redis. Every key comes from story.domain.ts:
// - story:queue:<freq>: FIFO of queued ids (RPUSH tail, claimed from the head).
// - story:onair:<freq>: in-flight ids, claimed but not yet marked aired.
// - story:recent:<freq>: last STORY_RECENT_LIMIT story:submitted payloads
//   (JSON strings), newest first.
// All methods throw Redis errors.
@Injectable()
export class StoryQueueService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Append to the tail; returns the 1-based position (= new queue length).
  enqueue(frequency: number, storyId: string): Promise<number> {
    return this.redis.rpush(storyQueueKey(frequency), storyId);
  }

  // Roll back an enqueue whose story was not persisted. No-op if the id is no
  // longer queued (e.g. already claimed).
  async remove(frequency: number, storyId: string): Promise<void> {
    await this.redis.lrem(storyQueueKey(frequency), 1, storyId);
  }

  // Atomically move the queue head to the tail of the in-flight list
  // (LMOVE queue onair LEFT RIGHT). Returns the id, or null when the queue is empty.
  async claimHead(frequency: number): Promise<string | null> {
    // ioredis types LMOVE as string, but Redis replies nil for an empty source.
    const id = (await this.redis.lmove(
      storyQueueKey(frequency),
      storyOnAirKey(frequency),
      'LEFT',
      'RIGHT',
    )) as string | null;
    return id ?? null;
  }

  // Drop one id from the in-flight list. No-op if it is not there.
  async removeInFlight(frequency: number, storyId: string): Promise<void> {
    await this.redis.lrem(storyOnAirKey(frequency), 1, storyId);
  }

  // Undo a claim: move this id from the in-flight list back to the queue head
  // (atomic, see RETURN_TO_QUEUE_HEAD). Returns false if it was not in flight.
  async returnToQueueHead(frequency: number, storyId: string): Promise<boolean> {
    const result = await this.redis.eval(
      RETURN_TO_QUEUE_HEAD,
      2,
      storyOnAirKey(frequency),
      storyQueueKey(frequency),
      storyId,
    );
    return result !== -1;
  }

  // Move every in-flight id back to the queue head, keeping their order: the
  // in-flight list [a, b, c] (a claimed first) becomes queue [a, b, c, ...].
  // Done as repeated LMOVE onair queue RIGHT LEFT (c, then b, then a), so each
  // id is in exactly one of the two lists at every moment, even if this stops
  // halfway. Returns how many ids were moved.
  async restoreInFlight(frequency: number): Promise<number> {
    const onAir = storyOnAirKey(frequency);
    const queue = storyQueueKey(frequency);
    let moved = 0;
    while (((await this.redis.lmove(onAir, queue, 'RIGHT', 'LEFT')) as string | null) !== null) {
      moved += 1;
    }
    return moved;
  }

  // Every in-flight list key (SCAN MATCH story:onair:* COUNT 500, all pages).
  // SCAN may return a key more than once, so the result is de-duplicated.
  scanInFlightKeys(): Promise<string[]> {
    return this.scanKeys(STORY_ONAIR_KEY_PATTERN);
  }

  // Every queue list key (SCAN MATCH story:queue:* COUNT 500, all pages,
  // de-duplicated). Read-only, for the admin snapshot.
  scanQueueKeys(): Promise<string[]> {
    return this.scanKeys(STORY_QUEUE_KEY_PATTERN);
  }

  // Current number of queued ids (LLEN; 0 for a missing key).
  queueLength(frequency: number): Promise<number> {
    return this.redis.llen(storyQueueKey(frequency));
  }

  // Record a newly submitted story's story:submitted payload (JSON) at the
  // head of the recent list and trim it to STORY_RECENT_LIMIT, in one MULTI so
  // the list never stays longer than the limit.
  async pushRecent(frequency: number, entry: string): Promise<void> {
    const key = storyRecentKey(frequency);
    await execMulti(
      this.redis
        .multi()
        .lpush(key, entry)
        .ltrim(key, 0, STORY_RECENT_LIMIT - 1),
    );
  }

  // Queue length (LLEN, waiting ids only) and the raw recent entries (newest
  // first, at most STORY_RECENT_LIMIT) in one MULTI round trip, so both values
  // come from the same moment. Entries are returned unparsed.
  async readSnapshot(frequency: number): Promise<{ queueLength: number; recent: string[] }> {
    const [queueLength, recent] = await execMulti(
      this.redis
        .multi()
        .llen(storyQueueKey(frequency))
        .lrange(storyRecentKey(frequency), 0, STORY_RECENT_LIMIT - 1),
    );
    return { queueLength: queueLength as number, recent: recent as string[] };
  }

  // Walks SCAN MATCH pattern until the cursor is back at 0 (never KEYS).
  private async scanKeys(pattern: string): Promise<string[]> {
    const keys = new Set<string>();
    let cursor = '0';
    do {
      const [next, batch] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT);
      for (const key of batch) keys.add(key);
      cursor = next;
    } while (cursor !== '0');
    return [...keys];
  }
}

type Multi = ReturnType<Redis['multi']>;

// Run a MULTI and return each command's reply. ioredis resolves exec() with
// [error, reply] pairs (null only when a WATCH aborted it), so a failed command
// would otherwise pass silently; throw it instead, like a single command would.
async function execMulti(multi: Multi): Promise<unknown[]> {
  const results = await multi.exec();
  if (results === null) throw new Error('Redis MULTI was aborted');
  return results.map(([err, reply]) => {
    if (err) throw err;
    return reply;
  });
}
