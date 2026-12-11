// Integration-check helpers (not committed). Talks to a real server on PORT 3999,
// Redis db 15 and Mongo database frequency_itest only.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { MongoClient, ObjectId } from 'mongodb';
import { io, type Socket } from 'socket.io-client';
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
  type RumorPayload,
  type ServerToClientEvents,
  type StorySnapshotPayload,
  type StorySubmitAck,
  type StorySubmitPayload,
  type StorySubmittedPayload,
} from '../../packages/contracts/dist/index.js';

export { AnomalyEvent, BroadcastEvent, RadioEvent, StoryEvent, ObjectId };
export type {
  AnomalyPayload,
  BroadcastOnAirPayload,
  BroadcastEndedPayload,
  RumorPayload,
  StorySnapshotPayload,
  StorySubmittedPayload,
};

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
export const LOG_FILE = join(HERE, 'logs', 'server.log');
mkdirSync(join(HERE, 'logs'), { recursive: true });

export const PORT = 3999;
export const REDIS_URL = 'redis://localhost:6379/15';
export const MONGO_URI = 'mongodb://localhost:27017/frequency_itest';
const MONGO_DB = 'frequency_itest';
export const SCALE = 0.05;
export const EVENT_TIME_SCALE = 0.1;
export const EVENT_TICK_MS = 500;
// Every itest server runs with the admin API on (stage 8); item 22 also starts one without it.
export const ADMIN_TOKEN = 'itest-admin';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const t0 = Date.now();
export const now = () => Date.now();

export function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

export function mark(label: string): void {
  appendFileSync(LOG_FILE, `\n=== ${label} @ ${new Date().toISOString()} ===\n`);
  log(`--- ${label}`);
}

export function expectedDuration(content: string): number {
  return Math.round(Math.min(8000 + 80 * content.length, 45000) * SCALE);
}

// ---- Redis / Mongo (guarded to db15 / frequency_itest) ----
export const redis = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });

export async function assertRedisDb15(): Promise<void> {
  const info = await redis.client('INFO');
  if (!/\bdb=15\b/.test(String(info))) throw new Error(`not on db15: ${String(info)}`);
}

let mongoClient: MongoClient | null = null;
export async function mongo() {
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    await mongoClient.connect();
  }
  const db = mongoClient.db(MONGO_DB);
  if (db.databaseName !== 'frequency_itest') throw new Error('wrong mongo db');
  return db;
}

export async function resetStores(): Promise<void> {
  await assertRedisDb15();
  await redis.flushdb();
  const db = await mongo();
  await db.dropDatabase();
  log('reset: db15 FLUSHDB, frequency_itest dropDatabase');
}

export async function closeStores(): Promise<void> {
  redis.disconnect();
  if (mongoClient) await mongoClient.close();
  mongoClient = null;
}

export const qKey = (f: string) => `story:queue:${f}`;
export const oKey = (f: string) => `story:onair:${f}`;

export async function lists(f = '97.3') {
  const [queue, onair] = await Promise.all([
    redis.lrange(qKey(f), 0, -1),
    redis.lrange(oKey(f), 0, -1),
  ]);
  return { queue, onair };
}

export async function getDoc(storyId: string) {
  const db = await mongo();
  return db.collection('stories').findOne({ _id: new ObjectId(storyId) });
}

export function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', ...args], { cwd: ROOT, encoding: 'utf8' });
}

// ---- Server process ----
let server: ChildProcess | null = null;

// startServer returns only once the server really accepts Socket.IO clients.
// The "successfully started" log alone was not enough: stage 8 item 32 saw
// first connections fail 2 ms after it. Deadline for log + first connect.
export const START_DEADLINE_MS = 15000;
const START_PROBE_INTERVAL_MS = 100;
const START_LOG_TAIL_LINES = 20;

export async function startServer(
  label = 'start',
  // A value of undefined removes that variable (e.g. { ADMIN_TOKEN: undefined }).
  envOverride: Record<string, string | undefined> = {},
): Promise<number> {
  if (server) throw new Error('server already running');
  const begin = now();
  const deadline = begin + START_DEADLINE_MS;
  appendFileSync(LOG_FILE, `\n--- server ${label} @ ${new Date().toISOString()} ---\n`);
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: String(PORT),
    REDIS_URL,
    MONGO_URI,
    BROADCAST_DURATION_SCALE: String(SCALE),
    EVENT_TIME_SCALE: String(EVENT_TIME_SCALE),
    EVENT_TICK_MS: String(EVENT_TICK_MS),
    ADMIN_TOKEN,
    NO_COLOR: '1',
    ...envOverride,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const child = spawn('node', [join(ROOT, 'apps/server/dist/main.js')], {
    cwd: join(ROOT, 'apps/server'),
    env: env as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server = child;
  // Last lines of this server's output, for the failure message.
  const tail: string[] = [];
  let buffer = '';
  const started = new Promise<void>((resolve) => {
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      const stamp = new Date().toISOString();
      const lines = text.split('\n').filter((l) => l.length > 0);
      appendFileSync(LOG_FILE, lines.map((l) => `${stamp} | ${l}\n`).join(''));
      tail.push(...lines);
      tail.splice(0, Math.max(0, tail.length - START_LOG_TAIL_LINES));
      buffer += text;
      if (buffer.includes('successfully started')) resolve();
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
  });
  const exited = new Promise<never>((_, reject) => {
    child.once('exit', (code, signal) => {
      appendFileSync(LOG_FILE, `--- server exited code=${code} signal=${signal} ---\n`);
      if (server === child) server = null;
      reject(new Error(`server exited early (${code}/${signal})`));
    });
  });
  exited.catch(() => {});

  try {
    await untilDeadline(Promise.race([started, exited]), deadline, 'no "successfully started" log');
    const logMs = now() - begin;
    await untilDeadline(waitForSocketConnect(deadline, exited), deadline, 'no Socket.IO connect');
    log(`server started pid=${child.pid} (log ${logMs} ms, first connect ${now() - begin} ms)`);
    return child.pid!;
  } catch (err) {
    await stopChild(child);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `server ${label} not ready within ${START_DEADLINE_MS} ms: ${reason}\n` +
        `--- last ${tail.length} server log lines ---\n${tail.join('\n')}`,
    );
  }
}

// Rejects with `what` once the deadline passes (the timer is always cleared).
async function untilDeadline<T>(promise: Promise<T>, deadline: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), Math.max(0, deadline - now()));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Connects probe sockets until one gets 'connect', retrying every
// START_PROBE_INTERVAL_MS. Every probe socket is closed whatever happens.
// Rejects if the server exits; the caller enforces the deadline.
async function waitForSocketConnect(deadline: number, exited: Promise<never>): Promise<void> {
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('timeout: no Socket.IO connect');
    if (await Promise.race([probeSocket(Math.min(remaining, 2000)), exited])) return;
    await sleep(START_PROBE_INTERVAL_MS);
  }
}

// One connection attempt: true on 'connect', false on 'connect_error' or after
// timeoutMs. The socket is closed in every case. It never tunes, so the
// server's disconnect cleanup has nothing to remove.
function probeSocket(timeoutMs: number): Promise<boolean> {
  const socket = io(`http://localhost:${PORT}`, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    timeout: timeoutMs,
  });
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(ok: boolean) {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.close();
      resolve(ok);
    }
    socket.once('connect', () => finish(true));
    socket.once('connect_error', () => finish(false));
  });
}

// Kills a server that failed to start (SIGKILL: it may be stuck in bootstrap)
// and waits for it to exit.
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGKILL');
    await gone;
  }
  if (server === child) server = null;
}

export async function killServer(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  const child = server;
  if (!child) return;
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  child.kill(signal);
  await exited;
  server = null;
  log(`server stopped (${signal})`);
}

export function serverLogSince(marker: string): string[] {
  const text = execFileSync('cat', [LOG_FILE], { encoding: 'utf8' });
  const idx = text.lastIndexOf(marker);
  return text.slice(idx === -1 ? 0 : idx).split('\n');
}

// ---- Socket client with event recording ----
type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface Rec {
  t: number;
  // Global arrival order across all clients (events and acks).
  seq: number;
  event: string;
  payload: unknown;
}
let arrival = 0;
export const nextSeq = () => ++arrival;

export class Client {
  readonly socket: AppSocket;
  readonly events: Rec[] = [];

  readonly name: string;

  constructor(name: string) {
    this.name = name;
    this.socket = io(`http://localhost:${PORT}`, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    const record = (event: string) => (payload: unknown) => {
      this.events.push({ t: now(), seq: nextSeq(), event, payload });
    };
    this.socket.on(BroadcastEvent.OnAir, record(BroadcastEvent.OnAir));
    this.socket.on(BroadcastEvent.Ended, record(BroadcastEvent.Ended));
    this.socket.on(StoryEvent.Submitted, record(StoryEvent.Submitted));
    this.socket.on(StoryEvent.Snapshot, record(StoryEvent.Snapshot));
    this.socket.on(RadioEvent.Listeners, record(RadioEvent.Listeners));
    this.socket.on(AnomalyEvent.Anomaly, record(AnomalyEvent.Anomaly));
    this.socket.on(AnomalyEvent.Rumor, record(AnomalyEvent.Rumor));
  }

  connected(): Promise<void> {
    if (this.socket.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.socket.once('connect', () => resolve());
      this.socket.once('connect_error', reject);
    });
  }

  tune(frequency: number): Promise<RadioTuneAck> {
    return this.socket.timeout(5000).emitWithAck(RadioEvent.Tune, { frequency });
  }

  // tune plus the arrival time/seq of its ack (to order it against events).
  async tuneTimed(frequency: number): Promise<{ ack: RadioTuneAck; t: number; seq: number }> {
    const ack = await this.tune(frequency);
    return { ack, t: now(), seq: nextSeq() };
  }

  anomalies() {
    return this.of<AnomalyPayload>(AnomalyEvent.Anomaly);
  }
  rumors() {
    return this.of<RumorPayload>(AnomalyEvent.Rumor);
  }

  submit(payload: StorySubmitPayload): Promise<StorySubmitAck> {
    return this.socket.timeout(15000).emitWithAck(StoryEvent.Submit, payload);
  }

  of<T>(event: string): (Rec & { payload: T })[] {
    return this.events.filter((e) => e.event === event) as (Rec & { payload: T })[];
  }

  onAirs() {
    return this.of<BroadcastOnAirPayload>(BroadcastEvent.OnAir);
  }
  endeds() {
    return this.of<BroadcastEndedPayload>(BroadcastEvent.Ended);
  }
  submitteds() {
    return this.of<StorySubmittedPayload>(StoryEvent.Submitted);
  }
  snapshots() {
    return this.of<StorySnapshotPayload>(StoryEvent.Snapshot);
  }
  listeners() {
    return this.of<RadioListenersPayload>(RadioEvent.Listeners);
  }
  broadcastEvents() {
    return this.events.filter((e) => e.event.startsWith('broadcast:'));
  }

  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const end = now() + timeoutMs;
    while (!predicate()) {
      if (now() > end) throw new Error(`${this.name}: timeout waiting for ${what}`);
      await sleep(20);
    }
  }

  close(): void {
    this.socket.close();
  }
}

export async function connect(name: string): Promise<Client> {
  const c = new Client(name);
  await c.connected();
  return c;
}

export async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  what: string,
) {
  const end = now() + timeoutMs;
  while (!(await predicate())) {
    if (now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}

let seq = 0;
export function rid(tag: string): string {
  return `itest-${tag}-${process.pid}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---- result reporting ----
export interface Check {
  item: string;
  name: string;
  ok: boolean;
  detail: string;
}
export const checks: Check[] = [];
export function check(item: string, name: string, ok: boolean, detail: unknown = ''): void {
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  checks.push({ item, name, ok, detail: d });
  log(`${ok ? 'PASS' : 'FAIL'} [${item}] ${name} ${d}`);
}
