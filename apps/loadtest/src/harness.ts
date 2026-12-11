// Server process, store guards and log capture for the chaos/load scenarios.
// Same rules as scripts/itest/lib.ts: PORT 3999, Redis db 15, Mongo frequency_itest only.
// The dev Redis db 0 and the Mongo "frequency" database are never touched: every flush or
// drop first checks the db number / database name and refuses otherwise.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { MongoClient, type Db } from 'mongodb';
import { io } from 'socket.io-client';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = join(HERE, '..');
export const REPO_ROOT = join(PKG_ROOT, '..', '..');
export const RESULTS_DIR = join(PKG_ROOT, 'results');
export const LOG_FILE = join(RESULTS_DIR, 'server.log');
mkdirSync(RESULTS_DIR, { recursive: true });

export const PORT = 3999;
export const BASE_URL = `http://localhost:${PORT}`;
export const REDIS_URL = 'redis://localhost:6379/15';
export const MONGO_URI = 'mongodb://localhost:27017/frequency_itest';
const REDIS_DB = 15;
const MONGO_DB = 'frequency_itest';
export const ADMIN_TOKEN = 'loadtest-admin';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const now = () => Date.now();

export function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---- stores (guarded) --------------------------------------------------------
let redisClient: Redis | null = null;
export function redis(): Redis {
  redisClient ??= new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  return redisClient;
}

async function assertRedisDb15(): Promise<void> {
  const info = String(await redis().client('INFO'));
  if (!new RegExp(`\\bdb=${REDIS_DB}\\b`).test(info)) {
    throw new Error(`refusing: redis client is not on db ${REDIS_DB}: ${info}`);
  }
}

let mongoClient: MongoClient | null = null;
export async function mongo(): Promise<Db> {
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    await mongoClient.connect();
  }
  const db = mongoClient.db(MONGO_DB);
  if (db.databaseName !== MONGO_DB) throw new Error(`refusing: mongo db is ${db.databaseName}`);
  return db;
}

export async function resetStores(): Promise<void> {
  await assertRedisDb15();
  await redis().flushdb();
  const db = await mongo();
  await db.dropDatabase();
  log(`reset: redis db${REDIS_DB} FLUSHDB, mongo ${MONGO_DB} dropDatabase`);
}

export async function closeStores(): Promise<void> {
  redisClient?.disconnect();
  redisClient = null;
  await mongoClient?.close();
  mongoClient = null;
}

// docker compose stop/start of one service (redis | mongo), from the repo root.
export function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', ...args], { cwd: REPO_ROOT, encoding: 'utf8' });
}

// Waits until the container answers again (used after every start).
export async function waitStoresUp(timeoutMs = 60_000): Promise<void> {
  const end = now() + timeoutMs;
  for (;;) {
    try {
      if ((await redis().ping()) === 'PONG') {
        await (await mongo()).command({ ping: 1 });
        return;
      }
    } catch {
      // keep waiting
    }
    if (now() > end) throw new Error('stores did not come back');
    await sleep(250);
  }
}

// Runs fn with a container stopped and always starts it again, even when fn throws.
export async function withStopped<T>(service: 'redis' | 'mongo', fn: () => Promise<T>) {
  log(`docker compose stop ${service}`);
  compose('stop', service);
  const stoppedAt = now();
  try {
    return { result: await fn(), stoppedAt };
  } finally {
    log(`docker compose start ${service}`);
    compose('start', service);
  }
}

// ---- server process ----------------------------------------------------------
export interface ServerOptions {
  label: string;
  env?: Record<string, string>;
}

export interface ServerHandle {
  child: ChildProcess;
  pid: number;
  // Index into logLines() where this server's output starts.
  startLine: number;
}

const lines: { t: number; text: string }[] = [];
export const logLines = () => lines;
let current: ServerHandle | null = null;

export function markLog(label: string): number {
  lines.push({ t: now(), text: `=== ${label}` });
  appendFileSync(LOG_FILE, `\n=== ${label} @ ${new Date().toISOString()} ===\n`);
  return lines.length;
}

export function linesSince(index: number, until?: number) {
  return lines.slice(index, until);
}

export const DEFAULT_SERVER_ENV: Record<string, string> = {
  BROADCAST_DURATION_SCALE: '0.05',
  EVENT_TIME_SCALE: '0.1',
  EVENT_TICK_MS: '500',
};

// Starts apps/server/dist/main.js and returns once a real Socket.IO connect
// succeeds (same rule as scripts/itest startServer). Deadline 15 s.
export async function startServer(opts: ServerOptions): Promise<ServerHandle> {
  if (current) throw new Error('server already running');
  const startLine = markLog(`server ${opts.label}`);
  const env = {
    ...process.env,
    ...DEFAULT_SERVER_ENV,
    ...opts.env,
    PORT: String(PORT),
    REDIS_URL,
    MONGO_URI,
    ADMIN_TOKEN,
    NO_COLOR: '1',
  };
  const child = spawn('node', [join(REPO_ROOT, 'apps/server/dist/main.js')], {
    cwd: join(REPO_ROOT, 'apps/server'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const handle: ServerHandle = { child, pid: child.pid ?? 0, startLine };
  current = handle;
  let started = false;
  const onData = (chunk: Buffer) => {
    const t = now();
    const stamp = new Date(t).toISOString();
    for (const text of chunk.toString().split('\n')) {
      if (!text) continue;
      lines.push({ t, text });
      appendFileSync(LOG_FILE, `${stamp} | ${text}\n`);
      if (text.includes('successfully started')) started = true;
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.once('exit', (code, signal) => {
    markLog(`server exited code=${code} signal=${signal}`);
    if (current === handle) current = null;
  });

  const deadline = now() + 15_000;
  while (!started) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error('server exited early');
    if (now() > deadline) break;
    await sleep(20);
  }
  while (now() < deadline) {
    if (await probeConnect(Math.min(2000, deadline - now()))) {
      log(`server ${opts.label} ready pid=${handle.pid}`);
      return handle;
    }
    await sleep(100);
  }
  await killServer('SIGKILL');
  const tail = lines.slice(-20).map((l) => l.text);
  throw new Error(`server ${opts.label} not ready in 15 s\n${tail.join('\n')}`);
}

function probeConnect(timeoutMs: number): Promise<boolean> {
  const s = io(BASE_URL, { transports: ['websocket'], reconnection: false, forceNew: true });
  return new Promise((resolve) => {
    const timer = setTimeout(() => done(false), timeoutMs);
    function done(ok: boolean) {
      clearTimeout(timer);
      s.removeAllListeners();
      s.close();
      resolve(ok);
    }
    s.once('connect', () => done(true));
    s.once('connect_error', () => done(false));
  });
}

export function serverPid(): number | null {
  return current?.pid ?? null;
}

export async function killServer(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  const handle = current;
  if (!handle) return;
  const { child } = handle;
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill(signal);
    await gone;
  }
  if (current === handle) current = null;
  log(`server stopped (${signal})`);
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Server RSS in MB via ps (outside the server: no code is added to it).
export function rssMb(pid: number): number | null {
  try {
    const kb = Number(
      execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim(),
    );
    return Number.isFinite(kb) ? Math.round(kb / 1024) : null;
  } catch {
    return null;
  }
}

export function serverLogFile(): string {
  return readFileSync(LOG_FILE, 'utf8');
}
