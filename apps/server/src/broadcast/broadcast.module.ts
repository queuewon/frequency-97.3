import { Module } from '@nestjs/common';
import { RadioModule } from '../radio';
import { StoryModule } from '../story';
import { BroadcastService } from './broadcast.service';

@Module({
  imports: [StoryModule, RadioModule],
  providers: [BroadcastService],
  exports: [BroadcastService],
})
export class BroadcastModule {}
