// Admin API (stage 8) integration checks 22-31, registered by run.ts (32 = rerun 1-21).
// Same environment as items 1-21: PORT 3999, Redis db 15, Mongo frequency_itest,
// BROADCAST_DURATION_SCALE=0.05, EVENT_TIME_SCALE=0.1, EVENT_TICK_MS=500, and every server
// is started with ADMIN_TOKEN=itest-admin (lib.ts) unless an item overrides it.
// Items 29 and 30 stop mongo / redis (docker compose stop/start) and always start them again.
import type { AdminFrequency, AdminSnapshot } from '../../packages/contracts/dist/index.js';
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
  redis,
  resetStores,
  rid,
  serverLogSince,
  sleep,
  startServer,
  waitUntil,
  type Client,
} from './lib.ts';

const BASE = `http://localhost:${PORT}/api/admin/snapshot`;
const WRONG_TOKEN = 'wrong-token-zzz';
const LONG = 'L'.repeat(500); // 45000 * 0.05 = 2250 ms on air

interface Res {
  status: number;
  ms: number;
  text: string;
  body: AdminSnapshot | null;
}

// token: null = no header (undefined would fall back to the default token).
async function snap(
  token: string | null = ADMIN_TOKEN,
  query = '',
  timeoutMs = 90_000,
): Promise<Res> {
  const headers: Record<string, string> = {};
  if (token !== null) headers['x-admin-token'] = token;
  const t = now();
  const res = await fetch(`${BASE}${query}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: AdminSnapshot | null = null;
  if (res.status === 200) body = JSON.parse(text) as AdminSnapshot;
  return { status: res.status, ms: now() - t, text, body };
}

async function ok(query = ''): Promise<AdminSnapshot> {
  const r = await snap(ADMIN_TOKEN, query);
  if (r.status !== 200 || !r.body) throw new Error(`snapshot ${r.status}: ${r.text.slice(0, 200)}`);
  return r.body;
}

const row = (s: AdminSnapshot, f: number): AdminFrequency | undefined =>
  s.frequencies.find((x) => x.frequency === f);

const brief = (s: AdminSnapshot) => ({
  totals: s.totals,
  frequencies: s.frequencies.map((f) => ({
    f: f.frequency,
    l: f.listeners,
    q: f.queueLength,
    onAir: f.onAir ? f.onAir.remainingMs : null,
    anomaly: f.anomaly ? f.anomaly.kind : null,
  })),
});

async function freshA(
  label: string,
  env: Record<string, string | undefined> = {},
): Promise<string> {
  await killServer();
  mark(label);
  await resetStores();
  await startServer(label, env);
  return `=== ${label}`;
}

function warnLines(marker: string) {
  return serverLogSince(marker).filter((l) => /\b(WARN|ERROR)\b/.test(l));
}

function closeAll(...cs: Client[]) {
  for (const c of cs) c.close();
}

// ---------------------------------------------------------------- 22
async function item22() {
  const I = '22';
  const marker = await freshA('[22] admin token guard');
  const none = await snap(null);
  const wrong = await snap(WRONG_TOKEN);
  const right = await snap(ADMIN_TOKEN);
  check(I, 'no header -> 401', none.status === 401, { status: none.status, body: none.text });
  check(I, 'wrong token -> 401', wrong.status === 401, { status: wrong.status, body: wrong.text });
  check(I, 'right token -> 200', right.status === 200, { status: right.status });
  const leakBodies = [none.text, wrong.text].some(
    (t) => t.includes(ADMIN_TOKEN) || t.includes(WRONG_TOKEN),
  );
  check(I, '401 bodies contain no token string', !leakBodies, [none.text, wrong.text]);

  const marker2 = await freshA('[22] admin disabled (ADMIN_TOKEN unset)', {
    ADMIN_TOKEN: undefined,
  });
  const d1 = await snap(ADMIN_TOKEN);
  const d2 = await snap(null);
  check(
    I,
    'server without ADMIN_TOKEN -> 404 (with and without header)',
    d1.status === 404 && d2.status === 404,
    {
      withHeader: d1.status,
      withoutHeader: d2.status,
      body: d1.text,
    },
  );
  check(I, '404 body contains no token string', !d1.text.includes(ADMIN_TOKEN), d1.text);
  const logText = [...serverLogSince(marker), ...serverLogSince(marker2)].join('\n');
  check(
    I,
    'server log contains no token string',
    !logText.includes(ADMIN_TOKEN) && !logText.includes(WRONG_TOKEN),
    { warnLines: [...warnLines(marker), ...warnLines(marker2)] },
  );
}

// ---------------------------------------------------------------- 23
async function item23() {
  const I = '23';
  const marker = await freshA('[23] empty server');
  const r = await snap();
  const s = r.body!;
  check(I, '200', r.status === 200, { status: r.status, ms: r.ms });
  check(I, 'frequencies []', s.frequencies.length === 0, s.frequencies);
  check(
    I,
    'totals all 0',
    s.totals.listeners === 0 &&
      s.totals.activeFrequencies === 0 &&
      s.totals.queued === 0 &&
      s.totals.onAir === 0,
    s.totals,
  );
  check(I, 'history ok:true, items []', s.history.ok && s.history.items.length === 0, s.history);
  check(
    I,
    'events: empty active/cooldowns/alone, rumor null, tick 500, scale 0.1',
    s.events.active.length === 0 &&
      s.events.cooldowns.length === 0 &&
      s.events.alone.length === 0 &&
      s.events.rumorCooldownMs === null &&
      s.events.tickMs === 500 &&
      s.events.timeScale === 0.1,
    s.events,
  );
  check(
    I,
    'generatedAt is an ISO time close to now',
    Math.abs(Date.parse(s.generatedAt) - now()) < 2000,
    s.generatedAt,
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
}

// ---------------------------------------------------------------- 24
async function item24() {
  const I = '24';
  const marker = await freshA('[24] listeners');
  const a = await Promise.all([connect('A1'), connect('A2'), connect('A3')]);
  const b = await connect('B');
  const idle = await connect('IDLE'); // connected, never tuned
  for (const c of a) await c.tune(99.1);
  await b.tune(88.1);
  const s = await ok();
  check(
    I,
    '99.1 -> 3 listeners, 88.1 -> 1',
    row(s, 99.1)?.listeners === 3 && row(s, 88.1)?.listeners === 1,
    brief(s),
  );
  check(
    I,
    'totals.listeners 4 (untuned socket not counted), activeFrequencies 2',
    s.totals.listeners === 4 && s.totals.activeFrequencies === 2,
    s.totals,
  );
  check(
    I,
    'frequencies sorted ascending',
    s.frequencies.map((f) => f.frequency).join() === '88.1,99.1',
    s.frequencies.map((f) => f.frequency),
  );
  a[0]!.close();
  await sleep(150);
  const s2 = await ok();
  check(
    I,
    'after one of 99.1 disconnects -> 2',
    row(s2, 99.1)?.listeners === 2 && s2.totals.listeners === 3,
    brief(s2),
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
  closeAll(...a, b, idle);
}

// ---------------------------------------------------------------- 25
async function item25() {
  const I = '25';
  const marker = await freshA('[25] queue and on air');
  const F = 95.1;
  const a = await connect('A');
  const watcher = await connect('W'); // keeps 95.1 above one listener (no ghost-listener)
  await a.tune(F);
  await watcher.tune(F);
  for (let n = 1; n <= 3; n++) {
    const ack = await a.submit({ clientRequestId: rid(`25-${n}`), content: LONG });
    if (!ack.ok) throw new Error(`submit ${n} failed`);
  }
  await a.waitFor(() => a.onAirs().length >= 1, 3000, 'onAir');
  const s1 = await ok();
  await sleep(400);
  const s2 = await ok();
  const r1 = row(s1, F);
  const r2 = row(s2, F);
  check(
    I,
    'one story on air (remainingMs <= durationMs) and queueLength 2',
    !!r1?.onAir && r1.onAir.remainingMs <= r1.onAir.durationMs && r1.queueLength === 2,
    {
      onAir: r1?.onAir && { remainingMs: r1.onAir.remainingMs, durationMs: r1.onAir.durationMs },
      queueLength: r1?.queueLength,
    },
  );
  check(
    I,
    'remainingMs decreases between two snapshots (~400 ms)',
    !!r1?.onAir &&
      !!r2?.onAir &&
      r1.onAir.storyId === r2.onAir.storyId &&
      r2.onAir.remainingMs < r1.onAir.remainingMs,
    { first: r1?.onAir?.remainingMs, second: r2?.onAir?.remainingMs },
  );
  check(I, 'totals.onAir 1, queued 2', s1.totals.onAir === 1 && s1.totals.queued === 2, s1.totals);
  // Everyone leaves while the story is on air: it plays to the end, the next claim
  // sees no listeners, so the rest stays queued on a frequency with 0 listeners.
  closeAll(a, watcher);
  await waitUntil(
    async () => {
      const s = await ok();
      return !row(s, F)?.onAir;
    },
    5000,
    'on-air story to finish',
  );
  await sleep(300);
  const s3 = await ok();
  const r3 = row(s3, F);
  check(
    I,
    'frequency with 0 listeners but a queue still listed (listeners 0, queueLength 2)',
    !!r3 && r3.listeners === 0 && r3.queueLength === 2 && r3.onAir === null,
    brief(s3),
  );
  check(
    I,
    'totals.activeFrequencies 0 while queued 2',
    s3.totals.activeFrequencies === 0 && s3.totals.queued === 2,
    s3.totals,
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
}

// ---------------------------------------------------------------- 26
async function item26() {
  const I = '26';
  const marker = await freshA('[26] anomaly state');
  const a = await connect('A');
  await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'WHISPER');
  // Leave right away so the tick does not fire again after the cooldown.
  a.close();
  const s1 = await ok();
  const [pActive, pCool, pRumor] = await Promise.all([
    redis.pttl('event:active:104.4'),
    redis.pttl('event:cooldown:104.4:cursed-104.4'),
    redis.pttl('event:rumor:cooldown'),
  ]);
  const act = s1.events.active.find((x) => x.frequency === 104.4);
  const cd = s1.events.cooldowns.find((x) => x.frequency === 104.4 && x.ruleId === 'cursed-104.4');
  check(
    I,
    'events.active has WHISPER on 104.4 (remainingMs <= durationMs), same on the frequency row',
    !!act &&
      act.kind === 'WHISPER' &&
      act.remainingMs <= act.durationMs &&
      row(s1, 104.4)?.anomaly?.anomalyId === act.anomalyId,
    {
      active: act && { kind: act.kind, remainingMs: act.remainingMs, durationMs: act.durationMs },
      redisPttl: pActive,
    },
  );
  check(
    I,
    'cooldown 104.4/cursed-104.4 ~ 9000 ms, close to Redis PTTL',
    !!cd &&
      cd.remainingMs <= 9000 &&
      cd.remainingMs > 7000 &&
      Math.abs(cd.remainingMs - pCool) < 500,
    { remainingMs: cd?.remainingMs, redisPttl: pCool },
  );
  check(
    I,
    'rumorCooldownMs is a number ~ 6000, close to Redis PTTL',
    typeof s1.events.rumorCooldownMs === 'number' &&
      Math.abs(s1.events.rumorCooldownMs - pRumor) < 500,
    { rumorCooldownMs: s1.events.rumorCooldownMs, redisPttl: pRumor },
  );
  await sleep(500);
  const s2 = await ok();
  const cd2 = s2.events.cooldowns.find((x) => x.ruleId === 'cursed-104.4');
  check(
    I,
    'cooldown decreases on the next snapshot',
    !!cd && !!cd2 && cd2.remainingMs < cd.remainingMs,
    {
      first: cd?.remainingMs,
      second: cd2?.remainingMs,
    },
  );
  await sleep(1000);
  const s3 = await ok();
  check(
    I,
    'active gone after it ended (900 ms)',
    s3.events.active.length === 0 && !row(s3, 104.4),
    {
      active: s3.events.active.length,
      frequencies: brief(s3).frequencies,
    },
  );
  const t = now();
  await waitUntil(
    async () => {
      const s = await ok();
      return s.events.cooldowns.length === 0 && s.events.rumorCooldownMs === null;
    },
    12_000,
    'cooldown and rumor cooldown to expire',
  );
  check(I, 'cooldowns [] and rumorCooldownMs null after expiry', true, { waitedMs: now() - t });
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
}

// ---------------------------------------------------------------- 27
async function item27() {
  const I = '27';
  const marker = await freshA('[27] alone timer');
  const a = await connect('A');
  await a.tune(91.1);
  await sleep(300);
  const s1 = await ok();
  await sleep(1000);
  const s2 = await ok();
  const al1 = s1.events.alone.find((x) => x.frequency === 91.1);
  const al2 = s2.events.alone.find((x) => x.frequency === 91.1);
  check(
    I,
    'alone has 91.1 and aloneForMs grows',
    !!al1 && !!al2 && al2.aloneForMs > al1.aloneForMs,
    {
      first: al1?.aloneForMs,
      second: al2?.aloneForMs,
    },
  );
  check(
    I,
    'ghostAloneThresholdMs 6000 (60000 x 0.1), tickMs 500, timeScale 0.1',
    s1.events.ghostAloneThresholdMs === 6000 &&
      s1.events.tickMs === 500 &&
      s1.events.timeScale === 0.1,
    { ghost: s1.events.ghostAloneThresholdMs, tick: s1.events.tickMs, scale: s1.events.timeScale },
  );
  const b = await connect('B');
  await b.tune(91.1);
  await sleep(150);
  const s3 = await ok();
  check(
    I,
    'a second listener removes 91.1 from alone',
    !s3.events.alone.some((x) => x.frequency === 91.1),
    s3.events.alone,
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
  closeAll(a, b);
}

// ---------------------------------------------------------------- 28
async function item28() {
  const I = '28';
  const marker = await freshA('[28] history');
  const a = await connect('A');
  await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'WHISPER');
  a.close();
  const db = await mongo();
  await waitUntil(
    async () => (await db.collection('anomalies').countDocuments()) === 1,
    3000,
    'history doc',
  );
  const latest = (
    await db.collection('anomalies').find().sort({ startedAt: -1 }).limit(1).toArray()
  )[0]!;
  const s = await ok();
  const h = s.history.ok ? s.history.items[0] : undefined;
  check(
    I,
    'history.items[0] equals the newest Mongo anomalies doc',
    !!h &&
      h.anomalyId === latest.anomalyId &&
      h.ruleId === latest.ruleId &&
      h.listenerCount === latest.listenerCount &&
      h.rumorSent === latest.rumorSent &&
      h.startedAt === new Date(latest.startedAt as Date).toISOString(),
    {
      api: h,
      mongo: {
        anomalyId: latest.anomalyId,
        ruleId: latest.ruleId,
        listenerCount: latest.listenerCount,
        rumorSent: latest.rumorSent,
      },
    },
  );
  // Synthetic history (frequency_itest only) to exercise the limits.
  const base = Date.now() - 3_600_000;
  await db.collection('anomalies').insertMany(
    Array.from({ length: 130 }, (_, i) => ({
      anomalyId: `itest-synthetic-${i}`,
      frequency: 90.1,
      kind: 'STATIC',
      message: null,
      storyId: null,
      startedAt: new Date(base + i * 1000),
      durationMs: 600,
      ruleId: 'crowd',
      listenerCount: 3,
      rumorSent: false,
    })),
  );
  const counts: Record<string, number | string> = {};
  for (const q of [
    '',
    '?historyLimit=1',
    '?historyLimit=0',
    '?historyLimit=-5',
    '?historyLimit=abc',
    '?historyLimit=1000',
  ]) {
    const r = await snap(ADMIN_TOKEN, q);
    counts[q || '(none)'] = r.body?.history.ok ? r.body.history.items.length : `status ${r.status}`;
  }
  check(
    I,
    'historyLimit: none 20, 1 -> 1, 0/-5/abc -> 20, 1000 -> 100',
    counts['(none)'] === 20 &&
      counts['?historyLimit=1'] === 1 &&
      counts['?historyLimit=0'] === 20 &&
      counts['?historyLimit=-5'] === 20 &&
      counts['?historyLimit=abc'] === 20 &&
      counts['?historyLimit=1000'] === 100,
    counts,
  );
  const s2 = await ok('?historyLimit=3');
  const order = s2.history.ok ? s2.history.items.map((x) => x.startedAt) : [];
  check(
    I,
    'history newest first',
    order.length === 3 && [...order].sort().reverse().join() === order.join(),
    order,
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
}

// ---------------------------------------------------------------- 29
async function item29() {
  const I = '29';
  const marker = await freshA('[29] mongo stopped');
  const a = await connect('A');
  const b = await connect('B');
  await a.tune(99.1);
  await b.tune(99.1);
  try {
    log('docker compose stop mongo');
    compose('stop', 'mongo');
    const results: { status: number; ms: number; history: unknown }[] = [];
    for (let n = 0; n < 3; n++) {
      const r = await snap();
      results.push({ status: r.status, ms: r.ms, history: r.body?.history });
    }
    const r = await snap();
    const s = r.body;
    check(
      I,
      'mongo down: 200 within 2 s, history ok:false (TIMEOUT or MONGO_UNAVAILABLE)',
      [...results, { status: r.status, ms: r.ms, history: s?.history }].every(
        (x) =>
          x.status === 200 &&
          x.ms < 2000 &&
          !!x.history &&
          (x.history as { ok: boolean }).ok === false &&
          ['TIMEOUT', 'MONGO_UNAVAILABLE'].includes((x.history as { error: string }).error),
      ),
      [...results, { status: r.status, ms: r.ms, history: s?.history }],
    );
    check(
      I,
      'other sections still correct (99.1 -> 2 listeners)',
      !!s && row(s, 99.1)?.listeners === 2 && s.totals.listeners === 2,
      s && brief(s),
    );
    const warns = serverLogSince(marker).filter(
      (l) => /WARN/.test(l) && /history|listRecent|admin/i.test(l),
    );
    check(
      I,
      'server logs a one-line warning for the history failure',
      warns.length >= 1,
      warns.slice(0, 3),
    );
  } finally {
    log('docker compose start mongo');
    compose('start', 'mongo');
  }
  const t = now();
  await waitUntil(
    async () => {
      const s = await ok();
      return s.history.ok;
    },
    60_000,
    'history ok again after mongo restart',
  );
  check(I, 'after mongo restart history ok:true again', true, { recoveredAfterMs: now() - t });
  closeAll(a, b);
}

// ---------------------------------------------------------------- 30
async function item30() {
  const I = '30';
  const marker = await freshA('[30] redis stopped');
  let r: Res | null = null;
  try {
    log('docker compose stop redis');
    compose('stop', 'redis');
    r = await snap(ADMIN_TOKEN, '', 120_000);
    check(I, 'redis down: 503', r.status === 503, {
      status: r.status,
      ms: r.ms,
      body: r.text.slice(0, 200),
    });
    check(I, 'time until 503 (observed only)', true, { ms: r.ms });
    const warns = serverLogSince(marker).filter((l) => /WARN/.test(l) && /admin|snapshot/i.test(l));
    check(I, 'server logs a warning for the 503', warns.length >= 1, warns.slice(0, 3));
  } finally {
    log('docker compose start redis');
    compose('start', 'redis');
  }
  const t = now();
  await waitUntil(
    async () => {
      const res = await snap(ADMIN_TOKEN, '', 30_000).catch(() => null);
      return res?.status === 200;
    },
    90_000,
    'snapshot 200 after redis restart',
  );
  check(I, 'after redis restart -> 200', true, { recoveredAfterMs: now() - t });
  // The itest's own Redis client must be usable again for the next reset.
  await waitUntil(
    async () => (await redis.ping().catch(() => '')) === 'PONG',
    30_000,
    'itest redis ping',
  );
}

// ---------------------------------------------------------------- 31
async function item31() {
  const I = '31';
  const marker = await freshA('[31] concurrency');
  const freqs = [88.1, 91.1, 95.1, 99.1, 101.1, 106.1];
  const clients = await Promise.all(Array.from({ length: 30 }, (_, i) => connect(`C${i}`)));
  let running = true;
  const churn = (async () => {
    let n = 0;
    while (running) {
      await Promise.all(
        clients.map((c, i) => c.tune(freqs[(i + n) % freqs.length]!).catch(() => undefined)),
      );
      n++;
    }
    return n;
  })();
  const results: { status: number; ms: number; consistent: boolean; detail?: unknown }[] = [];
  for (let k = 0; k < 20; k++) {
    const r = await snap();
    const s = r.body;
    const sumL = s ? s.frequencies.reduce((acc, f) => acc + f.listeners, 0) : -1;
    const sumQ = s ? s.frequencies.reduce((acc, f) => acc + f.queueLength, 0) : -1;
    const act = s ? s.frequencies.filter((f) => f.listeners > 0).length : -1;
    const consistent =
      !!s &&
      s.totals.listeners === sumL &&
      s.totals.queued === sumQ &&
      s.totals.activeFrequencies === act;
    results.push({
      status: r.status,
      ms: r.ms,
      consistent,
      detail: consistent ? undefined : s && brief(s),
    });
    await sleep(50);
  }
  running = false;
  const rounds = await churn;
  check(
    I,
    '20 snapshots during churn: all 200',
    results.every((x) => x.status === 200),
    results.map((x) => x.status),
  );
  check(
    I,
    'totals agree with frequencies inside every snapshot',
    results.every((x) => x.consistent),
    results.filter((x) => !x.consistent).slice(0, 2),
  );
  const s = await ok();
  check(I, 'after churn stops: 30 listeners in total', s.totals.listeners === 30, brief(s).totals);
  check(I, 'snapshot latency (max / avg ms)', true, {
    maxMs: Math.max(...results.map((x) => x.ms)),
    avgMs: Math.round(results.reduce((a2, x) => a2 + x.ms, 0) / results.length),
    tuneRounds: rounds,
  });
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
  closeAll(...clients);
}

export const adminItems: Record<string, () => Promise<void>> = {
  '22': item22,
  '23': item23,
  '24': item24,
  '25': item25,
  '26': item26,
  '27': item27,
  '28': item28,
  '29': item29,
  '30': item30,
  '31': item31,
};
