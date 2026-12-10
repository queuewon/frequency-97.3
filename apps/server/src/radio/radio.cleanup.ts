import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';
import { RADIO_KEY_PATTERNS } from './radio.domain';

// SCAN COUNT hint: keys examined per round trip. Each non-empty page is
// removed with one UNLINK, so this also bounds the UNLINK batch size (roughly).
export const PURGE_SCAN_COUNT = 500;

// Upper bound for the whole startup purge. ioredis retries a refused
// connection for about a minute before failing a command, so without this an
// unreachable Redis would leave the server hanging in bootstrap.
export const PURGE_TIMEOUT_MS = 10_000;

// Deletes every radio session key and listener set left over from a previous
// process.
//
// Premise (MVP): exactly one server instance, and Nest runs
// onApplicationBootstrap before the HTTP server listens and before the
// Socket.IO server accepts clients. So no socket is connected yet, and every
// radio:socket:* / radio:listeners:* key in Redis is stale. If we ever run
// several instances, this purge would wipe live sessions of the other
// instances and must be replaced (e.g. per-instance socket sets).
//
// There is no purge on shutdown on purpose: a crash or SIGKILL skips shutdown
// hooks, so the startup purge is needed anyway and is the single cleanup path.
@Injectable()
export class RadioStartupCleanup implements OnApplicationBootstrap {
  private readonly logger = new Logger(RadioStartupCleanup.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Fails the bootstrap (throws) if Redis errors or the purge does not finish
  // within PURGE_TIMEOUT_MS: every radio/story feature needs Redis, and serving
  // with stale listener sets would report wrong listener counts.
  async onApplicationBootstrap(): Promise<void> {
    const removed = await withTimeout(
      purgeRadioKeys(this.redis),
      PURGE_TIMEOUT_MS,
      `radio startup purge did not finish within ${PURGE_TIMEOUT_MS} ms (is Redis reachable?)`,
    );
    this.logger.log(`Removed ${removed} stale radio key(s) from a previous run`);
  }
}

// Walks each radio key pattern with SCAN (never KEYS, which blocks Redis) and
// UNLINKs every non-empty page. Returns how many keys UNLINK actually removed;
// a key SCAN reports twice is counted once because the second UNLINK misses it.
// Throws whatever the Redis client throws; keys removed before the error stay
// removed (the purge is idempotent, so a retry is safe).
export async function purgeRadioKeys(
  redis: Redis,
  count: number = PURGE_SCAN_COUNT,
): Promise<number> {
  let removed = 0;
  for (const pattern of RADIO_KEY_PATTERNS) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', count);
      if (keys.length > 0) removed += await redis.unlink(...keys);
      cursor = next;
    } while (cursor !== '0');
  }
  return removed;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
