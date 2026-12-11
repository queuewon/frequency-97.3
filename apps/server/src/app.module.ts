import { Module } from '@nestjs/common';
import { BroadcastModule } from './broadcast';
import { EventModule } from './event';
import { GatewayModule } from './gateway';
import { RadioModule } from './radio';
import { RedisModule } from './infra/redis';
import { StoryModule } from './story';

@Module({
  imports: [RedisModule, RadioModule, StoryModule, BroadcastModule, EventModule, GatewayModule],
})
export class AppModule {}
