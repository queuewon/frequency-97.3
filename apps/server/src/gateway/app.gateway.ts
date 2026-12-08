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
  RadioEvent,
  type RadioTuneAck,
  type RadioTunePayload,
  type ServerToClientEvents,
  StoryEvent,
  type StorySubmitAck,
  type StorySubmitPayload,
} from '@frequency/contracts';
import type { Server, Socket } from 'socket.io';
import { RadioService } from '../radio';
import { StoryService } from '../story';

type AppServer = Server<ClientToServerEvents, ServerToClientEvents>;
type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

@WebSocketGateway()
export class AppGateway implements OnGatewayDisconnect {
  @WebSocketServer()
  private readonly server!: AppServer;

  constructor(
    private readonly radio: RadioService,
    private readonly story: StoryService,
  ) {}

  // radio:tune — move the socket between frequency rooms and broadcast
  // radio:listeners to both the previous and the new room. Returns the ack.
  @SubscribeMessage(RadioEvent.Tune)
  handleTune(
    @ConnectedSocket() client: AppSocket,
    @MessageBody() payload: RadioTunePayload,
  ): Promise<RadioTuneAck> {
    void client;
    void payload;
    throw new Error('not implemented');
  }

  // story:submit — resolve the socket's frequency (NOT_TUNED if none), submit,
  // and broadcast story:submitted to that frequency room when a new story is queued.
  @SubscribeMessage(StoryEvent.Submit)
  handleSubmit(
    @ConnectedSocket() client: AppSocket,
    @MessageBody() payload: StorySubmitPayload,
  ): Promise<StorySubmitAck> {
    void client;
    void payload;
    throw new Error('not implemented');
  }

  // Leave the tuned frequency and broadcast its updated radio:listeners.
  handleDisconnect(client: AppSocket): Promise<void> {
    void client;
    throw new Error('not implemented');
  }
}
