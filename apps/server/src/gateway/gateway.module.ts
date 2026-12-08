import { Module } from '@nestjs/common';
import { RadioModule } from '../radio';
import { StoryModule } from '../story';
import { AppGateway } from './app.gateway';

@Module({
  imports: [RadioModule, StoryModule],
  providers: [AppGateway],
})
export class GatewayModule {}
