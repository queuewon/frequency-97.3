import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { HydratedDocument } from 'mongoose';

// One submitted story. queuePosition/submittedAt are stored so a duplicate
// clientRequestId can return exactly the original result.
@Schema({ collection: 'stories', versionKey: false })
export class Story {
  // Idempotency key from the client; the unique index makes concurrent
  // resubmits collapse to one document (E11000 on the loser).
  @Prop({ type: String, required: true, unique: true })
  clientRequestId!: string;

  @Prop({ type: Number, required: true, index: true })
  frequency!: number;

  @Prop({ type: String, required: true })
  content!: string;

  @Prop({ type: String, default: null })
  nickname!: string | null;

  // 1-based position in the frequency's queue at submit time.
  @Prop({ type: Number, required: true })
  queuePosition!: number;

  @Prop({ type: Date, required: true })
  submittedAt!: Date;

  // Set by StoryService.completeAir when the story finished airing; null until
  // then. Documents written before this field existed read it as undefined,
  // which is treated the same as null.
  @Prop({ type: Date, default: null })
  airedAt!: Date | null;
}

export type StoryDocument = HydratedDocument<Story>;
export const StorySchema = SchemaFactory.createForClass(Story);
