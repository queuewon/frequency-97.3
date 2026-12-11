import { type BeforeApplicationShutdown, Logger, Module } from '@nestjs/common';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { type Connection, ConnectionStates } from 'mongoose';
import { positiveIntFromEnv } from '../env';

const logger = new Logger('MongoModule');

// How long the driver waits for a usable server before an operation fails
// (driver default 30 s). Kept below the client's 5 s ack timeout so a Mongo
// outage turns into a failure response, not a hang. Also bounds the initial
// connect attempt. Env: MONGO_SERVER_SELECTION_TIMEOUT_MS.
export const MONGO_SERVER_SELECTION_TIMEOUT_MS_DEFAULT = 3000;

export function mongoServerSelectionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntFromEnv(
    env.MONGO_SERVER_SELECTION_TIMEOUT_MS,
    MONGO_SERVER_SELECTION_TIMEOUT_MS_DEFAULT,
  );
}

// Single MongoDB connection shared by the modules that persist data (story,
// event, later admin). Each of them imports MongoModule and declares its own
// MongooseModule.forFeature; Nest instantiates a static module once, so there
// is only one connection however many modules import it.
@Module({
  imports: [
    // lazyConnection: compiling the module does not wait for Mongo, so module
    // tests run without a database; queries buffer until the connection opens.
    MongooseModule.forRootAsync({
      useFactory: () => ({
        uri: process.env.MONGO_URI ?? 'mongodb://localhost:27017/frequency',
        lazyConnection: true,
        serverSelectionTimeoutMS: mongoServerSelectionTimeoutMs(),
        // Without a listener, a failed/aborted connect is rethrown as an
        // unhandled 'error' event. Log it; queries surface their own errors.
        onConnectionCreate: (connection: Connection) => {
          connection.on('error', (err: Error) => logger.warn(`MongoDB: ${err.message}`));
        },
      }),
    }),
  ],
  exports: [MongooseModule],
})
export class MongoModule implements BeforeApplicationShutdown {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  // Mongoose's close() on a still-connecting connection waits for open/error
  // (up to serverSelectionTimeoutMS), which stalls shutdown when Mongo is
  // unreachable. Abort the pending attempt first; MongooseModule's own
  // onApplicationShutdown then closes the connection normally.
  async beforeApplicationShutdown(): Promise<void> {
    if (this.connection.readyState === ConnectionStates.connecting) {
      await this.connection.getClient().close(true);
    }
  }
}
