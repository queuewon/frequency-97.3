// Anomaly (stage 7) integration checks 11-20, registered by run.ts.
// Same environment as items 1-10 plus EVENT_TIME_SCALE=0.1 and EVENT_TICK_MS=500
// (16b overrides EVENT_TIME_SCALE=1 for its own server only).
// Scaled values at 0.1: WHISPER 900 ms / cooldown 9 s, crowd 600 ms / 18 s,
// ghost after 6 s alone (1.5 s), reversed 1 s / 30 s, rumor cooldown 6 s (shown 500 ms).
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  check,
  compose,
  connect,
  EVENT_TIME_SCALE,
  killServer,
  log,
  mark,
  mongo,
  now,
  redis,
  resetStores,
  rid,
  serverLogSince,
  sleep,
  startServer,
  waitUntil,
  type Client,
  type AnomalyPayload,
} from './lib.ts';

// Rule lines straight from the built server (source of truth, never sent to clients).
const require = createRequire(import.meta.url);
const rules = require(join(import.meta.dirname, '../../apps/server/dist/event/event.rules.js')) as {
  WHISPER_LINES: string[];
  GHOST_LISTENER_LINES: string[];
  REVERSED_LINES: string[];
  RUMOR_LINES: string[];
};

const S = EVENT_TIME_SCALE;
const ms = (base: number, scale = S) => Math.max(1, Math.round(base * scale));

// Same as event.domain.ts: FNV-1a 32-bit over UTF-16 units, % 5 === 0.
function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
const isReversalTarget = (storyId: string) => fnv1a(storyId) % 5 === 0;

async function freshE(label: string, env: Record<string, string> = {}): Promise<string> {
  await killServer();
  mark(label);
  await resetStores();
  await startServer(label, env);
  return `=== ${label}`;
}

async function anomalyDocs() {
  const db = await mongo();
  return db.collection('anomalies').find().sort({ startedAt: 1 }).toArray();
}

// Kill only after the history write landed (an anomaly killed within ms of firing
// loses its history entry: at-most-once, observed in the first run).
async function waitDoc(anomalyId: string): Promise<number> {
  const t = now();
  await waitUntil(
    async () => (await (await mongo()).collection('anomalies').countDocuments({ anomalyId })) === 1,
    3000,
    'history doc before kill',
  );
  return now() - t;
}

const distinct = (xs: { payload: AnomalyPayload }[]) => [
  ...new Set(xs.map((x) => x.payload.anomalyId)),
];

function warnLines(marker: string) {
  return serverLogSince(marker).filter((l) => /\b(WARN|ERROR)\b/.test(l));
}

function closeAll(...cs: Client[]) {
  for (const c of cs) c.close();
}

// ---------------------------------------------------------------- 11
async function item11() {
  const I = '11';
  const marker = await freshE('[11] cursed 104.4');
  const a = await connect('A');
  const c = await connect('C');
  await c.tune(88.1);
  const t = now();
  const ack = await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'A anomaly');
  await sleep(400);
  const an = a.anomalies()[0]!;
  const p = an.payload;
  check(I, 'tune ack ok', ack.ok, ack);
  check(
    I,
    'A got WHISPER on 104.4, durationMs = 9000 x 0.1',
    p.kind === 'WHISPER' && p.frequency === 104.4 && p.durationMs === ms(9000),
    { kind: p.kind, frequency: p.frequency, durationMs: p.durationMs, latencyMs: an.t - t },
  );
  check(I, 'message is one of WHISPER_LINES', rules.WHISPER_LINES.includes(p.message!), p.message);
  check(I, 'payload has no ruleId field', !('ruleId' in (p as object)), Object.keys(p));
  check(I, 'A received count (raw / distinct)', distinct(a.anomalies()).length === 1, {
    raw: a.anomalies().length,
    distinct: distinct(a.anomalies()).length,
  });
  check(I, 'C on 88.1 got no event:anomaly', c.anomalies().length === 0, {
    c: c.anomalies().map((x) => x.payload),
  });
  const docs = await anomalyDocs();
  const d = docs[0];
  check(
    I,
    'Mongo anomalies: 1 doc, ruleId cursed-104.4, listenerCount 1',
    docs.length === 1 &&
      d?.ruleId === 'cursed-104.4' &&
      d?.listenerCount === 1 &&
      d?.anomalyId === p.anomalyId,
    docs.map((x) => ({
      anomalyId: x.anomalyId,
      ruleId: x.ruleId,
      listenerCount: x.listenerCount,
      kind: x.kind,
      rumorSent: x.rumorSent,
    })),
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
  closeAll(a, c);
}

// ---------------------------------------------------------------- 12
async function item12() {
  const I = '12';
  const marker = await freshE('[12] once under concurrency');
  const N = 50;
  const socks = await Promise.all(Array.from({ length: N }, (_, i) => connect(`S${i}`)));
  const tStart = now();
  let pttl = -3;
  let tPttl = 0;
  const pttlWatch = (async () => {
    await waitUntil(() => socks.some((s) => s.anomalies().length > 0), 5000, 'first anomaly');
    pttl = await redis.pttl('event:cooldown:99.1:crowd');
    tPttl = now();
  })();
  const acks = await Promise.all(socks.map((s) => s.tune(99.1)));
  await pttlWatch;
  const tAcks = now();
  await sleep(1500);
  check(
    I,
    'all 50 tune acks ok',
    acks.every((x) => x.ok),
    {
      ok: acks.filter((x) => x.ok).length,
      allAcksInMs: tAcks - tStart,
    },
  );
  const perDistinct = socks.map((s) => distinct(s.anomalies()).length);
  const rawDist: Record<string, number> = {};
  for (const s of socks) {
    const k = String(s.anomalies().length);
    rawDist[k] = (rawDist[k] ?? 0) + 1;
  }
  const ids = new Set(socks.flatMap((s) => distinct(s.anomalies())));
  const kinds = new Set(socks.flatMap((s) => s.anomalies().map((x) => x.payload.kind)));
  check(
    I,
    'PASS criterion: distinct anomalyId per socket == 1 for every socket',
    perDistinct.every((n) => n === 1),
    { socketsWithDistinct1: perDistinct.filter((n) => n === 1).length, of: N },
  );
  check(
    I,
    'one anomalyId across all sockets, kind STATIC',
    ids.size === 1 && kinds.size === 1 && kinds.has('STATIC'),
    {
      ids: [...ids],
      kinds: [...kinds],
    },
  );
  check(
    I,
    'raw receive count distribution {times: sockets} (2 = room + tune re-send, allowed by contract)',
    true,
    rawDist,
  );
  const docs = await anomalyDocs();
  check(I, 'Mongo anomalies: 1 doc (crowd)', docs.length === 1 && docs[0]?.ruleId === 'crowd', {
    count: docs.length,
    ruleId: docs[0]?.ruleId,
    listenerCount: docs[0]?.listenerCount,
  });
  check(
    I,
    'PTTL event:cooldown:99.1:crowd ~ 180000 x 0.1',
    pttl > ms(180000) - 1000 && pttl <= ms(180000),
    {
      pttl,
      expected: ms(180000),
      readMsAfterFirstArrival:
        tPttl - Math.min(...socks.flatMap((s) => s.anomalies().map((x) => x.t))),
    },
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
  closeAll(...socks);
}

// ---------------------------------------------------------------- 13
async function item13() {
  const I = '13';
  await freshE('[13] mid-anomaly join');
  const a = await connect('A');
  const d = await connect('D');
  await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'A anomaly');
  const ap = a.anomalies()[0]!.payload;
  const tTune = now();
  const r = await d.tuneTimed(104.4);
  const dAn = d.anomalies();
  const first = dAn[0];
  check(I, 'D tune ack ok', r.ack.ok, r.ack);
  check(I, 'D got event:anomaly before its ack', first !== undefined && first.seq < r.seq, {
    anomalySeq: first?.seq,
    ackSeq: r.seq,
    msIntoAnomaly: tTune - Date.parse(ap.startedAt),
    tuneToAnomalyMs: first ? first.t - tTune : null,
  });
  check(
    I,
    'same anomalyId and startedAt as A',
    first?.payload.anomalyId === ap.anomalyId && first?.payload.startedAt === ap.startedAt,
    {
      a: [ap.anomalyId, ap.startedAt],
      d: first && [first.payload.anomalyId, first.payload.startedAt],
    },
  );
  check(I, 'D raw / distinct count', distinct(dAn).length === 1, {
    raw: dAn.length,
    distinct: distinct(dAn).length,
  });
  // After the end: leave and re-tune (2 listeners only, so crowd cannot fire).
  await waitUntil(() => now() > Date.parse(ap.startedAt) + ap.durationMs + 200, 3000, 'end');
  await d.tune(88.1);
  const exists = await redis.exists('event:active:104.4');
  const before = d.anomalies().length;
  const r2 = await d.tuneTimed(104.4);
  await sleep(800);
  check(I, 'after end: re-tune gets no anomaly', r2.ack.ok && d.anomalies().length === before, {
    activeKeyExists: exists,
    cursedCooldownPttl: await redis.pttl('event:cooldown:104.4:cursed-104.4'),
    newEvents: d
      .anomalies()
      .slice(before)
      .map((x) => x.payload),
  });
  closeAll(a, d);
}

// ---------------------------------------------------------------- 14
async function item14() {
  const I = '14';
  await freshE('[14] cooldown');
  const a = await connect('A');
  await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'anomaly 1');
  const p1 = a.anomalies()[0]!.payload;
  await waitUntil(() => now() > Date.parse(p1.startedAt) + p1.durationMs + 200, 3000, 'end');
  a.close();
  await sleep(300);
  const a2 = await connect('A2');
  const pttlIn = await redis.pttl('event:cooldown:104.4:cursed-104.4');
  const msSinceFire = now() - Date.parse(p1.startedAt);
  await a2.tune(104.4);
  await sleep(1000);
  check(I, 'inside cooldown: re-enter -> no new anomaly', a2.anomalies().length === 0, {
    msSinceFire,
    cooldownPttlAtRetune: pttlIn,
    got: a2.anomalies().map((x) => x.payload.anomalyId),
  });
  a2.close();
  await waitUntil(
    async () => (await redis.exists('event:cooldown:104.4:cursed-104.4')) === 0,
    15000,
    'cooldown expiry',
  );
  const tExp = now();
  const a3 = await connect('A3');
  await a3.tune(104.4);
  await a3.waitFor(() => a3.anomalies().length >= 1, 2000, 'anomaly 2');
  const p2 = a3.anomalies()[0]!.payload;
  check(
    I,
    'after cooldown: re-enter -> new anomalyId',
    p2.anomalyId !== p1.anomalyId && p2.kind === 'WHISPER',
    {
      first: p1.anomalyId,
      second: p2.anomalyId,
      msFromFirstFireToCooldownExpiry: tExp - Date.parse(p1.startedAt),
      expectedCooldown: ms(90000),
    },
  );
  await waitUntil(async () => (await anomalyDocs()).length >= 2, 3000, '2 docs').catch(() => {});
  const docs = await anomalyDocs();
  check(
    I,
    'Mongo anomalies: 2 docs',
    docs.length === 2,
    docs.map((x) => x.anomalyId),
  );
  a3.close();
}

// ---------------------------------------------------------------- 15
async function item15() {
  const I = '15';
  await freshE('[15] tick re-fire');
  const cs = await Promise.all(['A', 'B', 'C'].map((n) => connect(n)));
  for (const c of cs) await c.tune(99.1);
  const a = cs[0]!;
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'anomaly 1');
  const pttl = await redis.pttl('event:cooldown:99.1:crowd');
  const expiry = now() + pttl;
  const p1 = a.anomalies()[0]!.payload;
  await a.waitFor(
    () => distinct(a.anomalies()).length >= 2,
    ms(180000) + 5000,
    'anomaly 2 by tick',
  );
  const second = a.anomalies().find((x) => x.payload.anomalyId !== p1.anomalyId)!;
  await sleep(200);
  check(
    I,
    'new anomalyId by tick, no tune in between',
    second.payload.kind === 'STATIC' && cs.every((c) => distinct(c.anomalies()).length === 2),
    { first: p1.anomalyId, second: second.payload.anomalyId },
  );
  const lag = second.t - expiry;
  check(I, 'arrival after cooldown expiry within ~EVENT_TICK_MS', lag >= -20 && lag <= 700, {
    msAfterExpiry: lag,
    startedAtAfterExpiry: Date.parse(second.payload.startedAt) - expiry,
    firstToSecondMs: Date.parse(second.payload.startedAt) - Date.parse(p1.startedAt),
    cooldownPttlAtFirst: pttl,
  });
  closeAll(...cs);
}

// ---------------------------------------------------------------- 16
async function item16() {
  const I = '16';
  const marker = await freshE('[16] restart (scale 0.1)');
  let cs = await Promise.all(['A', 'B', 'C'].map((n) => connect(n)));
  for (const c of cs) await c.tune(99.1);
  await cs[0]!.waitFor(() => cs[0]!.anomalies().length >= 1, 2000, 'crowd');
  const p = cs[0]!.anomalies()[0]!.payload;
  const docWaitMs = await waitDoc(p.anomalyId);
  await killServer('SIGKILL');
  const tKill = now();
  closeAll(...cs);
  const keysAfterKill = {
    docWaitMs,
    activePttl: await redis.pttl('event:active:99.1'),
    cooldownPttl: await redis.pttl('event:cooldown:99.1:crowd'),
    msSinceFire: tKill - Date.parse(p.startedAt),
  };
  await startServer('[16] restart');
  const keysAfterStart = {
    activePttl: await redis.pttl('event:active:99.1'),
    cooldownPttl: await redis.pttl('event:cooldown:99.1:crowd'),
    restartMs: now() - tKill,
  };
  check(
    I,
    'event keys after kill -9 / after restart (PTTL; -2 = gone)',
    keysAfterStart.cooldownPttl > 0,
    {
      keysAfterKill,
      keysAfterStart,
    },
  );
  cs = await Promise.all(['A2', 'B2', 'C2', 'D2', 'E2'].map((n) => connect(n)));
  const tRetune = now();
  await Promise.all(cs.map((c) => c.tune(99.1)));
  await sleep(1500);
  const got = cs.flatMap((c) => c.anomalies().map((x) => x.payload));
  const newIds = [...new Set(got.map((x) => x.anomalyId))].filter((id) => id !== p.anomalyId);
  check(I, 'reconnect storm (5 sockets) -> no new anomalyId (cooldown kept)', newIds.length === 0, {
    newIds,
    socketsGotOriginalActive: cs.filter((c) =>
      c.anomalies().some((x) => x.payload.anomalyId === p.anomalyId),
    ).length,
    activeLeftAtRetuneMs: Date.parse(p.startedAt) + p.durationMs - tRetune,
  });
  const docs = await anomalyDocs();
  check(I, 'Mongo anomalies: still 1', docs.length === 1, docs.length);
  check(
    I,
    'radio cleanup log after restart',
    true,
    serverLogSince(marker).filter((l) => /RadioStartupCleanup|Removed/.test(l)),
  );
  closeAll(...cs);
}

async function item16b() {
  const I = '16b';
  const env = { EVENT_TIME_SCALE: '1' };
  await freshE('[16b] restart (scale 1)', env);
  const a = await connect('A');
  await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'whisper');
  const p = a.anomalies()[0]!.payload;
  const docWaitMs = await waitDoc(p.anomalyId);
  await killServer('SIGKILL');
  const tKill = now();
  a.close();
  const atKill = {
    docWaitMs,
    activePttl: await redis.pttl('event:active:104.4'),
    cooldownPttl: await redis.pttl('event:cooldown:104.4:cursed-104.4'),
    msSinceFire: tKill - Date.parse(p.startedAt),
  };
  await startServer('[16b] restart', env);
  const restartMs = now() - tKill;
  const a2 = await connect('A2');
  const b2 = await connect('B2');
  const r = await a2.tuneTimed(104.4);
  const rb = await b2.tuneTimed(104.4);
  const f = a2.anomalies()[0];
  check(
    I,
    'after restart: re-tune gets same anomalyId and startedAt (before ack)',
    f?.payload.anomalyId === p.anomalyId && f.payload.startedAt === p.startedAt && f.seq < r.seq,
    {
      atKill,
      restartMs,
      msIntoAnomalyAtRetune: r.t - Date.parse(p.startedAt),
      a2: f?.payload.anomalyId,
      b2: b2.anomalies()[0]?.payload.anomalyId,
      b2BeforeAck: (b2.anomalies()[0]?.seq ?? Infinity) < rb.seq,
    },
  );
  await sleep(1500);
  const ids = new Set([...a2.anomalies(), ...b2.anomalies()].map((x) => x.payload.anomalyId));
  const docs = await anomalyDocs();
  check(I, 'no new anomaly; Mongo still 1 doc', ids.size === 1 && docs.length === 1, {
    ids: [...ids],
    docs: docs.length,
  });
  closeAll(a2, b2);
}

// ---------------------------------------------------------------- 17
async function item17() {
  const I = '17';
  const marker = await freshE('[17] mongo stopped');
  const a = await connect('A');
  let firstId = '';
  try {
    log('docker compose stop mongo');
    compose('stop', 'mongo');
    const tTune = now();
    const r = await a.tuneTimed(104.4);
    await a.waitFor(() => a.anomalies().length >= 1, 2000, 'anomaly while mongo down');
    const an = a.anomalies()[0]!;
    firstId = an.payload.anomalyId;
    a.close(); // nobody stays alone on 104.4 (no ghost-listener noise)
    check(I, 'tune ack ok while Mongo is down', r.ack.ok, { ackMs: r.t - tTune });
    check(I, 'event:anomaly arrives right after tune (not blocked by Mongo)', an.t - tTune < 300, {
      tuneToAnomalyMs: an.t - tTune,
      kind: an.payload.kind,
    });
    let line: string | undefined;
    const end = now() + 40000;
    while (now() < end) {
      line = serverLogSince(marker).find((l) => l.includes(`anomaly history write for ${firstId}`));
      if (line) break;
      await sleep(250);
    }
    const lines = serverLogSince(marker);
    const idx = lines.findIndex((l) => l.includes(`anomaly history write for ${firstId}`));
    const next = idx >= 0 ? lines[idx + 1] : undefined;
    const stamp = line ? Date.parse(line.slice(0, 24)) : NaN;
    check(I, 'history-write warning appears (waited up to 40 s)', !!line, {
      secondsAfterTune: line ? ((stamp - tTune) / 1000).toFixed(1) : 'not within 40 s',
      line: line?.replace(/^\S+ \| /, ''),
    });
    check(
      I,
      'warning is one line (next line is not a stack frame)',
      !!line && !/^\S+ \|\s+at /.test(next ?? ''),
      {
        nextLine: next,
      },
    );
    const mongoErr = lines.filter((l) => /mongo|Mongo/.test(l) && l !== line);
    check(I, 'other Mongo-related log lines during outage', true, {
      count: mongoErr.length,
      sample: mongoErr.slice(0, 3),
    });
  } finally {
    log('docker compose start mongo');
    compose('start', 'mongo');
  }
  await waitUntil(
    async () => {
      try {
        await (await mongo()).command({ ping: 1 });
        return true;
      } catch {
        return false;
      }
    },
    60000,
    'mongo back',
  );
  await waitUntil(
    async () => (await redis.exists('event:cooldown:104.4:cursed-104.4')) === 0,
    15000,
    'cooldown expiry',
  );
  const b = await connect('B');
  const tB = now();
  await b.tune(104.4);
  await b.waitFor(() => b.anomalies().length >= 1, 2000, 'anomaly after recovery');
  const id2 = b.anomalies()[0]!.payload.anomalyId;
  let recorded = true;
  try {
    await waitUntil(
      async () =>
        (await (await mongo()).collection('anomalies').countDocuments({ anomalyId: id2 })) === 1,
      40000,
      'doc after recovery',
    );
  } catch {
    recorded = false;
  }
  const docs = await anomalyDocs();
  check(I, 'after Mongo recovery: next anomaly recorded', recorded, {
    msTuneToDoc: now() - tB,
    docs: docs.map((x) => x.anomalyId),
    outageAnomalyRecorded: docs.some((x) => x.anomalyId === firstId),
  });
  b.close();
}

// ---------------------------------------------------------------- 18
async function item18() {
  const I = '18';
  await freshE('[18] rumor');
  const a = await connect('A');
  const c = await connect('C');
  const e = await connect('E'); // never tunes
  await c.tune(88.1);
  await a.tune(104.4);
  await a.waitFor(() => a.anomalies().length >= 1, 2000, 'whisper');
  await sleep(400);
  const r = c.rumors()[0]?.payload;
  check(
    I,
    'C (88.1) and E (untuned) got event:rumor exactly once',
    c.rumors().length === 1 && e.rumors().length === 1,
    {
      c: c.rumors().length,
      e: e.rumors().length,
      a: a.rumors().length,
    },
  );
  const hint = r?.frequencyHint ?? '';
  const masked = [...hint].filter((ch) => ch === '▒').length;
  const consistent =
    hint.length === 5 && [...hint].every((ch, i) => ch === '▒' || ch === '104.4'[i]);
  check(
    I,
    'frequencyHint masks exactly one digit and is not "104.4"',
    masked === 1 && hint !== '104.4' && consistent,
    {
      frequencyHint: hint,
      message: r?.message,
      messageInLines: rules.RUMOR_LINES.includes(r?.message ?? ''),
      durationMs: r?.durationMs,
    },
  );
  check(
    I,
    'rumor payload has no frequency/kind',
    r !== undefined && !('frequency' in r) && !('kind' in r),
    r && Object.keys(r),
  );
  const rumorPttl = await redis.pttl('event:rumor:cooldown');
  const cs = await Promise.all(['X', 'Y', 'Z'].map((n) => connect(n)));
  for (const x of cs) await x.tune(99.1);
  await cs[0]!.waitFor(() => cs[0]!.anomalies().length >= 1, 2000, 'crowd');
  await sleep(600);
  const crowdId = cs[0]!.anomalies()[0]!.payload.anomalyId;
  check(
    I,
    'second anomaly inside rumor cooldown -> no new rumor',
    c.rumors().length === 1 && e.rumors().length === 1,
    {
      rumorCooldownPttlBefore: rumorPttl,
      msSinceFirstAnomaly: now() - Date.parse(a.anomalies()[0]!.payload.startedAt),
      cRumors: c.rumors().length,
      eRumors: e.rumors().length,
    },
  );
  const docs = await anomalyDocs();
  const byId = (id: string) => docs.find((x) => x.anomalyId === id);
  check(
    I,
    'rumorSent: whisper true, crowd false',
    byId(a.anomalies()[0]!.payload.anomalyId)?.rumorSent === true &&
      byId(crowdId)?.rumorSent === false,
    docs.map((x) => ({ ruleId: x.ruleId, rumorSent: x.rumorSent })),
  );
  closeAll(a, c, e, ...cs);
}

// ---------------------------------------------------------------- 19
async function item19() {
  const I = '19';
  await freshE('[19] ghost listener');
  const a = await connect('A');
  const t0 = now();
  await a.tune(91.1);
  await a.waitFor(() => a.anomalies().length >= 1, ms(60000) + 3000, 'ghost');
  const g = a.anomalies()[0]!;
  const elapsed = g.t - t0;
  check(
    I,
    'GHOST_LISTENER after 60 s x 0.1 alone (by tick)',
    g.payload.kind === 'GHOST_LISTENER' && elapsed >= ms(60000) && elapsed <= ms(60000) + 800,
    {
      msAfterTune: elapsed,
      threshold: ms(60000),
      durationMs: g.payload.durationMs,
    },
  );
  check(
    I,
    'message is one of GHOST_LISTENER_LINES',
    rules.GHOST_LISTENER_LINES.includes(g.payload.message!),
    g.payload.message,
  );
  await sleep(300);
  const counts = a.listeners().map((x) => x.payload.count);
  check(
    I,
    'radio:listeners count stays 1',
    counts.every((n) => n === 1),
    counts,
  );
  a.close();

  // B joins before the threshold, then leaves: the alone time restarts.
  const p = await connect('P');
  const b = await connect('B');
  const s0 = now();
  await p.tune(92.1);
  await sleep(3000);
  await b.tune(92.1);
  await sleep(4000);
  const before = p.anomalies().length;
  b.close();
  const tLeave = now();
  await sleep(300);
  check(I, 'B joined at 3 s: nothing at 6 s..7 s', before === 0, {
    anomaliesBy7s: before,
    pCounts: p.listeners().map((x) => x.payload.count),
  });
  await p.waitFor(() => p.anomalies().length >= 1, ms(60000) + 3000, 'ghost after B left');
  const g2 = p.anomalies()[0]!;
  check(
    I,
    'ghost fires ~6 s after B left (alone time restarted)',
    g2.payload.kind === 'GHOST_LISTENER' && g2.t - tLeave >= ms(60000) - 50,
    {
      msAfterBLeft: g2.t - tLeave,
      msAfterPTune: g2.t - s0,
    },
  );
  p.close();
}

// ---------------------------------------------------------------- 20
async function item20() {
  const I = '20';
  const marker = await freshE('[20] reversed broadcast');
  const a = await connect('A');
  const b = await connect('B'); // 2 listeners: no ghost-listener, no crowd
  await a.tune(93.1);
  await b.tune(93.1);
  const stories: { id: string; n: number; target: boolean }[] = [];
  let n = 0;
  const submitBatch = async (k: number) => {
    for (let i = 0; i < k; i++) {
      const ack = await a.submit({ clientRequestId: rid(`20-${n}`), content: `역송출 확인 ${n}` });
      if (ack.ok)
        stories.push({ id: ack.data.storyId, n: ++n, target: isReversalTarget(ack.data.storyId) });
    }
  };
  const waitAired = (count: number) =>
    a.waitFor(() => a.endeds().length >= count, count * 1500 + 5000, `${count} endeds`);

  // Phase 1: submit until at least one target is among them.
  await submitBatch(20);
  while (!stories.some((s) => s.target) && stories.length < 100) await submitBatch(10);
  await waitAired(stories.length);
  const phase1 = stories.length;
  // Phase 2: after the reversed cooldown expires, one more batch with a target.
  await waitUntil(
    async () => (await redis.exists('event:cooldown:93.1:reversed-broadcast')) === 0,
    ms(300000) + 5000,
    'reversed cooldown expiry',
  );
  const tCdFree = now();
  await submitBatch(10);
  while (!stories.slice(phase1).some((s) => s.target) && stories.length < phase1 + 100)
    await submitBatch(10);
  await waitAired(stories.length);
  await sleep(500);

  const rev = a.anomalies().filter((x) => x.payload.kind === 'REVERSED');
  const others = a.anomalies().filter((x) => x.payload.kind !== 'REVERSED');
  const onAir = new Map(a.onAirs().map((x) => [x.payload.storyId, x]));
  const ended = new Map(a.endeds().map((x) => [x.payload.storyId, x]));
  const revIds = distinct(rev);
  const rows = stories.map((s) => {
    const r = rev.find((x) => x.payload.storyId === s.id);
    return {
      n: s.n,
      id: s.id.slice(-6),
      target: s.target,
      reversed: !!r,
      inAirWindow: r ? r.seq > onAir.get(s.id)!.seq && r.t <= ended.get(s.id)!.t + 50 : null,
    };
  });
  const firstTarget = stories.find((s) => s.target)!;
  const fired = rows.filter((r) => r.reversed);
  check(I, 'targets in submissions', true, {
    total: stories.length,
    targets: rows.filter((r) => r.target).map((r) => r.n),
    firstTargetAt: firstTarget.n,
    phase1Count: phase1,
  });
  check(
    I,
    'REVERSED only for target stories (storyId = on-air story)',
    fired.every((r) => r.target) &&
      rev.every(
        (x) => x.payload.message !== null && rules.REVERSED_LINES.includes(x.payload.message),
      ),
    {
      fired: fired.map((r) => r.n),
    },
  );
  check(
    I,
    'REVERSED arrives after its onAir, while it is on air',
    fired.every((r) => r.inAirWindow),
    fired,
  );
  check(
    I,
    'first target story got REVERSED',
    fired.some((r) => r.n === firstTarget.n),
    firstTarget.n,
  );
  const p2First = stories.slice(phase1).find((s) => s.target);
  check(
    I,
    'after cooldown, first target of phase 2 got REVERSED',
    !!p2First && fired.some((r) => r.n === p2First.n),
    {
      phase2FirstTarget: p2First?.n,
      msCooldownFreeBeforeSubmit: now() - tCdFree,
    },
  );
  const skipped = rows.filter((r) => r.target && !r.reversed).map((r) => r.n);
  check(I, 'targets without REVERSED (expected: inside 30 s cooldown)', true, skipped);
  check(
    I,
    'non-target stories: no anomaly of any kind',
    others.length === 0,
    others.map((x) => x.payload),
  );
  const docs = await anomalyDocs();
  check(
    I,
    'Mongo docs: REVERSED storyId matches',
    docs.length === revIds.length &&
      docs.every(
        (d) => d.ruleId === 'reversed-broadcast' && stories.some((s) => s.id === d.storyId),
      ),
    docs.map((d) => ({ ruleId: d.ruleId, storyId: String(d.storyId).slice(-6) })),
  );
  const w = warnLines(marker);
  check(I, 'no WARN/ERROR in server log', w.length === 0, w);
  closeAll(a, b);
}

export const eventItems: Record<string, () => Promise<void>> = {
  '11': item11,
  '12': item12,
  '13': item13,
  '14': item14,
  '15': item15,
  '16': item16,
  '16b': item16b,
  '17': item17,
  '18': item18,
  '19': item19,
  '20': item20,
};
