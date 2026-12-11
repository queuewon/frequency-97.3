import { Test, type TestingModule } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import { AdminModule } from './admin';
import { AppModule } from './app.module';
import { EventService } from './event';
import { AppGateway } from './gateway/app.gateway';
import { REDIS_CLIENT } from './infra/redis';
import { RadioService } from './radio';
import { StoryService } from './story';

describe('AppModule', () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('wires radio, story, event and gateway providers', () => {
    expect(moduleRef.get(RadioService)).toBeInstanceOf(RadioService);
    expect(moduleRef.get(StoryService)).toBeInstanceOf(StoryService);
    expect(moduleRef.get(EventService)).toBeInstanceOf(EventService);
    expect(moduleRef.get(AppGateway)).toBeInstanceOf(AppGateway);
  });

  it('includes the admin module', () => {
    expect(moduleRef.get(AdminModule)).toBeInstanceOf(AdminModule);
  });

  it('does not open a Redis connection (lazyConnect)', () => {
    const redis = moduleRef.get<Redis>(REDIS_CLIENT);
    expect(redis.status).toBe('wait');
  });
});
