import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  type ClientToServerEvents,
  CommonErrorCode,
  RadioEvent,
  type RadioTuneAck,
  type ServerToClientEvents,
  StoryErrorCode,
  StoryEvent,
  type StorySubmitAck,
  type StorySubmitPayload,
  type WsError,
} from '@frequency/contracts';
import type { Server, Socket } from 'socket.io';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import { isRadioTunePayload, isStorySubmitPayload } from './payload-guards';
import { frequencyRoom } from './rooms';
import { SocketTaskQueue } from './socket-task-queue';

type AppServer = Server<ClientToServerEvents, ServerToClientEvents>;
type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

function fail<TCode extends string>(code: TCode, message: string) {
  return { ok: false as const, error: { code, message } satisfies WsError<TCode> };
}

const INTERNAL_ERROR = fail(CommonErrorCode.Internal, 'Internal server error');

@WebSocketGateway()
export class AppGateway implements OnGatewayDisconnect {
  private readonly logger = new Logger(AppGateway.name);
  // tune, submit and disconnect of one socket run one at a time in arrival order.
  private readonly queue = new SocketTaskQueue();

  @WebSocketServer()
  private readonly server!: AppServer;

  constructor(
    private readonly radio: RadioService,
    private readonly story: StoryService,
  ) {}

  // radio:tune — move the socket between frequency rooms and broadcast
  // radio:listeners to both the previous and the new room. Returns the ack.
  @SubscribeMessage(RadioEvent.Tune)
  async handleTune(
    @ConnectedSocket() client: AppSocket,
    @MessageBody() payload: unknown,
  ): Promise<RadioTuneAck> {
    if (!isRadioTunePayload(payload)) {
      return fail(CommonErrorCode.ValidationFailed, 'frequency must be a finite number');
    }
    return this.queue.run(client.id, () => this.tune(client, payload.frequency));
  }

  private async tune(client: AppSocket, requested: number): Promise<RadioTuneAck> {
    try {
      const { ack, previousFrequency } = await this.radio.tune(client.id, requested);
      if (!ack.ok) return ack;

      const frequency = ack.data.frequency;
      if (previousFrequency !== null && previousFrequency !== frequency) {
        await client.leave(frequencyRoom(previousFrequency));
        await this.broadcastListeners(previousFrequency);
      }
      // Join before broadcasting so the tuning socket also receives the new count.
      await client.join(frequencyRoom(frequency));
      await this.broadcastListeners(frequency);
      return ack;
    } catch (err) {
      this.logger.error(`radio:tune failed for ${client.id}`, err);
      return INTERNAL_ERROR;
    }
  }

  // story:submit — resolve the socket's frequency (NOT_TUNED if none), submit,
  // and broadcast story:submitted to that frequency room when a new story is queued.
  @SubscribeMessage(StoryEvent.Submit)
  async handleSubmit(
    @ConnectedSocket() client: AppSocket,
    @MessageBody() payload: unknown,
  ): Promise<StorySubmitAck> {
    if (!isStorySubmitPayload(payload)) {
      return fail(
        CommonErrorCode.ValidationFailed,
        'clientRequestId and content must be strings; nickname must be a string if present',
      );
    }
    return this.queue.run(client.id, () => this.submit(client, payload));
  }

  private async submit(client: AppSocket, payload: StorySubmitPayload): Promise<StorySubmitAck> {
    try {
      // The frequency always comes from the server session, never from the client.
      const frequency = await this.radio.getFrequency(client.id);
      if (frequency === null) {
        return fail(StoryErrorCode.NotTuned, 'Tune to a frequency before submitting a story');
      }

      const { ack, submitted } = await this.story.submit(frequency, payload);
      if (submitted) {
        this.server.to(frequencyRoom(submitted.frequency)).emit(StoryEvent.Submitted, submitted);
      }
      return ack;
    } catch (err) {
      this.logger.error(`story:submit failed for ${client.id}`, err);
      return INTERNAL_ERROR;
    }
  }

  // Leave the tuned frequency and broadcast its updated radio:listeners.
  // Socket.IO removes the socket from its rooms on disconnect by itself.
  // Queued behind the socket's in-flight tasks, so a late tune cannot re-add the
  // closed socket to the Redis listener set after this leave.
  handleDisconnect(client: AppSocket): Promise<void> {
    return this.queue.run(client.id, () => this.disconnect(client));
  }

  private async disconnect(client: AppSocket): Promise<void> {
    try {
      const frequency = await this.radio.leave(client.id);
      if (frequency !== null) await this.broadcastListeners(frequency);
    } catch (err) {
      this.logger.error(`disconnect cleanup failed for ${client.id}`, err);
    }
  }

  private async broadcastListeners(frequency: number): Promise<void> {
    const listeners = await this.radio.getListeners(frequency);
    this.server.to(frequencyRoom(frequency)).emit(RadioEvent.Listeners, listeners);
  }
}
