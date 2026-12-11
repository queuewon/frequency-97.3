import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { AnomalyKind } from '@frequency/contracts';
import type { HydratedDocument } from 'mongoose';

// History of fired anomalies (AnomalyRecord in contracts), read by the admin
// screen through EventService.listRecent. Written after the anomaly is
// broadcast; a failed write only loses the history entry.
@Schema({ collection: 'anomalies', versionKey: false })
export class Anomaly {
  @Prop({ type: String, required: true, unique: true })
  anomalyId!: string;

  // MHz, one decimal place.
  @Prop({ type: Number, required: true })
  frequency!: number;

  @Prop({ type: String, required: true })
  kind!: AnomalyKind;

  @Prop({ type: String, required: true })
  ruleId!: string;

  // null for kinds without a message (STATIC, SILENCE).
  @Prop({ type: String, default: null })
  message!: string | null;

  // REVERSED only: the on-air story that was reversed; null otherwise.
  @Prop({ type: String, default: null })
  storyId!: string | null;

  // true when an event:rumor was sent for this anomaly.
  @Prop({ type: Boolean, required: true })
  rumorSent!: boolean;

  @Prop({ type: Date, required: true })
  startedAt!: Date;

  // Scaled duration in milliseconds.
  @Prop({ type: Number, required: true })
  durationMs!: number;

  // Listener count on the frequency when the rule fired.
  @Prop({ type: Number, required: true })
  listenerCount!: number;
}

export type AnomalyDocument = HydratedDocument<Anomaly>;
export const AnomalySchema = SchemaFactory.createForClass(Anomaly);
AnomalySchema.index({ startedAt: -1 });
