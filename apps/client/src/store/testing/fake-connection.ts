import type {
  RadioTuneAck,
  RadioTunePayload,
  StorySubmitAck,
  StorySubmitPayload,
} from '@frequency/contracts';
import type { RadioConnection, ServerEvent } from '../connection';

interface Call<TPayload, TAck> {
  payload: TPayload;
  resolve(ack: TAck): void;
  reject(error: Error): void;
}

function deferred<TPayload, TAck>(calls: Call<TPayload, TAck>[], payload: TPayload): Promise<TAck> {
  return new Promise<TAck>((resolve, reject) => calls.push({ payload, resolve, reject }));
}

// Test double: records requests and lets the test answer them (or time them
// out) in any order, and push server events / connection status by hand.
export class FakeConnection implements RadioConnection {
  readonly tuneCalls: Call<RadioTunePayload, RadioTuneAck>[] = [];
  readonly submitCalls: Call<StorySubmitPayload, StorySubmitAck>[] = [];
  private readonly eventHandlers = new Set<(event: ServerEvent) => void>();
  private readonly statusHandlers = new Set<(connected: boolean) => void>();

  tune(payload: RadioTunePayload): Promise<RadioTuneAck> {
    return deferred(this.tuneCalls, payload);
  }

  submit(payload: StorySubmitPayload): Promise<StorySubmitAck> {
    return deferred(this.submitCalls, payload);
  }

  onServerEvent(handler: (event: ServerEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onStatus(handler: (connected: boolean) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  emit(event: ServerEvent): void {
    for (const handler of this.eventHandlers) handler(event);
  }

  setConnected(connected: boolean): void {
    for (const handler of this.statusHandlers) handler(connected);
  }

  lastTune(): Call<RadioTunePayload, RadioTuneAck> {
    const call = this.tuneCalls.at(-1);
    if (!call) throw new Error('no tune call');
    return call;
  }

  lastSubmit(): Call<StorySubmitPayload, StorySubmitAck> {
    const call = this.submitCalls.at(-1);
    if (!call) throw new Error('no submit call');
    return call;
  }
}
