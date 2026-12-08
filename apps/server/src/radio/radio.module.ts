import { Module } from '@nestjs/common';
import { RadioService } from './radio.service';

@Module({
  providers: [RadioService],
  exports: [RadioService],
})
export class RadioModule {}
