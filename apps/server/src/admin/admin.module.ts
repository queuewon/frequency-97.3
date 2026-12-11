import { Module } from '@nestjs/common';
import { BroadcastModule } from '../broadcast';
import { EventModule } from '../event';
import { RadioModule } from '../radio';
import { StoryModule } from '../story';
import { AdminController } from './admin.controller';
import { AdminTokenGuard } from './admin.guard';
import { AdminService } from './admin.service';

// Admin monitoring (stage 8): a REST snapshot polled by apps/client admin.html.
// Reads other modules only through their index.ts public API.
@Module({
  imports: [RadioModule, StoryModule, BroadcastModule, EventModule],
  controllers: [AdminController],
  providers: [AdminService, AdminTokenGuard],
})
export class AdminModule {}
