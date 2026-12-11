import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis, type RedisOptions } from 'ioredis';
import { positiveIntFromEnv } from '../env';
import { REDIS_CLIENT } from './redis.constants';

// Fail fast while Redis is down, so every request gets its failure well before
// the client's 5 s ack timeout (ioredis defaults made commands fail after ~73 s).
export const REDIS_COMMAND_TIMEOUT_MS_DEFAULT = 2000;
export const REDIS_CONNECT_TIMEOUT_MS = 2000;
export const REDIS_MAX_RETRIES_PER_REQUEST = 1;

// Client options (semantics checked against ioredis 6.1.1 sources):
// - lazyConnect: no socket until the first command. That command calls
//   connect() itself and waits in the offline queue until the connection is
//   ready, then is sent (redis.module.spec.ts checks this flow).
// - maxRetriesPerRequest: on every (n + 1)-th failed reconnect attempt the
//   offline and pending command queues are rejected with
//   MaxRetriesPerRequestError. With 1, every second attempt; with a refused
//   connection that is within a few hundred ms of the outage. The attempt
//   counter resets once the connection is ready again.
// - commandTimeout: per-command deadline, started when the command is issued
//   (time spent in the offline queue counts). On expiry the promise rejects
//   with a plain Error('Command timed out'); the command is not withdrawn: if
//   it was already written, Redis may still execute it (outcome unknown).
//   Covers the cases maxRetriesPerRequest does not: a hung connection, and
//   late in an outage when reconnect delays have grown to 5 s.
// - connectTimeout: how long one TCP connect attempt may take before it is
//   abandoned ('connect ETIMEDOUT' error event) and retried.
// retryStrategy is left at the default: reconnect forever, delay
// min(50 * 2^(n-1), 5000) ms + up to 200 ms jitter.
export function redisClientOptions(env: NodeJS.ProcessEnv = process.env): RedisOptions {
  return {
    lazyConnect: true,
    maxRetriesPerRequest: REDIS_MAX_RETRIES_PER_REQUEST,
    commandTimeout: positiveIntFromEnv(
      env.REDIS_COMMAND_TIMEOUT_MS,
      REDIS_COMMAND_TIMEOUT_MS_DEFAULT,
    ),
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
  };
}

// Connection errors can carry an empty message (e.g. AggregateError when
// localhost resolves to both ::1 and 127.0.0.1), so fall back to code/name.
function describeError(err: Error & { code?: string }): string {
  return err.message || err.code || err.name;
}

// Without an 'error' listener ioredis prints "[ioredis] Unhandled error event"
// with a stack trace on every retry. Log the message once per outage instead:
// the first error after a healthy connection (or at startup) is logged, repeats
// during retries are suppressed, and 'ready' re-arms it and logs the recovery.
export function attachRedisErrorLogging(client: Redis, logger: Logger): void {
  let failing = false;
  client.on('error', (err: Error) => {
    if (failing) return;
    failing = true;
    logger.error(
      `Redis connection error: ${describeError(err)} (further errors suppressed until reconnect)`,
    );
  });
  client.on('ready', () => {
    if (!failing) return;
    failing = false;
    logger.log('Redis connection restored');
  });
}

// Single Redis client shared by every module (radio, story, ...).
// lazyConnect: no connection is opened until the first command, so booting
// or compiling the module (e.g. in tests) does not require a running Redis.
// See redisClientOptions for the fail-fast timeouts.
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: () => {
        const client = new Redis(
          process.env.REDIS_URL ?? 'redis://localhost:6379',
          redisClientOptions(),
        );
        attachRedisErrorLogging(client, new Logger('Redis'));
        return client;
      },
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.redis.status === 'wait') {
      // Never connected: just mark it closed, nothing to flush.
      this.redis.disconnect();
      return;
    }
    await this.redis.quit();
  }
}
