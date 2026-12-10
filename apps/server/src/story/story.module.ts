import { type BeforeApplicationShutdown, Logger, Module } from '@nestjs/common';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { type Connection, ConnectionStates } from 'mongoose';
import { StoryQueueService } from './story-queue.service';
import { Story, StorySchema } from './story.schema';
import { StoryService } from './story.service';

const logger = new Logger('StoryModule');

@Module({
  imports: [
    // Mongo connection lives here (not in AppModule) while story is its only user.
    // lazyConnection: compiling the module does not wait for Mongo, so module
    // tests run without a database; queries buffer until the connection opens.
    MongooseModule.forRootAsync({
      useFactory: () => ({
        uri: process.env.MONGO_URI ?? 'mongodb://localhost:27017/frequency',
        lazyConnection: true,
        // Without a listener, a failed/aborted connect is rethrown as an
        // unhandled 'error' event. Log it; queries surface their own errors.
        onConnectionCreate: (connection: Connection) => {
          connection.on('error', (err: Error) => logger.warn(`MongoDB: ${err.message}`));
        },
      }),
    }),
    MongooseModule.forFeature([{ name: Story.name, schema: StorySchema }]),
  ],
  providers: [StoryService, StoryQueueService],
  exports: [StoryService],
})
export class StoryModule implements BeforeApplicationShutdown {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  // Mongoose's close() on a still-connecting connection waits for open/error
  // (up to serverSelectionTimeoutMS, 30s), which stalls shutdown when Mongo is
  // unreachable. Abort the pending attempt first; MongooseModule's own
  // onApplicationShutdown then closes the connection normally.
  async beforeApplicationShutdown(): Promise<void> {
    if (this.connection.readyState === ConnectionStates.connecting) {
      await this.connection.getClient().close(true);
    }
  }
}
