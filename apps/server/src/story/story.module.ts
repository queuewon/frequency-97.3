import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { MongoModule } from '../infra/mongo';
import { StoryQueueService } from './story-queue.service';
import { Story, StorySchema } from './story.schema';
import { StoryService } from './story.service';

@Module({
  imports: [MongoModule, MongooseModule.forFeature([{ name: Story.name, schema: StorySchema }])],
  providers: [StoryService, StoryQueueService],
  exports: [StoryService],
})
export class StoryModule {}
