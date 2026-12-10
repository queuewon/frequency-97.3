import { Module } from '@nestjs/common';
import { BroadcastModule } from './broadcast';
import { GatewayModule } from './gateway';
import { RadioModule } from './radio';
import { RedisModule } from './infra/redis';
import { StoryModule } from './story';

@Module({
  imports: [RedisModule, RadioModule, StoryModule, BroadcastModule, GatewayModule],
})
export class AppModule {}
