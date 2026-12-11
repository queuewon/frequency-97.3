// Chaos scenarios C1-C4: kill a dependency or the server (or the network) and
// check behaviour during the outage and after recovery.
import { closeAll, LoadClient, openClients, requestId, type Timed } from '../client.ts';
import {
  alive,
  killServer,
  linesSince,
  log,
  markLog,
  mongo,
  now,
  redis,
  resetStores,
  sleep,
  startServer,
  withStopped,
  type ServerHandle,
} from '../harness.ts';
import { adminSnapshot, percentile, Report, summary } from '../stats.ts';

export interface ChaosOptions {
  outageMs: number;
}

const LONG = 'L'.repeat(500); // on-air time = 45000 ms * BROADCAST_DURATION_SCALE
const isInternal = (t: Timed<{ ok: boolean; error?: { code: string } }>) =>
  t.ack !== null && !t.ack.ok && t.ack.error?.code === 'INTERNAL';

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs: number, what: string) {
  const end = now() + timeoutMs;
  while (!(await pred())) {
    if (now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

async function fresh(label: string, env: Record<string, string> = {}): Promise<ServerHandle> {
  await killServer();
  await resetStores();
  return startServer({ label, env });
}

function tuneAll(clients: LoadClient[], freqOf: (i: number) => number) {
  return Promise.all(clients.map((c, i) => c.tune(freqOf(i))));
}

// Actual tuned+connected sockets per frequency, as the generator sees them.
function actualCounts(clients: LoadClient[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const c of clients) {
    if (!c.socket.connected || c.wanted === null) continue;
    m.set(c.wanted, (m.get(c.wanted) ?? 0) + 1);
  }
  return m;
}

// ------------------------------------------------------------------ C1
export async function c1KillRedis(opts: ChaosOptions): Promise<Report> {
  const r = new Report('c1-kill-redis');
  const FREQS = [99.1, 95.1, 92.5];
  const server = await fresh('c1', { BROADCAST_DURATION_SCALE: '0.2' }); // LONG = 9 s on air
  const { clients } = await openClients(30, 'c1-');
  await tuneAll(clients, (i) => FREQS[i % 3]);
  // Two stories per frequency so each one is on air when Redis stops.
  for (const [i, f] of FREQS.entries()) {
    const c = clients[i];
    for (let k = 0; k < 2; k++)
      await c.submit({ clientRequestId: requestId(`c1-${f}`), content: LONG });
  }
  await sleep(500);
  const before = await adminSnapshot();
  r.observe('before outage: on air / listeners', {
    onAir: before.body?.totals.onAir,
    listeners: before.body?.totals.listeners,
  });

  const probe = new LoadClient('c1-probe');
  await probe.waitConnected();
  await probe.tune(99.1);
  const tunes: Timed<{ ok: boolean; error?: { code: string } }>[] = [];
  const submits: Timed<{ ok: boolean; error?: { code: string } }>[] = [];
  const snaps: { ms: number; status: number; text: string }[] = [];
  let aliveDuring = true;
  const outageStart = markLog('c1 redis stop');
  let outageEnd = 0;
  const { stoppedAt } = await withStopped('redis', async () => {
    const t0 = now();
    while (now() - t0 < opts.outageMs) {
      const f = FREQS[tunes.length % 3];
      tunes.push(await probe.tune(f, 15_000));
      submits.push(
        await probe.submit({ clientRequestId: requestId('c1-down'), content: 'down' }, 15_000),
      );
      const s = await adminSnapshot();
      snaps.push({ ms: s.ms, status: s.status, text: s.text });
      aliveDuring &&= alive(server.pid);
      await sleep(1000);
    }
    outageEnd = markLog('c1 redis start');
  });
  const startedAt = now();
  const during = linesSince(outageStart, outageEnd);

  r.check(
    'during: tune ack INTERNAL < 5 s',
    tunes.every((t) => isInternal(t) && t.ms < 5000),
    {
      n: tunes.length,
      ms: summary(tunes.map((t) => t.ms)),
      codes: [...new Set(tunes.map((t) => t.ack?.error?.code ?? t.error))],
    },
  );
  r.check(
    'during: submit ack INTERNAL < 5 s',
    submits.every((t) => isInternal(t) && t.ms < 5000),
    {
      n: submits.length,
      ms: summary(submits.map((t) => t.ms)),
      codes: [...new Set(submits.map((t) => t.ack?.error?.code ?? t.error))],
    },
  );
  r.check(
    'during: admin snapshot 503 < 3 s',
    snaps.every((s) => s.status === 503 && s.ms < 3000),
    {
      n: snaps.length,
      ms: summary(snaps.map((s) => s.ms)),
      statuses: [...new Set(snaps.map((s) => s.status))],
    },
  );
  r.check('during: server process alive', aliveDuring && alive(server.pid), { pid: server.pid });
  const redisErr = during.filter((l) => /Redis connection error/.test(l.text));
  r.check('during: Redis connection error log = 1 line per outage', redisErr.length === 1, {
    lines: redisErr.map((l) => l.text.slice(-120)),
  });
  const warnErr = during.filter((l) => /\b(WARN|ERROR)\b/.test(l.text));
  const byCtx = new Map<string, number>();
  for (const l of warnErr) {
    const ctx = /\[(\w+)\]/.exec(l.text.replace(/^\[Nest\][^[]*/, ''))?.[1] ?? '?';
    byCtx.set(ctx, (byCtx.get(ctx) ?? 0) + 1);
  }
  r.observe('during: all WARN/ERROR lines by logger (outage window)', {
    total: warnErr.length,
    allLines: during.length,
    byLogger: Object.fromEntries(byCtx),
    seconds: Math.round((now() - stoppedAt) / 1000),
  });

  // Recovery
  let firstOk = -1;
  await waitUntil(
    async () => {
      const t = await probe.tune(99.1, 3000);
      if (t.ack?.ok) firstOk = now() - startedAt;
      return t.ack?.ok === true;
    },
    60_000,
    'tune ok after redis start',
  );
  const sub = await probe.submit({ clientRequestId: requestId('c1-back'), content: LONG });
  const restored = linesSince(outageEnd).filter((l) => /Redis connection restored/.test(l.text));
  r.check(
    "after: 'Redis connection restored' once, new tune + submit ok",
    restored.length === 1 && sub.ack?.ok === true,
    {
      restored: restored.length,
      firstTuneOkMsAfterStart: firstOk,
      submit: sub.ack,
    },
  );
  // Broadcast resumes: some listener sees an onAir that started after recovery.
  const onAirAfter = () =>
    clients.some((c) => c.onAirs().some((e) => e.t > startedAt)) ||
    probe.onAirs().some((e) => e.t > startedAt);
  const resumed = await waitUntil(onAirAfter, 30_000, 'onAir after recovery').then(
    () => true,
    () => false,
  );
  r.check('after: broadcast resumes (an onAir after recovery within 30 s)', resumed, {
    firstOnAirMsAfterStart: Math.min(
      ...[...clients, probe].flatMap((c) =>
        c
          .onAirs()
          .filter((e) => e.t > startedAt)
          .map((e) => e.t - startedAt),
      ),
    ),
  });
  const snap = await adminSnapshot();
  const actual = actualCounts([...clients, probe]);
  const reported = new Map((snap.body?.frequencies ?? []).map((f) => [f.frequency, f.listeners]));
  const mismatch = [...new Set([...actual.keys(), ...reported.keys()])]
    .map((f) => ({ f, actual: actual.get(f) ?? 0, admin: reported.get(f) ?? 0 }))
    .filter((x) => x.actual !== x.admin);
  r.observe('after: admin listeners vs actual sockets (Redis restart may drop or keep keys)', {
    adminTotal: snap.body?.totals.listeners,
    actualTotal: [...actual.values()].reduce((a, b) => a + b, 0),
    mismatch,
    redisDbsize: await redis()
      .dbsize()
      .catch(() => null),
  });
  r.metric(
    'failResponseP95Ms',
    percentile(
      [...tunes, ...submits].map((t) => t.ms),
      95,
    ),
  );
  r.metric(
    'adminP95Ms',
    percentile(
      snaps.map((s) => s.ms),
      95,
    ),
  );
  r.metric('recoveryMs', firstOk);
  closeAll([...clients, probe]);
  return r;
}

// ------------------------------------------------------------------ C2
export async function c2KillMongo(opts: ChaosOptions): Promise<Report> {
  const r = new Report('c2-kill-mongo');
  const F = 99.1;
  await fresh('c2', { BROADCAST_DURATION_SCALE: '0.1', EVENT_TIME_SCALE: '1' }); // LONG = 4.5 s on air
  const { clients } = await openClients(10, 'c2-');
  await tuneAll(clients, () => F);
  const watcher = clients[0];
  const submitted: string[] = [];
  for (let k = 0; k < 5; k++) {
    const s = await watcher.submit({ clientRequestId: requestId('c2'), content: LONG });
    if (s.ack?.ok) submitted.push(s.ack.data.storyId);
  }
  r.observe('5 stories submitted before the outage', { acked: submitted.length });
  const probe = new LoadClient('c2-probe');
  await probe.waitConnected();
  await probe.tune(F);
  const submits: Timed<{ ok: boolean; error?: { code: string } }>[] = [];
  const tunes: Timed<{ ok: boolean; error?: { code: string } }>[] = [];
  let anomalyDuring = false;
  const outageStart = markLog('c2 mongo stop');
  let outageEnd = 0;
  const anomalyClient = new LoadClient('c2-anomaly');
  await anomalyClient.waitConnected();
  await withStopped('mongo', async () => {
    const t0 = now();
    // 104.4 has the cursed-104.4 rule: judging reads Redis only, history write fails (warning).
    const a = await anomalyClient.tune(104.4, 15_000);
    while (now() - t0 < opts.outageMs) {
      submits.push(
        await probe.submit({ clientRequestId: requestId('c2-down'), content: 'down' }, 15_000),
      );
      tunes.push(await probe.tune(tunes.length % 2 ? F : 97.3, 15_000));
      await sleep(1000);
    }
    await probe.tune(F);
    anomalyDuring = a.ack?.ok === true && anomalyClient.anomalies().length > 0;
    outageEnd = markLog('c2 mongo start');
  });
  const startedAt = now();
  const during = linesSince(outageStart, outageEnd);
  r.check(
    'during: submit ack INTERNAL < 5 s',
    submits.every((t) => isInternal(t) && t.ms < 5000),
    {
      n: submits.length,
      ms: summary(submits.map((t) => t.ms)),
    },
  );
  r.check(
    'during: tune ok',
    tunes.every((t) => t.ack?.ok === true),
    {
      n: tunes.length,
      ms: summary(tunes.map((t) => t.ms)),
    },
  );
  r.check('during: anomaly still judged on 104.4', anomalyDuring, {
    anomalies: anomalyClient.anomalies().map((a) => a.payload.kind),
  });
  const airWarn = during.filter((l) => /WARN|ERROR/.test(l.text) && /Broadcast/i.test(l.text));
  r.observe('during: broadcast failure log lines (completeAir/claim)', {
    lines: airWarn.length,
    sample: airWarn.slice(0, 3).map((l) => l.text.slice(-160)),
    allLines: during.length,
  });

  // Recovery: the queue airs to the end; every submitted story airs.
  const aired = () => new Set(watcher.onAirs().map((e) => e.payload.storyId));
  const drained = await waitUntil(
    async () => {
      const s = await adminSnapshot();
      const row = s.body?.frequencies.find((f) => f.frequency === F);
      return (
        submitted.every((id) => aired().has(id)) &&
        !!s.body &&
        !row?.onAir &&
        (row?.queueLength ?? 0) === 0
      );
    },
    90_000,
    'queue drained and all aired',
  ).then(
    () => true,
    () => false,
  );
  const lost = submitted.filter((id) => !aired().has(id));
  const counts = new Map<string, number>();
  for (const e of watcher.onAirs())
    counts.set(e.payload.storyId, (counts.get(e.payload.storyId) ?? 0) + 1);
  const dup = [...counts.values()].filter((n) => n > 1).length;
  const onairKey = await redis().lrange('story:onair:99.1', 0, -1);
  const docs = await (
    await mongo()
  )
    .collection('stories')
    .find({}, { projection: { airedAt: 1 } })
    .toArray();
  r.check('after: every submitted story aired (lost 0)', drained && lost.length === 0, {
    submitted: submitted.length,
    aired: [...aired()].length,
    lost,
    stuckInFlight: onairKey,
    msToDrain: now() - startedAt,
  });
  r.observe('after: duplicate airings (at-least-once, counted only)', { duplicates: dup });
  r.observe('after: Mongo docs with airedAt', {
    docs: docs.length,
    aired: docs.filter((d) => d.airedAt).length,
  });
  const sub = await probe.submit({ clientRequestId: requestId('c2-back'), content: 'back' });
  r.check('after: submit ok', sub.ack?.ok === true, sub.ack ?? sub.error);
  r.metric(
    'submitFailP95Ms',
    percentile(
      submits.map((t) => t.ms),
      95,
    ),
  );
  closeAll([...clients, probe, anomalyClient]);
  return r;
}

// ------------------------------------------------------------------ C3
export async function c3KillServer(): Promise<Report> {
  const r = new Report('c3-kill-server');
  const FREQS = [99.1, 95.1, 92.5];
  const env = { BROADCAST_DURATION_SCALE: '0.2' }; // LONG = 9 s on air
  await fresh('c3', env);
  const { clients } = await openClients(30, 'c3-', { reconnection: true, autoRetune: true });
  await tuneAll(clients, (i) => FREQS[i % 3]);
  const watcher = clients[0]; // on 99.1
  const submitted: string[] = [];
  for (let k = 0; k < 4; k++) {
    const s = await watcher.submit({ clientRequestId: requestId('c3'), content: LONG });
    if (s.ack?.ok) submitted.push(s.ack.data.storyId);
  }
  await sleep(500);
  const pre = await adminSnapshot();
  const row = pre.body?.frequencies.find((f) => f.frequency === 99.1);
  r.observe('before kill: 99.1 on air + queue', {
    onAir: row?.onAir?.storyId ?? null,
    queueLength: row?.queueLength,
  });
  const inFlight = row?.onAir?.storyId ?? null;

  const killAt = now();
  markLog('c3 kill -9');
  await killServer('SIGKILL');
  await startServer({ label: 'c3 restart', env });
  const restartedMs = now() - killAt;
  await waitUntil(
    () => clients.every((c) => c.retunes.some((x) => x.ok && x.t > killAt)),
    30_000,
    'every socket re-tuned',
  ).catch(() => {});
  const recovery = clients.map((c) => {
    const ok = c.retunes.find((x) => x.ok && x.t > killAt);
    return ok ? ok.t - killAt : null;
  });
  const recovered = recovery.filter((x): x is number => x !== null);
  r.check('after: all 30 sockets reconnected and re-tuned', recovered.length === 30, {
    recovered: recovered.length,
    serverReadyMs: restartedMs,
    p50: percentile(recovered, 50),
    max: recovered.length ? Math.max(...recovered) : null,
  });
  const gotSnapshot = clients.filter((c) => c.snapshots().some((e) => e.t > killAt)).length;
  r.check('after: every socket got story:snapshot again', gotSnapshot === 30, { gotSnapshot });
  const on991 = clients.filter((_, i) => i % 3 === 0);
  const gotOnAir = on991.filter((c) => c.onAirs().some((e) => e.t > killAt)).length;
  r.check('after: 99.1 sockets got broadcast:onAir again', gotOnAir === on991.length, {
    gotOnAir,
    of: on991.length,
  });
  // All 4 stories air; the one in flight at the kill is aired again.
  const aired = () => new Set(watcher.onAirs().map((e) => e.payload.storyId));
  await waitUntil(() => submitted.every((id) => aired().has(id)), 90_000, 'all aired').catch(
    () => {},
  );
  const counts = new Map<string, number>();
  for (const e of watcher.onAirs())
    counts.set(e.payload.storyId, (counts.get(e.payload.storyId) ?? 0) + 1);
  const lost = submitted.filter((id) => !aired().has(id));
  r.check('after: lost stories = 0', lost.length === 0, { submitted: submitted.length, lost });
  r.check(
    'after: in-flight story at kill was returned and aired after restart',
    inFlight !== null &&
      watcher.onAirs().some((e) => e.payload.storyId === inFlight && e.t > killAt),
    { inFlight },
  );
  r.observe('after: duplicate airings (at-least-once, counted only)', {
    duplicates: [...counts.entries()].filter(([, n]) => n > 1).map(([id, n]) => ({ id, n })),
  });
  r.metric('recoveryP50Ms', percentile(recovered, 50));
  r.metric('recoveryMaxMs', recovered.length ? Math.max(...recovered) : null);
  closeAll(clients);
  return r;
}

// ------------------------------------------------------------------ C4
export async function c4FlakyNetwork(durationMs = 60_000): Promise<Report> {
  const r = new Report('c4-flaky-network');
  const FREQS = [99.1, 95.1];
  await fresh('c4');
  const { clients } = await openClients(20, 'c4-', { reconnection: true, autoRetune: true });
  await tuneAll(clients, (i) => FREQS[i % 2]);
  // One clientRequestId per socket, resent after every drop.
  const rids = clients.map((_, i) => requestId(`c4-${i}`));
  const sendResults: { ok: boolean; duplicate: boolean | null; code: string | null }[] = [];
  let drops = 0;
  const stopAt = now() + durationMs;
  await Promise.all(
    clients.map(async (c, i) => {
      while (now() < stopAt) {
        await sleep(1000 + Math.random() * 4000);
        if (now() >= stopAt) break;
        // Force-close the engine (like a network drop); socket.io reconnects.
        const dropAt = now();
        c.socket.io.engine?.close();
        drops++;
        // Resend once the client has re-tuned (the web client only submits when tuned).
        await waitUntil(
          () => c.retunes.some((x) => x.t > dropAt),
          10_000,
          'reconnect + re-tune',
        ).catch(() => {});
        const s = await c.submit({ clientRequestId: rids[i], content: `flaky ${i}` });
        sendResults.push({
          ok: s.ack?.ok === true,
          duplicate: s.ack?.ok ? s.ack.data.duplicate : null,
          code: s.ack && !s.ack.ok ? s.ack.error.code : s.error,
        });
      }
    }),
  );
  const endedAt = now();
  log(`c4: ${drops} drops`);
  let convergedMs = -1;
  let last = await adminSnapshot();
  await waitUntil(
    async () => {
      last = await adminSnapshot();
      const actual = actualCounts(clients);
      const ok =
        !!last.body &&
        last.body.totals.listeners === clients.filter((c) => c.socket.connected).length &&
        last.body.frequencies.every((f) => f.listeners === (actual.get(f.frequency) ?? 0));
      if (ok) convergedMs = now() - endedAt;
      return ok;
    },
    5000,
    'admin listeners converge',
  ).catch(() => {});
  r.check('admin listeners = actual connected sockets within 5 s', convergedMs >= 0, {
    convergedMs,
    admin: last.body?.frequencies.map((f) => ({ f: f.frequency, l: f.listeners })),
    actual: Object.fromEntries(actualCounts(clients)),
    connected: clients.filter((c) => c.socket.connected).length,
    drops,
  });
  await sleep(300);
  const actual = actualCounts(clients);
  const wrongLast = clients
    .map((c) => {
      const l = c
        .listeners()
        .filter((e) => e.payload.frequency === c.wanted)
        .at(-1);
      return {
        name: c.name,
        last: l?.payload.count ?? null,
        actual: actual.get(c.wanted ?? 0) ?? 0,
      };
    })
    .filter((x) => x.last !== x.actual);
  r.check("each socket's last radio:listeners = actual count", wrongLast.length === 0, {
    wrong: wrongLast.slice(0, 5),
    wrongCount: wrongLast.length,
  });
  const grouped = await (
    await mongo()
  )
    .collection('stories')
    .aggregate<{ _id: string; n: number }>([
      { $match: { clientRequestId: { $in: rids } } },
      { $group: { _id: '$clientRequestId', n: { $sum: 1 } } },
    ])
    .toArray();
  const extraDocs = grouped.reduce((acc, g) => acc + (g.n - 1), 0);
  r.check('duplicate story documents = 0 (at most one per clientRequestId)', extraDocs === 0, {
    clientRequestIds: rids.length,
    withDocument: grouped.length,
    extraDocs,
    sends: sendResults.length,
    okSends: sendResults.filter((x) => x.ok).length,
    duplicateAcks: sendResults.filter((x) => x.duplicate).length,
    failedCodes: [...new Set(sendResults.filter((x) => !x.ok).map((x) => x.code))],
  });
  const retunes = clients.flatMap((c) => c.retunes);
  r.observe('re-tunes after reconnect', {
    total: retunes.length,
    failed: retunes.filter((x) => !x.ok).length,
    ms: summary(retunes.map((x) => x.ms)),
  });
  closeAll(clients);
  return r;
}
