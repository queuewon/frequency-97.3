// Socket.IO event maps: pass as generics to Server/Socket on both sides,
// e.g. Server<ClientToServerEvents, ServerToClientEvents> and Socket<ServerToClientEvents, ClientToServerEvents>.
import {
  BroadcastEvent,
  type BroadcastEndedPayload,
  type BroadcastOnAirPayload,
} from './broadcast.js';
import { AnomalyEvent, type AnomalyPayload, type RumorPayload } from './event.js';
import {
  RadioEvent,
  type RadioListenersPayload,
  type RadioTuneAck,
  type RadioTunePayload,
} from './radio.js';
import {
  StoryEvent,
  type StorySubmitAck,
  type StorySnapshotPayload,
  type StorySubmitPayload,
  type StorySubmittedPayload,
} from './story.js';

export interface ClientToServerEvents {
  [RadioEvent.Tune]: (payload: RadioTunePayload, ack: (res: RadioTuneAck) => void) => void;
  [StoryEvent.Submit]: (payload: StorySubmitPayload, ack: (res: StorySubmitAck) => void) => void;
}

export interface ServerToClientEvents {
  [RadioEvent.Listeners]: (payload: RadioListenersPayload) => void;
  [StoryEvent.Submitted]: (payload: StorySubmittedPayload) => void;
  [StoryEvent.Snapshot]: (payload: StorySnapshotPayload) => void;
  [BroadcastEvent.OnAir]: (payload: BroadcastOnAirPayload) => void;
  [BroadcastEvent.Ended]: (payload: BroadcastEndedPayload) => void;
  [AnomalyEvent.Anomaly]: (payload: AnomalyPayload) => void;
  [AnomalyEvent.Rumor]: (payload: RumorPayload) => void;
}
