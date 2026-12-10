import { Module } from '@nestjs/common';
import { BroadcastModule } from '../broadcast';
import { RadioModule } from '../radio';
import { StoryModule } from '../story';
import { AppGateway } from './app.gateway';

@Module({
  imports: [RadioModule, StoryModule, BroadcastModule],
  providers: [AppGateway],
})
export class GatewayModule {}
