// Stage 9 integration checks 39-40: fail fast while Redis / Mongo is down.
// Same environment as the other items (PORT 3999, Redis db 15, Mongo frequency_itest).
// Both items stop a container with docker compose stop and always start it again
// in finally, then wait until it answers.
import {
  ADMIN_TOKEN,
  check,
  compose,
  connect,
  killServer,
  log,
  mark,
  mongo,
  now,
  PORT,
  RadioEvent,
  redis,
  resetStores,
  rid,
  serverLogSince,
  sleep,
  startServer,
  StoryEvent,
  waitUntil,
  type Client,
} from './lib.ts';

const SNAPSHOT_URL = `http://localhost:${PORT}/api/admin/snapshot`;
const OUTAGE_WINDOW_MS = 30_000;

let pid = 0;
async function fresh(label: string): Promise<string> {
  await killServer();
  mark(label);
  await resetStores();
  pid = await startServer(label);
  return `=== ${label}`;
}

function alive(p: number): boolean {
  try {
    process.kill(p, 0);
    return true;
  } catch {
    return false;
  }
}

interface Timed {
  ms: number;
  ok: boolean | null;
  code: string | null;
  raw: string;
}

// Emit with a long timeout so the server's own answer time is measured, not the
// client's 5 s ack timeout.
async function timedEmit(c: Client, event: string, payload: unknown): Promise<Timed> {
  const t = now();
  try {
    const ack = (await c.socket
      .timeout(15_000)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .emitWithAck(event as any, payload as any)) as {
      ok: boolean;
      error?: { code: string };
    };
    return { ms: now() - t, ok: ack.ok, code: ack.error?.code ?? null, raw: JSON.stringify(ack) };
  } catch (err) {
    return { ms: now() - t, ok: null, code: 'NO_ACK', raw: String(err) };
  }
}

async function timedSnapshot(): Promise<{ ms: number; status: number; body: string }> {
  const t = now();
  try {
    const res = await fetch(SNAPSHOT_URL, {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      signal: AbortSignal.timeout(15_000),
    });
    return { ms: now() - t, status: res.status, body: await res.text() };
  } catch (err) {
    return { ms: now() - t, status: 0, body: String(err) };
  }
}

const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? 0;
};

function linesBetween(marker: string, from: string, to: string | null): string[] {
  const all = serverLogSince(marker);
  const i = all.findIndex((l) => l.includes(from));
  const j = to === null ? -1 : all.findIndex((l) => l.includes(to));
  return all.slice(i === -1 ? 0 : i + 1, j === -1 ? undefined : j);
}

// ---------------------------------------------------------------- 39
async function item39() {
  const I = '39';
  const marker = await fresh('[39] redis fail fast');
  const a = await connect('A');
  await a.tune(99.1);
  const b = await connect('B');
  const tunes: Timed[] = [];
  const submits: Timed[] = [];
  const snaps: { ms: number; status: number; body: string }[] = [];
  let stoppedAt = 0;
  let aliveDuring = false;
  try {
    log('docker compose stop redis');
    compose('stop', 'redis');
    stoppedAt = now();
    mark('[39] redis stopped');
    // Several rounds inside the outage window.
    for (let round = 0; round < 3; round++) {
      tunes.push(await timedEmit(b, RadioEvent.Tune, { frequency: 97.3 }));
      submits.push(
        await timedEmit(a, StoryEvent.Submit, {
          clientRequestId: rid('r39'),
          content: 'redis down',
        }),
      );
      snaps.push(await timedSnapshot());
    }
    const rest = OUTAGE_WINDOW_MS - (now() - stoppedAt);
    if (rest > 0) await sleep(rest);
    aliveDuring = alive(pid);
  } finally {
    mark('[39] redis starting');
    log('docker compose start redis');
    compose('start', 'redis');
  }
  const startedAt = now();
  const outageLines = linesBetween(marker, '=== [39] redis stopped', '=== [39] redis starting');
  check(
    I,
    'redis down: tune ack INTERNAL in < 5 s',
    tunes.every((x) => x.ok === false && x.code === 'INTERNAL' && x.ms < 5000),
    tunes.map((x) => ({ ms: x.ms, code: x.code })),
  );
  check(
    I,
    'redis down: submit ack INTERNAL in < 5 s',
    submits.every((x) => x.ok === false && x.code === 'INTERNAL' && x.ms < 5000),
    submits.map((x) => ({ ms: x.ms, code: x.code })),
  );
  check(
    I,
    'redis down: admin snapshot 503 in < 3 s, no internal message in body',
    snaps.every((x) => x.status === 503 && x.ms < 3000 && !/redis|retr|timed out/i.test(x.body)),
    snaps.map((x) => ({ ms: x.ms, status: x.status, body: x.body.slice(0, 200) })),
  );
  check(I, 'server process alive through the outage', aliveDuring, { pid });
  const redisLines = outageLines.filter((l) => /Redis connection/i.test(l));
  const warnErr = outageLines.filter((l) => /\b(WARN|ERROR)\b/.test(l));
  check(
    I,
    `Redis connection error log: one line per outage (${OUTAGE_WINDOW_MS / 1000} s window)`,
    redisLines.length === 1,
    {
      redisConnectionLines: redisLines,
      totalWarnErrorLines: warnErr.length,
      sample: warnErr.slice(0, 6),
    },
  );

  // Recovery: first successful tune and submit after start.
  let firstOkMs = -1;
  await waitUntil(
    async () => {
      const c = await connect('R').catch(() => null);
      if (!c) return false;
      const r = await timedEmit(c, RadioEvent.Tune, { frequency: 99.1 });
      c.close();
      if (r.ok) firstOkMs = now() - startedAt;
      return r.ok === true;
    },
    60_000,
    'tune ok after redis start',
  );
  const sub = await timedEmit(a, StoryEvent.Submit, {
    clientRequestId: rid('r39ok'),
    content: 'back',
  });
  const snapAfter = await timedSnapshot();
  const restored = serverLogSince(marker).filter((l) => l.includes('Redis connection restored'));
  check(
    I,
    "after start: one 'Redis connection restored', tune/submit/admin ok",
    restored.length === 1 && sub.ok === true && snapAfter.status === 200,
    { restored, firstTuneOkMsAfterStart: firstOkMs, submit: sub.raw, admin: snapAfter.status },
  );
  check(I, 'measurements', true, {
    tuneMs: tunes.map((x) => x.ms),
    submitMs: submits.map((x) => x.ms),
    adminMs: snaps.map((x) => x.ms),
    p95FailMs: p95([...tunes, ...submits].map((x) => x.ms)),
    recoveryMs: firstOkMs,
  });
  await waitUntil(
    async () => (await redis.ping().catch(() => '')) === 'PONG',
    30_000,
    'itest redis ping',
  );
  a.close();
  b.close();
}

// ---------------------------------------------------------------- 40
async function item40() {
  const I = '40';
  const marker = await fresh('[40] mongo fail fast');
  const a = await connect('A');
  await a.tune(99.1);
  const b = await connect('B');
  const submits: Timed[] = [];
  const tunes: Timed[] = [];
  let snap: { ms: number; status: number; body: string } | null = null;
  let stoppedAt = 0;
  try {
    log('docker compose stop mongo');
    compose('stop', 'mongo');
    stoppedAt = now();
    mark('[40] mongo stopped');
    for (let round = 0; round < 3; round++) {
      submits.push(
        await timedEmit(a, StoryEvent.Submit, {
          clientRequestId: rid('r40'),
          content: 'mongo down',
        }),
      );
      tunes.push(await timedEmit(b, RadioEvent.Tune, { frequency: round % 2 ? 88.1 : 97.3 }));
    }
    snap = await timedSnapshot();
    const rest = OUTAGE_WINDOW_MS - (now() - stoppedAt);
    if (rest > 0) await sleep(rest);
  } finally {
    mark('[40] mongo starting');
    log('docker compose start mongo');
    compose('start', 'mongo');
  }
  const startedAt = now();
  check(
    I,
    'mongo down: submit ack INTERNAL in < 5 s',
    submits.every((x) => x.ok === false && x.code === 'INTERNAL' && x.ms < 5000),
    submits.map((x) => ({ ms: x.ms, code: x.code })),
  );
  check(
    I,
    'mongo down: tune still ok',
    tunes.every((x) => x.ok === true),
    tunes.map((x) => ({ ms: x.ms, ok: x.ok, code: x.code })),
  );
  let history: unknown = null;
  if (snap?.status === 200) history = (JSON.parse(snap.body) as { history?: unknown }).history;
  check(
    I,
    'mongo down: admin 200 with history ok:false',
    snap?.status === 200 && (history as { ok?: boolean } | null)?.ok === false,
    { ms: snap?.ms, status: snap?.status, history },
  );
  const outageLines = linesBetween(marker, '=== [40] mongo stopped', '=== [40] mongo starting');
  const warnErr = outageLines.filter((l) => /\b(WARN|ERROR)\b/.test(l));
  check(I, `log lines during ${OUTAGE_WINDOW_MS / 1000} s mongo outage (observed)`, true, {
    totalLines: outageLines.length,
    warnErrorLines: warnErr.length,
    sample: warnErr.slice(0, 6),
  });

  let firstOkMs = -1;
  await waitUntil(
    async () => {
      const r = await timedEmit(a, StoryEvent.Submit, {
        clientRequestId: rid('r40ok'),
        content: 'back',
      });
      if (r.ok) firstOkMs = now() - startedAt;
      return r.ok === true;
    },
    90_000,
    'submit ok after mongo start',
  );
  const db = await mongo();
  const docs = await db.collection('stories').countDocuments();
  check(I, 'after start: submit ok again', firstOkMs >= 0, {
    firstSubmitOkMsAfterStart: firstOkMs,
    storiesInMongo: docs,
  });
  a.close();
  b.close();
}

export const resilienceItems: Record<string, () => Promise<void>> = {
  '39': item39,
  '40': item40,
};
