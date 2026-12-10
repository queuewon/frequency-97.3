import { Module } from '@nestjs/common';
import { RadioStartupCleanup } from './radio.cleanup';
import { RadioService } from './radio.service';

@Module({
  // RadioStartupCleanup is internal: it only runs the startup purge hook.
  providers: [RadioService, RadioStartupCleanup],
  exports: [RadioService],
})
export class RadioModule {}
