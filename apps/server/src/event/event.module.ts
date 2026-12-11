import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BroadcastModule } from '../broadcast';
import { MongoModule } from '../infra/mongo';
import { Anomaly, AnomalySchema } from './event.schema';
import { EventService } from './event.service';

// event depends on broadcast (getCurrent), never the other way around.
@Module({
  imports: [
    MongoModule,
    MongooseModule.forFeature([{ name: Anomaly.name, schema: AnomalySchema }]),
    BroadcastModule,
  ],
  providers: [EventService],
  exports: [EventService],
})
export class EventModule {}
