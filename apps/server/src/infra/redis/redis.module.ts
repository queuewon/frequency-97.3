import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from './redis.constants';

// Single Redis client shared by every module (radio, story, ...).
// lazyConnect: no connection is opened until the first command, so booting
// or compiling the module (e.g. in tests) does not require a running Redis.
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true }),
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
