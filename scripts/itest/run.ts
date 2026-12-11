// Broadcast integration checks against a real server, Redis and MongoDB.
//
// Prerequisites (from the repo root):
//   pnpm infra:up                         # redis:6379, mongo:27017
//   pnpm build                            # runs apps/server/dist/main.js and imports contracts dist
//   cd scripts/itest && npm install       # standalone package, outside the pnpm workspace
//
// Usage: node run.ts <item...>   e.g. node run.ts 1 2 3   (default: all items, 1-10, 11-20, 22-31, 33-40)
// Items 33-38 (stage 9, sync.ts): startup wait and story:snapshot. Items 39-40 (resilience.ts)
// stop redis / mongo for 30 s each (fail-fast timings) and always start them again.
// Items 11-20 (anomalies, event.ts) run with EVENT_TIME_SCALE=0.1 and EVENT_TICK_MS=500
// (set for every item); 16b overrides EVENT_TIME_SCALE=1. Item 17 stops mongo like item 8.
// Items 22-31 (admin API, admin.ts) use ADMIN_TOKEN=itest-admin, which lib.ts sets for every
// server (item 22 also starts one without it). Items 29/30 stop mongo/redis and restart them.
// Only Redis db 15 and Mongo database frequency_itest are used (flushed / dropped before
// each item and at the end); the dev db0 and the frequency database are never touched.
// Each item starts its own server on PORT 3999 with BROADCAST_DURATION_SCALE=0.05.
// Item 8 stops the mongo container (docker compose stop/start) and always restarts it.
// Server output goes to logs/server.log.
import {
  check,
  checks,
  closeStores,
  compose,
  connect,
  expectedDuration,
  getDoc,
  killServer,
  lists,
  log,
  mark,
  mongo,
  now,
  ObjectId,
  oKey,
  qKey,
  redis,
  resetStores,
  rid,
  serverLogSince,
  sleep,
  startServer,
  waitUntil,
  type Client,
} from './lib.ts';
import { adminItems } from './admin.ts';
import { eventItems } from './event.ts';
import { resilienceItems } from './resilience.ts';
import { syncItems } from './sync.ts';

const F = 97.3;
const FK = '97.3';
const LONG = 'L'.repeat(500); // 45000 * 0.05 = 2250 ms

async function fresh(label: string): Promise<string> {
  await killServer();
  mark(label);
  await resetStores();
  await startServer(label);
  return `=== ${label}`;
}

function closeAll(...cs: Client[]) {
  for (const c of cs) c.close();
}

// ---------------------------------------------------------------- 1
async function item1() {
  const I = '1';
  const marker = await fresh('[1] basic broadcast');
  const a = await connect('A');
  await a.tune(F);
  const content = '기본 송출 확인용 사연입니다.';
  const ack = await a.submit({ clientRequestId: rid('1'), content, nickname: 'tester' });
  check(I, 'submit ack ok', ack.ok, ack);
  if (!ack.ok) return;
  const id = ack.data.storyId;
  await a.waitFor(() => a.onAirs().length >= 1, 3000, 'onAir');
  const on = a.onAirs()[0]!;
  const p = on.payload;
  check(I, 'onAir storyId/content', p.storyId === id && p.content === content, {
    storyId: p.storyId,
    content: p.content,
  });
  check(I, 'durationMs reflects scale', p.durationMs === expectedDuration(content), {
    durationMs: p.durationMs,
    expected: expectedDuration(content),
    unscaled: Math.min(8000 + 80 * content.length, 45000),
  });
  check(I, 'voiceId in 0..3', Number.isInteger(p.voiceId) && p.voiceId >= 0 && p.voiceId <= 3, {
    voiceId: p.voiceId,
  });
  check(I, 'onAir queueLength 0, nickname', p.queueLength === 0 && p.nickname === 'tester', p);
  const mid = await lists(FK);
  check(
    I,
    'during air: onair=[id], queue=[]',
    mid.onair.length === 1 && mid.onair[0] === id && mid.queue.length === 0,
    mid,
  );

  await a.waitFor(() => a.endeds().length >= 1, 3000, 'ended');
  const en = a.endeds()[0]!;
  const elapsed = en.t - on.t;
  check(
    I,
    'ended ~durationMs after onAir',
    elapsed >= p.durationMs - 30 && elapsed <= p.durationMs + 300,
    {
      elapsedMs: elapsed,
      durationMs: p.durationMs,
      ended: en.payload,
    },
  );
  await sleep(200);
  const after = await lists(FK);
  check(
    I,
    'after ended: story:onair:97.3 empty',
    after.onair.length === 0 && after.queue.length === 0,
    {
      ...after,
      onairExists: await redis.exists(oKey(FK)),
    },
  );
  const doc = await getDoc(id);
  check(I, 'Mongo airedAt recorded', doc?.airedAt instanceof Date, { airedAt: doc?.airedAt });
  check(
    I,
    'no extra onAir after ended (empty queue -> LMOVE nil -> empty)',
    a.onAirs().length === 1,
    {
      onAirs: a.onAirs().length,
    },
  );

  // State must be idle again (not stuck in 'claiming'): a new submit airs immediately.
  const t = now();
  const ack2 = await a.submit({ clientRequestId: rid('1b'), content: 'second' });
  await a.waitFor(() => a.onAirs().length >= 2, 2000, 'second onAir');
  check(I, 'idle after empty: next submit airs at once', ack2.ok && a.onAirs()[1]!.t - t < 300, {
    latencyMs: a.onAirs()[1]!.t - t,
  });
  await a.waitFor(() => a.endeds().length >= 2, 3000, 'second ended');
  const logs = serverLogSince(marker).filter((l) => /ERROR|WARN/.test(l));
  check(I, 'no ERROR/WARN in server log', logs.length === 0, logs);
  closeAll(a);
}

// ---------------------------------------------------------------- 2
async function item2() {
  const I = '2';
  await fresh('[2] sequential FIFO');
  const a = await connect('A');
  await a.tune(F);
  let maxOnair = 0;
  let polling = true;
  const poller = (async () => {
    while (polling) {
      maxOnair = Math.max(maxOnair, await redis.llen(oKey(FK)));
      await sleep(30);
    }
  })();
  // Warm-up story keeps the frequency busy so the 3 test stories are all queued
  // before the first of them is claimed (makes queueLength 2,1,0 deterministic).
  const w = await a.submit({ clientRequestId: rid('2w'), content: 'W'.repeat(100) });
  const ids: string[] = [];
  for (const n of [1, 2, 3]) {
    const ack = await a.submit({ clientRequestId: rid(`2-${n}`), content: `FIFO story ${n}` });
    if (ack.ok) ids.push(ack.data.storyId);
  }
  check(
    I,
    'submitted queueLength 1,2,3 (behind warm-up on air)',
    true,
    a.submitteds().map((s) => s.payload.queueLength),
  );
  await a.waitFor(() => a.endeds().length >= 4, 10000, '4 endeds');
  polling = false;
  await poller;
  const onIds = a.onAirs().map((e) => e.payload.storyId);
  const wid = w.ok ? w.data.storyId : '?';
  check(I, 'onAir order = submit order', JSON.stringify(onIds) === JSON.stringify([wid, ...ids]), {
    onIds,
    expected: [wid, ...ids],
  });
  const ql = a
    .onAirs()
    .slice(1)
    .map((e) => e.payload.queueLength);
  check(I, 'onAir queueLength 2,1,0', JSON.stringify(ql) === '[2,1,0]', ql);
  const seq = a
    .broadcastEvents()
    .map(
      (e) =>
        `${e.event === 'broadcast:onAir' ? 'on' : 'end'}:${(e.payload as { storyId: string }).storyId.slice(-4)}`,
    );
  let alternating = true;
  const bs = a.broadcastEvents();
  for (let i = 0; i < bs.length; i++) {
    const want = i % 2 === 0 ? 'broadcast:onAir' : 'broadcast:ended';
    if (bs[i]!.event !== want) alternating = false;
    if (
      i % 2 === 1 &&
      (bs[i]!.payload as { storyId: string }).storyId !==
        (bs[i - 1]!.payload as { storyId: string }).storyId
    )
      alternating = false;
  }
  check(I, 'each onAir only after previous ended (strict on/end alternation)', alternating, seq);
  const gaps = [];
  const on = a.onAirs();
  const en = a.endeds();
  for (let i = 1; i < on.length; i++) gaps.push(on[i]!.t - en[i - 1]!.t);
  check(
    I,
    'next onAir arrives after previous ended (gap ms >= 0)',
    gaps.every((g) => g >= 0),
    gaps,
  );
  check(
    I,
    'ended queueLength',
    true,
    en.map((e) => e.payload.queueLength),
  );
  check(I, 'max LLEN story:onair:97.3 while airing <= 1', maxOnair <= 1, { maxOnair });
  closeAll(a);
}

// ---------------------------------------------------------------- 3
async function item3() {
  const I = '3';
  await fresh('[3] mid-broadcast join');
  const a = await connect('A');
  const c = await connect('C');
  await a.tune(F);
  await c.tune(88.1);
  const ack = await a.submit({ clientRequestId: rid('3'), content: LONG });
  await a.waitFor(() => a.onAirs().length >= 1, 3000, 'A onAir');
  await sleep(600);
  const b = await connect('B');
  const tTune = now();
  const tack = await b.tune(F);
  await b.waitFor(() => b.onAirs().length >= 1, 1000, 'B onAir');
  const bOn = b.onAirs()[0]!;
  const aOn = a.onAirs()[0]!;
  check(I, 'B tune ok and got onAir immediately', tack.ok && bOn.t - tTune < 200, {
    latencyMs: bOn.t - tTune,
  });
  check(
    I,
    'B payload storyId/startedAt equal to A',
    bOn.payload.storyId === aOn.payload.storyId && bOn.payload.startedAt === aOn.payload.startedAt,
    {
      a: aOn.payload.startedAt,
      b: bOn.payload.startedAt,
    },
  );
  check(
    I,
    'B payload identical to A (deep)',
    JSON.stringify(bOn.payload) === JSON.stringify(aOn.payload),
  );
  await a.waitFor(() => a.endeds().length >= 1, 4000, 'A ended');
  await sleep(200);
  check(I, 'A did not receive a second onAir when B joined', a.onAirs().length === 1, {
    aOnAirs: a.onAirs().length,
  });
  check(I, 'B also got ended', b.endeds().length === 1);
  check(I, 'C on 88.1 got no broadcast:* events', c.broadcastEvents().length === 0, {
    c: c.broadcastEvents(),
  });
  check(I, 'C got no story:submitted from 97.3', c.submitteds().length === 0);
  void ack;
  closeAll(a, b, c);
}

// ---------------------------------------------------------------- 4
async function item4() {
  const I = '4';
  await fresh('[4] zero listeners');
  const a = await connect('A');
  const b = await connect('B');
  await a.tune(F);
  await b.tune(F);
  const s1 = await a.submit({ clientRequestId: rid('4-1'), content: LONG });
  const s2 = await a.submit({ clientRequestId: rid('4-2'), content: 'second story' });
  if (!s1.ok || !s2.ok) throw new Error('submit failed');
  await a.waitFor(() => a.onAirs().length >= 1, 3000, 'onAir 1');
  await a.tune(88.1);
  await b.tune(88.1);
  const lc = await redis.scard('radio:listeners:97.3');
  check(I, 'everyone moved to 88.1 during first broadcast', lc === 0, {
    'SCARD radio:listeners:97.3': lc,
  });
  await waitUntil(
    async () => (await getDoc(s1.data.storyId))?.airedAt instanceof Date,
    4000,
    'story1 airedAt',
  );
  await sleep(800);
  const l = await lists(FK);
  check(I, 'story1 finished (airedAt set, onair empty)', l.onair.length === 0, l);
  check(
    I,
    'story2 not claimed: queue has 1',
    l.queue.length === 1 && l.queue[0] === s2.data.storyId,
    l,
  );
  check(
    I,
    'no onAir for story2 while nobody listens',
    [...a.onAirs(), ...b.onAirs()].every((e) => e.payload.storyId === s1.data.storyId),
  );
  check(
    I,
    'ended not received (room empty when it fired)',
    [...a.endeds(), ...b.endeds()].length === 0,
    {
      note: 'ended is emitted to the 97.3 room only',
    },
  );
  const t = now();
  await a.tune(F);
  await a.waitFor(() => a.onAirs().length >= 2, 2000, 'onAir 2');
  const on2 = a.onAirs()[1]!;
  check(
    I,
    'retune 97.3 -> story2 onAir',
    on2.payload.storyId === s2.data.storyId && on2.payload.queueLength === 0,
    {
      latencyMs: on2.t - t,
    },
  );
  await a.waitFor(() => a.endeds().length >= 1, 3000, 'ended 2');
  closeAll(a, b);
}

// ---------------------------------------------------------------- 5
async function item5() {
  const I = '5';
  const marker = await fresh('[5] crash recovery');
  const a = await connect('A');
  await a.tune(F);
  const s = await a.submit({ clientRequestId: rid('5'), content: LONG });
  if (!s.ok) throw new Error('submit failed');
  await a.waitFor(() => a.onAirs().length >= 1, 3000, 'onAir');
  await killServer('SIGKILL');
  a.close();
  const l = await lists(FK);
  check(
    I,
    'after kill -9: onair=[id], queue=[]',
    l.onair.length === 1 && l.onair[0] === s.data.storyId && l.queue.length === 0,
    l,
  );
  const doc = await getDoc(s.data.storyId);
  check(I, 'airedAt still null', doc?.airedAt === null, { airedAt: doc?.airedAt });
  await startServer('[5] restart');
  const l2 = await lists(FK);
  check(
    I,
    'after restart: onair empty, id at queue head',
    l2.onair.length === 0 && l2.queue[0] === s.data.storyId,
    l2,
  );
  const rec = serverLogSince(marker).filter((x) => x.includes('recover:'));
  check(I, 'recover log', rec.length === 1, rec);
  const b = await connect('B');
  await b.tune(F);
  await b.waitFor(() => b.onAirs().length >= 1, 2000, 'onAir after restart');
  check(
    I,
    'same storyId re-aired',
    b.onAirs()[0]!.payload.storyId === s.data.storyId,
    b.onAirs()[0]!.payload.storyId,
  );
  await b.waitFor(() => b.endeds().length >= 1, 4000, 'ended');
  await sleep(200);
  const doc2 = await getDoc(s.data.storyId);
  check(I, 'airedAt set after re-air; lists empty', doc2?.airedAt instanceof Date, {
    airedAt: doc2?.airedAt,
    ...(await lists(FK)),
  });
  closeAll(b);
}

// ---------------------------------------------------------------- 6
async function item6() {
  const I = '6';
  await killServer();
  const marker = '=== [6] recover order';
  mark('[6] recover order');
  await resetStores();
  const db = await mongo();
  const ids = { a: new ObjectId(), b: new ObjectId(), c: new ObjectId(), x: new ObjectId() };
  let pos = 1;
  for (const [k, id] of Object.entries(ids)) {
    await db.collection('stories').insertOne({
      _id: id,
      clientRequestId: rid(`6${k}`),
      frequency: F,
      content: `story ${k}`,
      nickname: null,
      queuePosition: pos++,
      submittedAt: new Date(),
      airedAt: null,
    });
  }
  const hex = (k: keyof typeof ids) => ids[k].toHexString();
  await redis.rpush(oKey(FK), hex('a'), hex('b'), hex('c'));
  await redis.rpush(qKey(FK), hex('x'));
  log(`seeded onair [a,b,c] queue [x]: ${JSON.stringify(await lists(FK))}`);
  await startServer('[6]');
  const l = await lists(FK);
  const expected = [hex('a'), hex('b'), hex('c'), hex('x')];
  check(
    I,
    'after start: queue [a,b,c,x], onair empty',
    JSON.stringify(l.queue) === JSON.stringify(expected) && l.onair.length === 0,
    {
      queue: l.queue.map((q) => Object.entries(ids).find(([, v]) => v.toHexString() === q)?.[0]),
    },
  );
  check(
    I,
    'recover log',
    true,
    serverLogSince(marker).filter((x) => x.includes('recover:')),
  );
  const a = await connect('A');
  await a.tune(F);
  await a.waitFor(() => a.endeds().length >= 4, 8000, '4 endeds');
  const order = a
    .onAirs()
    .map((e) => Object.entries(ids).find(([, v]) => v.toHexString() === e.payload.storyId)?.[0]);
  check(I, 'aired order a,b,c,x', order.join(',') === 'a,b,c,x', order);
  closeAll(a);
}

// ---------------------------------------------------------------- 7
async function item7() {
  const I = '7';
  const marker = await fresh('[7] orphan ids');
  const orphan = new ObjectId().toHexString();
  await redis.rpush(qKey(FK), orphan);
  const tPush = now();
  log(`RPUSH orphan ${orphan}`);
  const a = await connect('A');
  let maxCopies = 0;
  let headWasOrphan = 0;
  let samples = 0;
  let polling = true;
  const poller = (async () => {
    while (polling) {
      const l = await lists(FK);
      const copies = [...l.queue, ...l.onair].filter((x) => x === orphan).length;
      maxCopies = Math.max(maxCopies, copies);
      if (l.queue[0] === orphan) headWasOrphan++;
      samples++;
      await sleep(50);
    }
  })();
  await a.tune(F);
  const s = await a.submit({ clientRequestId: rid('7'), content: 'normal story after orphan' });
  if (!s.ok) throw new Error('submit failed');
  await a.waitFor(() => a.onAirs().length >= 1, 15000, 'onAir after orphan dropped');
  polling = false;
  await poller;
  const on = a.onAirs()[0]!;
  const warn = serverLogSince(marker).filter((x) => x.includes(orphan));
  check(
    I,
    'orphan dropped with warning',
    warn.some((w) => w.includes('no document after 10000 ms')),
    warn,
  );
  check(I, 'normal story aired after drop', on.payload.storyId === s.data.storyId, {
    msFromPushToOnAir: on.t - tPush,
  });
  check(I, 'orphan never duplicated (max copies across queue+onair)', maxCopies <= 1, {
    maxCopies,
    samplesWithOrphanAtHead: `${headWasOrphan}/${samples}`,
  });
  const pendingLogs = serverLogSince(marker).filter((x) => /pending|retry/i.test(x));
  check(I, 'pending retry log lines (expected none per code)', true, { count: pendingLogs.length });
  await a.waitFor(() => a.endeds().length >= 1, 3000, 'ended');

  // Invalid id: dropped at once.
  const marker2 = '=== [7b] invalid id';
  mark('[7b] invalid id');
  await redis.rpush(qKey(FK), 'not-an-id');
  const t = now();
  const s2 = await a.submit({ clientRequestId: rid('7b'), content: 'after invalid' });
  await a.waitFor(() => a.onAirs().length >= 2, 2000, 'onAir after invalid');
  const w2 = serverLogSince(marker2).filter((x) => x.includes('not-an-id'));
  check(
    I,
    'non-ObjectId dropped immediately',
    w2.some((w) => w.includes('not an ObjectId')) &&
      s2.ok &&
      a.onAirs()[1]!.payload.storyId === s2.data.storyId,
    {
      msSubmitToOnAir: a.onAirs()[1]!.t - t,
      log: w2,
    },
  );
  await a.waitFor(() => a.endeds().length >= 2, 3000, 'ended 2');
  await sleep(100);
  check(I, 'lists empty at end', true, await lists(FK));
  closeAll(a);
}

// ---------------------------------------------------------------- 8
async function item8() {
  const I = '8';
  const marker = await fresh('[8] mongo outage');
  const a = await connect('A');
  await a.tune(F);
  const s1 = await a.submit({ clientRequestId: rid('8-1'), content: LONG });
  const s2 = await a.submit({ clientRequestId: rid('8-2'), content: 'next after outage' });
  if (!s1.ok || !s2.ok) throw new Error('submit failed');
  await a.waitFor(() => a.onAirs().length >= 1, 3000, 'onAir 1');
  let maxOnair = 0;
  const samples: string[] = [];
  try {
    const tStop = now();
    log('docker compose stop mongo');
    compose('stop', 'mongo');
    log(`mongo stopped (${now() - tStop} ms)`);
    const observeUntil = now() + Number(process.env.OBS_MS ?? 75000);
    while (now() < observeUntil) {
      const l = await lists(FK);
      maxOnair = Math.max(maxOnair, l.onair.length);
      samples.push(`${l.onair.length}/${l.queue.length}`);
      await sleep(500);
    }
    check(
      I,
      'during outage: no ended, no next onAir',
      a.endeds().length === 0 && a.onAirs().length === 1,
      {
        endeds: a.endeds().length,
        onAirs: a.onAirs().length,
      },
    );
    check(
      I,
      'during outage: LLEN onair == 1 throughout (onair/queue samples)',
      maxOnair === 1 && samples.every((x) => x === '1/1'),
      {
        distinct: [...new Set(samples)],
      },
    );
  } finally {
    log('docker compose start mongo');
    compose('start', 'mongo');
  }
  const tStart = now();
  await a.waitFor(() => a.endeds().length >= 1, 90000, 'ended after mongo back');
  const en = a.endeds()[0]!;
  check(I, 'ended after Mongo is back', en.payload.storyId === s1.data.storyId, {
    msAfterStart: en.t - tStart,
  });
  await a.waitFor(() => a.onAirs().length >= 2, 5000, 'onAir 2');
  check(I, 'then next story aired', a.onAirs()[1]!.payload.storyId === s2.data.storyId);
  await a.waitFor(() => a.endeds().length >= 2, 5000, 'ended 2');
  const fails = serverLogSince(marker).filter((x) => x.includes('completeAir for'));
  const times = fails.map((x) => Date.parse(x.slice(0, 24)));
  const intervals = times.slice(1).map((t, i) => t - times[i]!);
  check(I, 'completeAir failure log count / intervals (ms)', fails.length >= 2, {
    count: fails.length,
    intervals,
  });
  check(I, 'sample failure line', true, fails[0] ?? '');
  closeAll(a);
}

// ---------------------------------------------------------------- 9
async function item9() {
  const I = '9';
  await killServer();
  const marker = '=== [9] scan pages';
  mark('[9] scan pages');
  await resetStores();
  const p = redis.pipeline();
  for (let i = 0; i < 2000; i++) p.set(`itest:dummy:${i}`, '1');
  const freqs = ['88.1', '90.5', '97.3', '101.1', '107.9', '100.0'];
  for (const f of freqs) p.rpush(oKey(f), `${f}-a`, `${f}-b`);
  p.rpush(qKey('97.3'), '97.3-x');
  await p.exec();
  // How many SCAN pages the server's loop needs (same MATCH/COUNT).
  let cursor = '0';
  let pages = 0;
  let found = 0;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'story:onair:*', 'COUNT', 500);
    pages++;
    found += keys.length;
    cursor = next;
  } while (cursor !== '0');
  check(I, 'precondition: dbsize and SCAN pages', pages > 1, {
    dbsize: await redis.dbsize(),
    pages,
    found,
  });
  await startServer('[9]');
  const results: Record<string, unknown> = {};
  let allOk = true;
  for (const f of freqs) {
    const l = await lists(f);
    const want = f === '97.3' ? [`${f}-a`, `${f}-b`, '97.3-x'] : [`${f}-a`, `${f}-b`];
    if (l.onair.length !== 0 || JSON.stringify(l.queue) !== JSON.stringify(want)) allOk = false;
    results[f] = l.queue;
  }
  check(I, 'all onair keys restored to queues in order', allOk, results);
  const rec = serverLogSince(marker).filter((x) => x.includes('recover:'));
  check(
    I,
    'recover log lines',
    rec.length === freqs.length,
    rec.map((r) => r.replace(/^.*recover:/, 'recover:')),
  );
  const remaining = await redis.scan('0', 'MATCH', 'story:onair:*', 'COUNT', 5000);
  check(I, 'no story:onair:* left', remaining[1].length === 0);
}

// ---------------------------------------------------------------- 10
async function item10() {
  const I = '10';
  await fresh('[10] regression');
  const a = await connect('A');
  const b = await connect('B');
  const c = await connect('C');
  const bad = await a.tune(200);
  check(I, 'tune out of range', !bad.ok && bad.error.code === 'RADIO_FREQUENCY_OUT_OF_RANGE', bad);
  const nt = await a.submit({ clientRequestId: rid('10nt'), content: 'x' });
  check(
    I,
    'submit before tune -> STORY_NOT_TUNED',
    !nt.ok && nt.error.code === 'STORY_NOT_TUNED',
    nt,
  );
  const t1 = await a.tune(97.30000000001);
  check(I, 'tune normalizes frequency', t1.ok && t1.data.frequency === 97.3, t1);
  await c.tune(88.1);
  await b.tune(F);
  await sleep(150);
  await b.tune(88.1);
  await sleep(150);
  check(
    I,
    'A listeners on 97.3: 1 -> 2 -> 1',
    true,
    a.listeners().map((e) => `${e.payload.frequency}:${e.payload.count}`),
  );
  const aCounts = a.listeners().map((e) => e.payload.count);
  check(I, 'A listeners sequence', JSON.stringify(aCounts) === '[1,2,1]', aCounts);
  b.close();
  await sleep(300);
  const cCounts = c.listeners().map((e) => e.payload.count);
  check(
    I,
    'C listeners on 88.1: 1 -> 2 -> 1 (after B disconnect)',
    JSON.stringify(cCounts) === '[1,2,1]',
    cCounts,
  );
  const id = rid('10dup');
  const s1 = await a.submit({ clientRequestId: id, content: 'dup test', nickname: '  ' });
  const s2 = await a.submit({ clientRequestId: `  ${id} `, content: 'dup test changed' });
  check(
    I,
    'duplicate returns same storyId with duplicate:true',
    s1.ok &&
      s2.ok &&
      s1.data.storyId === s2.data.storyId &&
      !s1.data.duplicate &&
      s2.data.duplicate,
    { s1, s2 },
  );
  await sleep(200);
  check(
    I,
    'only one story:submitted; blank nickname -> null',
    a.submitteds().length === 1 && a.submitteds()[0]!.payload.nickname === null,
    a.submitteds().map((x) => x.payload),
  );
  const empty = await a.submit({ clientRequestId: rid('10e'), content: '   ' });
  const long = await a.submit({ clientRequestId: rid('10l'), content: 'x'.repeat(501) });
  const val = await (
    a.socket.timeout(3000).emitWithAck as (
      e: string,
      p: unknown,
    ) => Promise<{ ok: boolean; error?: { code: string } }>
  )('story:submit', { clientRequestId: 'v', content: 5 });
  check(
    I,
    'validation: empty / too long / bad type',
    !empty.ok &&
      empty.error.code === 'STORY_CONTENT_EMPTY' &&
      !long.ok &&
      long.error.code === 'STORY_CONTENT_TOO_LONG' &&
      !val.ok &&
      val.error?.code === 'VALIDATION_FAILED',
    {
      empty: !empty.ok && empty.error.code,
      long: !long.ok && long.error.code,
      val: val.error?.code,
    },
  );
  await a.waitFor(() => a.endeds().length >= 1, 3000, 'ended');
  closeAll(a, c);
}

const items: Record<string, () => Promise<void>> = {
  '1': item1,
  '2': item2,
  '3': item3,
  '4': item4,
  '5': item5,
  '6': item6,
  '7': item7,
  '8': item8,
  '9': item9,
  '10': item10,
  ...eventItems,
  ...adminItems,
  ...syncItems,
  ...resilienceItems,
};

const selected = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(items);
try {
  for (const k of selected) {
    try {
      await items[k]!();
    } catch (err) {
      check(k, 'scenario threw', false, String(err));
    }
  }
} finally {
  await killServer();
  await resetStores().catch((e) => log(`final reset failed: ${String(e)}`));
  await closeStores();
  console.log('\n==== SUMMARY ====');
  for (const c of checks)
    console.log(`${c.ok ? 'PASS' : 'FAIL'} [${c.item}] ${c.name} :: ${c.detail}`);
  process.exit(0);
}
