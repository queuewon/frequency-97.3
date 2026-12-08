import { Module } from '@nestjs/common';
import { GatewayModule } from './gateway';
import { RadioModule } from './radio';
import { RedisModule } from './infra/redis';
import { StoryModule } from './story';

@Module({
  imports: [RedisModule, RadioModule, StoryModule, GatewayModule],
})
export class AppModule {}
