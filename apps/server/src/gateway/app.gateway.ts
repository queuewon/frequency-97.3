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
import { frequencyRoom, isFrequencyRoom } from './rooms';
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

  // After radio.tune succeeds there are two steps:
  // 1. state change (room move): must match Redis, so a failure is compensated
  //    by untune() and answered with INTERNAL;
  // 2. notification (radio:listeners): best effort; Redis and rooms are already
  //    consistent and the next broadcast corrects the count, so the ack stays ok.
  private async tune(client: AppSocket, requested: number): Promise<RadioTuneAck> {
    let result: Awaited<ReturnType<RadioService['tune']>>;
    try {
      result = await this.radio.tune(client.id, requested);
    } catch (err) {
      this.logger.error(`radio:tune failed for ${client.id}`, err);
      return INTERNAL_ERROR;
    }
    const { ack, previousFrequency } = result;
    if (!ack.ok) return ack;

    const frequency = ack.data.frequency;
    const left =
      previousFrequency !== null && previousFrequency !== frequency ? previousFrequency : null;

    try {
      if (left !== null) await client.leave(frequencyRoom(left));
      await client.join(frequencyRoom(frequency));
    } catch (err) {
      this.logger.error(`radio:tune room move failed for ${client.id}; untuning`, err);
      await this.untune(client, left);
      return INTERNAL_ERROR;
    }

    if (left !== null) await this.tryBroadcastListeners(left);
    // Joined above, so the tuning socket also receives the new count.
    await this.tryBroadcastListeners(frequency);
    return ack;
  }

  // Compensation for a failed room move: Redis says the new frequency while the
  // rooms may still say the old one (or neither). Rolling back with another
  // radio.tune cannot work when there was no previous frequency (radio reports
  // first tune and same-frequency re-tune both as null) and needs yet another
  // room move that may fail. Instead converge on "not tuned" on both sides:
  // radio.leave plus leaving every frequency room. The client gets INTERNAL and
  // must tune again; until then story:submit answers STORY_NOT_TUNED.
  // If radio.leave itself fails, the disconnect handler's leave cleans up later.
  private async untune(client: AppSocket, left: number | null): Promise<void> {
    const changed = new Set<number>();
    if (left !== null) changed.add(left);
    try {
      const untuned = await this.radio.leave(client.id);
      if (untuned !== null) changed.add(untuned);
    } catch (err) {
      this.logger.error(`untune: radio.leave failed for ${client.id}`, err);
    }
    await this.leaveFrequencyRooms(client);
    for (const frequency of changed) await this.tryBroadcastListeners(frequency);
  }

  private async leaveFrequencyRooms(client: AppSocket): Promise<void> {
    for (const room of [...client.rooms].filter(isFrequencyRoom)) {
      try {
        await client.leave(room);
      } catch (err) {
        this.logger.error(`untune: leaving ${room} failed for ${client.id}`, err);
      }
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

  // Notification only: a failed broadcast is logged and never fails the caller.
  private async tryBroadcastListeners(frequency: number): Promise<void> {
    try {
      await this.broadcastListeners(frequency);
    } catch (err) {
      this.logger.warn(
        `radio:listeners broadcast for ${frequencyRoom(frequency)} failed: ${String(err)}`,
      );
    }
  }

  private async broadcastListeners(frequency: number): Promise<void> {
    const listeners = await this.radio.getListeners(frequency);
    this.server.to(frequencyRoom(frequency)).emit(RadioEvent.Listeners, listeners);
  }
}
