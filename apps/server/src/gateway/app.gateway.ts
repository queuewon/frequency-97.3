import { Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  AnomalyEvent,
  BroadcastEvent,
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
import { BroadcastService } from '../broadcast';
import { EventService } from '../event';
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
export class AppGateway implements OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AppGateway.name);
  // tune, submit and disconnect of one socket run one at a time in arrival order.
  private readonly queue = new SocketTaskQueue();
  private unsubscribeBroadcast: (() => void) | null = null;
  private unsubscribeEvent: (() => void) | null = null;

  @WebSocketServer()
  private readonly server!: AppServer;

  constructor(
    private readonly radio: RadioService,
    private readonly story: StoryService,
    private readonly broadcast: BroadcastService,
    private readonly event: EventService,
  ) {}

  // Relay the broadcast scheduler's and the anomaly judge's events. Subscribed
  // here rather than in afterInit so it does not depend on the WS adapter
  // lifecycle; this.server is only read when an event fires.
  onModuleInit(): void {
    this.unsubscribeBroadcast = this.broadcast.subscribe({
      onAir: (payload) => {
        this.server.to(frequencyRoom(payload.frequency)).emit(BroadcastEvent.OnAir, payload);
      },
      onEnded: (payload) => {
        this.server.to(frequencyRoom(payload.frequency)).emit(BroadcastEvent.Ended, payload);
      },
    });
    this.unsubscribeEvent = this.event.subscribe({
      onAnomaly: (payload) => {
        this.server.to(frequencyRoom(payload.frequency)).emit(AnomalyEvent.Anomaly, payload);
      },
      // Every connected socket, tuned or not.
      onRumor: (payload) => {
        this.server.emit(AnomalyEvent.Rumor, payload);
      },
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeBroadcast?.();
    this.unsubscribeBroadcast = null;
    this.unsubscribeEvent?.();
    this.unsubscribeEvent = null;
  }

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
  // 2. notification (radio:listeners, the on-air story to this socket, kick,
  //    the running anomaly to this socket, the story snapshot to this socket):
  //    best effort; Redis and rooms are already consistent and the next
  //    broadcast corrects the count, so the ack stays ok. Order to this
  //    socket: radio:listeners, broadcast:onAir, event:anomaly,
  //    story:snapshot, then the ack.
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
    this.tryJoinBroadcast(client, frequency);
    await this.trySendActiveAnomaly(client, frequency);
    await this.trySendStorySnapshot(client, frequency);
    return ack;
  }

  // A socket that just tuned in (or re-tuned after a reconnect) gets the
  // frequency's queue length and recent submissions, which it would otherwise
  // only learn from the next story:submitted. Read after the room join, and
  // StoryService.submit writes the recent list before story:submitted is
  // broadcast, so a submission racing this tune reaches the socket through at
  // least one of the two (the client merges them by storyId). Best effort:
  // a failure is logged and the tune ack stays ok.
  private async trySendStorySnapshot(client: AppSocket, frequency: number): Promise<void> {
    try {
      const snapshot = await this.story.getSnapshot(frequency);
      client.emit(StoryEvent.Snapshot, snapshot);
    } catch (err) {
      this.logger.warn(`story:snapshot to ${client.id} failed: ${String(err)}`);
    }
  }

  // A socket that just tuned in gets the anomaly still running there (same
  // anomalyId and startedAt). It may also get the same anomaly from the room
  // broadcast; the client ignores duplicates by anomalyId. Best effort.
  private async trySendActiveAnomaly(client: AppSocket, frequency: number): Promise<void> {
    try {
      const active = await this.event.getActive(frequency);
      if (active) client.emit(AnomalyEvent.Anomaly, active);
    } catch (err) {
      this.logger.warn(`event:anomaly to ${client.id} failed: ${String(err)}`);
    }
  }

  // A socket that just tuned in gets the story on air (if any) so it can join
  // mid-broadcast; otherwise kick so a queued story starts now that there is a
  // listener. Best effort: failures are logged, the tune ack is unaffected.
  private tryJoinBroadcast(client: AppSocket, frequency: number): void {
    try {
      const current = this.broadcast.getCurrent(frequency);
      if (current) client.emit(BroadcastEvent.OnAir, current);
    } catch (err) {
      this.logger.warn(`broadcast:onAir to ${client.id} failed: ${String(err)}`);
    }
    this.tryKick(frequency);
  }

  // kick is fire-and-forget and should not throw; guarded anyway so a
  // scheduler bug can never fail a tune or submit ack.
  private tryKick(frequency: number): void {
    try {
      this.broadcast.kick(frequency);
    } catch (err) {
      this.logger.warn(`broadcast kick for ${frequencyRoom(frequency)} failed: ${String(err)}`);
    }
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
  // and broadcast story:submitted to that frequency room when a new story is
  // queued, then kick the broadcast scheduler for that frequency.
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
        this.tryKick(submitted.frequency);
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

  // Every path that changes a frequency's listeners (tune: left and new
  // frequency, untune, disconnect) ends here, so the anomaly judge hears the
  // same count that was broadcast.
  private async broadcastListeners(frequency: number): Promise<void> {
    const listeners = await this.radio.getListeners(frequency);
    this.server.to(frequencyRoom(frequency)).emit(RadioEvent.Listeners, listeners);
    this.tryNotifyEvent(listeners.frequency, listeners.count);
  }

  // notifyListeners is fire-and-forget and should not throw; guarded anyway so
  // the anomaly judge can never fail a tune ack or a radio:listeners broadcast.
  private tryNotifyEvent(frequency: number, count: number): void {
    try {
      this.event.notifyListeners(frequency, count);
    } catch (err) {
      this.logger.warn(
        `event notifyListeners for ${frequencyRoom(frequency)} failed: ${String(err)}`,
      );
    }
  }
}
