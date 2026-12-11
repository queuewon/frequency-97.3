// A recording Socket.IO client. Event names and payload types come from
// @frequency/contracts only. With autoRetune it behaves like the web client's
// store: after every (re)connect it tunes again to the frequency it wants.
import {
  AnomalyEvent,
  BroadcastEvent,
  RadioEvent,
  StoryEvent,
  type AnomalyPayload,
  type BroadcastEndedPayload,
  type BroadcastOnAirPayload,
  type ClientToServerEvents,
  type RadioListenersPayload,
  type RadioTuneAck,
  type ServerToClientEvents,
  type StorySnapshotPayload,
  type StorySubmitAck,
  type StorySubmitPayload,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import { io, type Socket } from 'socket.io-client';
import { BASE_URL, now, sleep } from './harness.ts';

type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// Same as the web client (apps/client/src/store/socket-connection.ts ACK_TIMEOUT_MS).
export const ACK_TIMEOUT_MS = 5000;

export interface Rec<T = unknown> {
  t: number;
  event: string;
  payload: T;
}

export interface Timed<T> {
  ms: number;
  // null when no ack arrived within the timeout.
  ack: T | null;
  error: string | null;
}

export interface ClientOptions {
  reconnection?: boolean;
  autoRetune?: boolean;
}

export class LoadClient {
  readonly socket: AppSocket;
  readonly events: Rec[] = [];
  readonly name: string;
  wanted: number | null = null;
  connects = 0;
  // Time of each completed auto re-tune (ok ack) after a reconnect.
  readonly retunes: { t: number; ok: boolean; ms: number }[] = [];

  constructor(name: string, opts: ClientOptions = {}) {
    this.name = name;
    this.socket = io(BASE_URL, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: opts.reconnection ?? false,
      reconnectionDelay: 200,
      reconnectionDelayMax: 2000,
      timeout: 10_000,
    });
    const record = (event: string) => (payload: unknown) =>
      this.events.push({ t: now(), event, payload });
    this.socket.on(RadioEvent.Listeners, record(RadioEvent.Listeners));
    this.socket.on(StoryEvent.Submitted, record(StoryEvent.Submitted));
    this.socket.on(StoryEvent.Snapshot, record(StoryEvent.Snapshot));
    this.socket.on(BroadcastEvent.OnAir, record(BroadcastEvent.OnAir));
    this.socket.on(BroadcastEvent.Ended, record(BroadcastEvent.Ended));
    this.socket.on(AnomalyEvent.Anomaly, record(AnomalyEvent.Anomaly));
    this.socket.on('connect', () => {
      this.connects++;
      this.events.push({ t: now(), event: 'connect', payload: null });
      if (opts.autoRetune && this.connects > 1 && this.wanted !== null) {
        const f = this.wanted;
        void this.tune(f).then((r) =>
          this.retunes.push({ t: now(), ok: r.ack?.ok === true, ms: r.ms }),
        );
      }
    });
    this.socket.on('disconnect', (reason) =>
      this.events.push({ t: now(), event: 'disconnect', payload: reason }),
    );
  }

  waitConnected(timeoutMs = 10_000): Promise<number> {
    const t = now();
    if (this.socket.connected) return Promise.resolve(0);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: connect timeout`)), timeoutMs);
      this.socket.once('connect', () => {
        clearTimeout(timer);
        resolve(now() - t);
      });
      if (!this.socket.io.opts.reconnection) {
        this.socket.once('connect_error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      }
    });
  }

  async tune(frequency: number, timeoutMs = ACK_TIMEOUT_MS): Promise<Timed<RadioTuneAck>> {
    this.wanted = frequency;
    return timed<RadioTuneAck>(
      () =>
        this.socket
          .timeout(timeoutMs)
          .emitWithAck(RadioEvent.Tune, { frequency }) as Promise<RadioTuneAck>,
    );
  }

  async submit(
    payload: StorySubmitPayload,
    timeoutMs = ACK_TIMEOUT_MS,
  ): Promise<Timed<StorySubmitAck>> {
    return timed<StorySubmitAck>(
      () =>
        this.socket
          .timeout(timeoutMs)
          .emitWithAck(StoryEvent.Submit, payload) as Promise<StorySubmitAck>,
    );
  }

  of<T>(event: string): Rec<T>[] {
    return this.events.filter((e) => e.event === event) as Rec<T>[];
  }
  listeners() {
    return this.of<RadioListenersPayload>(RadioEvent.Listeners);
  }
  submitteds() {
    return this.of<StorySubmittedPayload>(StoryEvent.Submitted);
  }
  snapshots() {
    return this.of<StorySnapshotPayload>(StoryEvent.Snapshot);
  }
  onAirs() {
    return this.of<BroadcastOnAirPayload>(BroadcastEvent.OnAir);
  }
  endeds() {
    return this.of<BroadcastEndedPayload>(BroadcastEvent.Ended);
  }
  anomalies() {
    return this.of<AnomalyPayload>(AnomalyEvent.Anomaly);
  }

  close(): void {
    this.socket.removeAllListeners();
    this.socket.close();
  }
}

async function timed<T>(fn: () => Promise<T>): Promise<Timed<T>> {
  const t = now();
  try {
    const ack = await fn();
    return { ms: now() - t, ack, error: null };
  } catch (err) {
    return { ms: now() - t, ack: null, error: err instanceof Error ? err.message : String(err) };
  }
}

// Opens n clients in batches (so the generator does not open thousands of
// handshakes in one tick) and waits for each connect. Failed connects are kept
// with their error.
export async function openClients(
  n: number,
  prefix: string,
  opts: ClientOptions = {},
  batch = 100,
): Promise<{ clients: LoadClient[]; connectMs: number[]; failures: string[] }> {
  const clients: LoadClient[] = [];
  const connectMs: number[] = [];
  const failures: string[] = [];
  for (let i = 0; i < n; i += batch) {
    const group = Array.from({ length: Math.min(batch, n - i) }, (_, j) => {
      const c = new LoadClient(`${prefix}${i + j}`, opts);
      clients.push(c);
      return c.waitConnected().then(
        (ms) => connectMs.push(ms),
        (err: unknown) => failures.push(String(err)),
      );
    });
    await Promise.all(group);
    await sleep(5);
  }
  return { clients, connectMs, failures };
}

export function closeAll(clients: LoadClient[]): void {
  for (const c of clients) c.close();
}

let seq = 0;
export function requestId(tag: string): string {
  return `lt-${tag}-${process.pid}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
}
