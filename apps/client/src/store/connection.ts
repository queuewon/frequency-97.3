import type {
  AnomalyEvent,
  AnomalyPayload,
  BroadcastEndedPayload,
  BroadcastEvent,
  BroadcastOnAirPayload,
  RadioEvent,
  RadioListenersPayload,
  RadioTuneAck,
  RadioTunePayload,
  RumorPayload,
  StoryEvent,
  StorySubmitAck,
  StorySubmitPayload,
  StorySubmittedPayload,
} from '@frequency/contracts';

// A server → client event, tagged with its contract event name.
export type ServerEvent =
  | { type: typeof RadioEvent.Listeners; payload: RadioListenersPayload }
  | { type: typeof StoryEvent.Submitted; payload: StorySubmittedPayload }
  | { type: typeof BroadcastEvent.OnAir; payload: BroadcastOnAirPayload }
  | { type: typeof BroadcastEvent.Ended; payload: BroadcastEndedPayload }
  | { type: typeof AnomalyEvent.Anomaly; payload: AnomalyPayload }
  // The only event not tied to a frequency (sent to every connected socket).
  | { type: typeof AnomalyEvent.Rumor; payload: RumorPayload };

// The only surface the store needs from the transport. Kept small so tests can
// pass a fake instead of mocking socket.io-client.
export interface RadioConnection {
  // Resolves with the server ack; rejects when no ack arrives in time.
  tune(payload: RadioTunePayload): Promise<RadioTuneAck>;
  // Resolves with the server ack; rejects when no ack arrives in time.
  submit(payload: StorySubmitPayload): Promise<StorySubmitAck>;
  // Returns an unsubscribe function.
  onServerEvent(handler: (event: ServerEvent) => void): () => void;
  // Called with true on every (re)connect and false on every disconnect.
  // Returns an unsubscribe function.
  onStatus(handler: (connected: boolean) => void): () => void;
}
