// Load scenarios L1-L6. Common measurements: connect success rate, connect and ack
// latency percentiles, lost/duplicate events, server RSS (ps) and the admin snapshot
// response time as an outside proxy for the server's event loop delay. The
// generator's own CPU and event loop drift are recorded so a slow generator is not
// mistaken for a slow server.
import { closeAll, openClients, requestId } from '../client.ts';
import {
  killServer,
  log,
  mongo,
  now,
  resetStores,
  rssMb,
  sleep,
  startServer,
  type ServerHandle,
} from '../harness.ts';
import { adminSnapshot, generatorCpu, percentile, Report, summary } from '../stats.ts';

// Frequencies without a frequency-specific anomaly rule (104.4 is cursed-104.4).
const FREQS = [
  88.1, 89.1, 90.1, 91.1, 92.5, 93.1, 94.1, 95.1, 96.1, 97.3, 98.1, 99.1, 100.1, 101.1, 102.1,
  103.1, 105.1, 106.1, 107.1, 107.9,
];
const pick = () => FREQS[Math.floor(Math.random() * FREQS.length)];

async function fresh(label: string, env: Record<string, string> = {}): Promise<ServerHandle> {
  await killServer();
  await resetStores();
  return startServer({ label, env });
}

// Samples server RSS and admin snapshot time every second, plus the generator's
// event loop drift (how late a 50 ms timer fires).
function monitor(pid: number) {
  const rss: number[] = [];
  const adminMs: number[] = [];
  let drift = 0;
  let last = now();
  const lag = setInterval(() => {
    const t = now();
    drift = Math.max(drift, t - last - 50);
    last = t;
  }, 50);
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const m = rssMb(pid);
      if (m !== null) rss.push(m);
      adminMs.push((await adminSnapshot(10_000)).ms);
      await sleep(1000);
    }
  })();
  const cpu = generatorCpu();
  return async () => {
    stopped = true;
    clearInterval(lag);
    await loop;
    return {
      serverRssMaxMb: rss.length ? Math.max(...rss) : null,
      adminSnapshotMs: summary(adminMs),
      generatorCpuPct: cpu(),
      generatorMaxDriftMs: drift,
    };
  };
}

interface ConnectRun {
  n: number;
  connectOk: number;
  connectRate: number;
  connectMs: ReturnType<typeof summary>;
  tuneOk: number;
  tuneMs: ReturnType<typeof summary>;
  failures: string[];
  monitor: Awaited<ReturnType<ReturnType<typeof monitor>>>;
}

// Connect n sockets, tune each to a random frequency (all at once), hold, close.
async function connectRun(n: number, holdMs: number): Promise<ConnectRun> {
  const server = await fresh(`connect-${n}`);
  const stop = monitor(server.pid);
  const { clients, connectMs, failures } = await openClients(n, `l-${n}-`);
  const connected = clients.filter((c) => c.socket.connected);
  const tunes = await Promise.all(connected.map((c) => c.tune(pick())));
  await sleep(holdMs);
  const mon = await stop();
  closeAll(clients);
  const tuneOk = tunes.filter((t) => t.ack?.ok).length;
  const result: ConnectRun = {
    n,
    connectOk: connected.length,
    connectRate: connected.length / n,
    connectMs: summary(connectMs),
    tuneOk,
    tuneMs: summary(tunes.filter((t) => t.ack?.ok).map((t) => t.ms)),
    failures: [
      ...new Set([...failures, ...tunes.filter((t) => !t.ack?.ok).map((t) => t.error ?? 'nack')]),
    ].slice(0, 5),
    monitor: mon,
  };
  log(`connect-${n}: ${JSON.stringify({ ...result, failures: undefined })}`);
  await sleep(500);
  return result;
}

// ------------------------------------------------------------------ L1
export async function l1ConnectN(ns: number[]): Promise<Report> {
  const r = new Report('l1-connect-n');
  const runs: ConnectRun[] = [];
  for (const n of ns) {
    const run = await connectRun(n, 10_000);
    runs.push(run);
    r.check(`N=${n}: all connect and tune`, run.connectOk === n && run.tuneOk === n, {
      connectRate: run.connectRate,
      tuneOk: run.tuneOk,
      failures: run.failures,
    });
    r.observe(`N=${n}: latency (ms)`, { connect: run.connectMs, tune: run.tuneMs });
    r.observe(`N=${n}: server / generator`, run.monitor);
  }
  r.metric('runs', runs);
  return r;
}

// ------------------------------------------------------------------ L2
export async function l2TuneStorm(n = 50, rounds = 20): Promise<Report> {
  const r = new Report('l2-tune-storm');
  const server = await fresh('tune-storm');
  const stop = monitor(server.pid);
  const { clients } = await openClients(n, 'ts-');
  const acks: number[] = [];
  let failed = 0;
  await Promise.all(
    clients.map(async (c) => {
      for (let k = 0; k < rounds; k++) {
        const t = await c.tune(pick());
        if (t.ack?.ok) acks.push(t.ms);
        else failed++;
      }
    }),
  );
  await sleep(1000);
  const mon = await stop();
  const actual = new Map<number, number>();
  for (const c of clients) actual.set(c.wanted!, (actual.get(c.wanted!) ?? 0) + 1);
  const snap = await adminSnapshot();
  const rows = snap.body?.frequencies ?? [];
  const wrongRows = [...new Set([...actual.keys(), ...rows.map((x) => x.frequency)])]
    .map((f) => ({
      f,
      actual: actual.get(f) ?? 0,
      admin: rows.find((x) => x.frequency === f)?.listeners ?? 0,
    }))
    .filter((x) => x.actual !== x.admin);
  r.check(`${n * rounds} tunes all ok`, failed === 0, { failed, ms: summary(acks) });
  r.check('admin totals.listeners = sockets', snap.body?.totals.listeners === n, {
    admin: snap.body?.totals.listeners,
    sockets: n,
  });
  r.check('admin per-frequency listeners = actual', wrongRows.length === 0, { wrongRows });
  const wrongLast = clients
    .map((c) => ({
      name: c.name,
      f: c.wanted,
      last:
        c
          .listeners()
          .filter((e) => e.payload.frequency === c.wanted)
          .at(-1)?.payload.count ?? null,
      actual: actual.get(c.wanted!) ?? 0,
    }))
    .filter((x) => x.last !== x.actual);
  r.check("each socket's last radio:listeners for its frequency = actual", wrongLast.length === 0, {
    wrongCount: wrongLast.length,
    sample: wrongLast.slice(0, 5),
  });
  r.observe('server / generator', mon);
  r.metric('tuneMs', summary(acks));
  closeAll(clients);
  return r;
}

// ------------------------------------------------------------------ L3
export async function l3StoryBurst(sockets = 100, perSocket = 10): Promise<Report> {
  const r = new Report('l3-story-burst');
  // Scale 1: every story stays on air for >= 8 s, so none finishes during the check
  // and queued + on air must add up to the number submitted.
  const server = await fresh('story-burst', { BROADCAST_DURATION_SCALE: '1' });
  const stop = monitor(server.pid);
  const { clients } = await openClients(sockets, 'sb-');
  const freqs = FREQS.slice(0, 10);
  await Promise.all(clients.map((c, i) => c.tune(freqs[i % freqs.length])));
  const t0 = now();
  const results = (
    await Promise.all(
      clients.map((c, i) =>
        Promise.all(
          Array.from({ length: perSocket }, (_, k) =>
            c.submit({ clientRequestId: requestId(`sb-${i}-${k}`), content: `burst ${i}-${k}` }),
          ),
        ),
      ),
    )
  ).flat();
  const burstMs = now() - t0;
  await sleep(1000);
  const mon = await stop();
  const total = sockets * perSocket;
  const ok = results.filter((x) => x.ack?.ok);
  r.check(`${total} submits: ack success rate 100 %`, ok.length === total, {
    ok: ok.length,
    errors: [
      ...new Set(
        results
          .filter((x) => !x.ack?.ok)
          .map((x) => (x.ack && !x.ack.ok ? x.ack.error.code : x.error)),
      ),
    ],
  });
  r.observe('submit ack latency (ms)', { ...summary(ok.map((x) => x.ms)), burstMs });
  const docs = await (await mongo()).collection('stories').countDocuments();
  r.check(`Mongo frequency_itest stories = ${total}`, docs === total, { docs });
  const snap = await adminSnapshot();
  const queued = snap.body?.totals.queued ?? -1;
  const onAir = snap.body?.totals.onAir ?? -1;
  r.check(`queued + on air = ${total}`, queued + onAir === total, { queued, onAir });
  // Every socket hears every story submitted on its frequency.
  const perFreq = new Map<number, number>();
  for (const x of ok)
    perFreq.set(
      x.ack!.ok ? x.ack!.data.frequency : 0,
      (perFreq.get(x.ack!.ok ? x.ack!.data.frequency : 0) ?? 0) + 1,
    );
  const expected = clients.reduce((acc, c) => acc + (perFreq.get(c.wanted!) ?? 0), 0);
  const received = clients.reduce(
    (acc, c) => acc + new Set(c.submitteds().map((e) => e.payload.storyId)).size,
    0,
  );
  const raw = clients.reduce((acc, c) => acc + c.submitteds().length, 0);
  r.check('story:submitted received = expected (same-frequency listeners)', received === expected, {
    expected,
    receivedDistinct: received,
    raw,
  });
  r.observe('server / generator', mon);
  r.metric('submitMs', summary(ok.map((x) => x.ms)));
  closeAll(clients);
  return r;
}

// ------------------------------------------------------------------ L4
export async function l4DuplicateStory(n = 20): Promise<Report> {
  const r = new Report('l4-duplicate-story');
  await fresh('duplicate-story');
  const { clients } = await openClients(n, 'dup-');
  await Promise.all(clients.map((c) => c.tune(99.1)));
  const id = requestId('dup');
  const results = await Promise.all(
    clients.map((c) => c.submit({ clientRequestId: id, content: 'same' })),
  );
  const oks = results.flatMap((x) => (x.ack?.ok ? [x.ack.data] : []));
  const docs = await (await mongo()).collection('stories').countDocuments({ clientRequestId: id });
  r.check('one Mongo document', docs === 1, { docs });
  r.check(
    `all ${n} acks ok with the same storyId`,
    oks.length === n && new Set(oks.map((x) => x.storyId)).size === 1,
    {
      ok: oks.length,
      storyIds: [...new Set(oks.map((x) => x.storyId))],
      errors: results.filter((x) => !x.ack?.ok).map((x) => x.ack ?? x.error),
    },
  );
  r.check(`duplicate:true = ${n - 1}`, oks.filter((x) => x.duplicate).length === n - 1, {
    duplicate: oks.filter((x) => x.duplicate).length,
  });
  await sleep(300);
  const submitted = clients[0]
    .submitteds()
    .filter((e) => oks.some((x) => x.storyId === e.payload.storyId));
  r.observe('story:submitted broadcasts for it (expected 1 per listener)', {
    onFirstSocket: submitted.length,
  });
  r.observe('ack latency (ms)', summary(results.map((x) => x.ms)));
  closeAll(clients);
  return r;
}

// ------------------------------------------------------------------ L5
export async function l5AnomalyFanout(n = 100): Promise<Report> {
  const r = new Report('l5-anomaly-fanout');
  // EVENT_TIME_SCALE=1: the whisper lasts 9 s, so the 5 s window sees one anomaly.
  await fresh('anomaly-fanout', { EVENT_TIME_SCALE: '1', EVENT_TICK_MS: '500' });
  const { clients } = await openClients(n, 'an-');
  const kstHour = (new Date().getUTCHours() + 9) % 24;
  await Promise.all(clients.map((c) => c.tune(104.4)));
  await sleep(5000);
  const per = clients.map((c) => {
    const ids = c.anomalies().map((e) => e.payload.anomalyId);
    return { raw: ids.length, distinct: new Set(ids).size, ids: [...new Set(ids)] };
  });
  const allIds = new Set(per.flatMap((p) => p.ids));
  const docs = await (
    await mongo()
  )
    .collection<{ ruleId: string; listenerCount: number }>('anomalies')
    .find({ frequency: 104.4 })
    .toArray();
  r.check(
    'every socket got the anomaly (distinct anomalyId per socket = 1)',
    per.every((p) => p.distinct === 1) && allIds.size === 1,
    {
      distinctPerSocket: summary(per.map((p) => p.distinct)),
      anomalyIds: [...allIds],
      kinds: [...new Set(clients.flatMap((c) => c.anomalies().map((e) => e.payload.kind)))],
      kstHour,
    },
  );
  r.observe('raw anomaly events per socket (before dedupe)', {
    ...summary(per.map((p) => p.raw)),
    total: per.reduce((a, p) => a + p.raw, 0),
    socketsWithDuplicates: per.filter((p) => p.raw > p.distinct).length,
  });
  r.check('Mongo anomalies history = 1 for 104.4', docs.length === 1, {
    docs: docs.map((d) => ({ ruleId: d.ruleId, listenerCount: d.listenerCount })),
  });
  closeAll(clients);
  return r;
}

// ------------------------------------------------------------------ L6
export async function l6FindLimit(start = 1000, step = 500, max = 3000): Promise<Report> {
  const r = new Report('l6-find-limit');
  const runs: ConnectRun[] = [];
  let limit: number | null = null;
  for (let n = start; n <= max; n += step) {
    const run = await connectRun(n, 3000);
    runs.push(run);
    r.observe(`N=${n}`, {
      connectRate: run.connectRate,
      connectP95: run.connectMs.p95,
      tuneP50: run.tuneMs.p50,
      tuneP95: run.tuneMs.p95,
      tuneP99: run.tuneMs.p99,
      rssMb: run.monitor.serverRssMaxMb,
      adminP95: run.monitor.adminSnapshotMs.p95,
      genCpu: run.monitor.generatorCpuPct,
      genDrift: run.monitor.generatorMaxDriftMs,
    });
    if ((run.tuneMs.p95 ?? 0) > 500 || run.connectRate < 0.99) {
      limit = n;
      break;
    }
  }
  r.observe('limit (first N with tune p95 > 500 ms or connect failure > 1 %)', {
    limit: limit ?? `not reached up to ${max}`,
  });
  r.metric(
    'runs',
    runs.map((x) => ({ ...x, failures: x.failures })),
  );
  r.metric('tuneP95ByN', Object.fromEntries(runs.map((x) => [x.n, x.tuneMs.p95])));
  void percentile;
  return r;
}
