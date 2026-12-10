import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from './redis.constants';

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
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: () => {
        const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          lazyConnect: true,
        });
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
