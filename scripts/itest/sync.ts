// Stage 9 integration checks 33-38: startup wait and the story:snapshot sent on tune.
// Same environment as the other items: PORT 3999, Redis db 15, Mongo frequency_itest,
// BROADCAST_DURATION_SCALE=0.05, EVENT_TIME_SCALE=0.1, EVENT_TICK_MS=500.
// Frequencies used here (99.1, 95.1, 88.1, 92.5) have no anomaly rule.
import {
  check,
  Client,
  connect,
  killServer,
  lists,
  mark,
  now,
  resetStores,
  rid,
  sleep,
  startServer,
  type StorySnapshotPayload,
} from './lib.ts';

const LONG = 'L'.repeat(500); // 45000 * 0.05 = 2250 ms on air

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

const ids = (s: StorySnapshotPayload | undefined) => (s ? s.recent.map((r) => r.storyId) : []);

async function submitOk(c: Client, content: string, clientRequestId = rid('sync')) {
  const ack = await c.submit({ clientRequestId, content });
  if (!ack.ok) throw new Error(`submit failed: ${JSON.stringify(ack)}`);
  return { ...ack.data, clientRequestId };
}

// Tune and return the snapshot that arrived for this tune together with its order
// against the ack (the snapshot must arrive before the ack).
async function tuneWithSnapshot(c: Client, frequency: number) {
  const before = c.snapshots().length;
  const { ack, seq } = await c.tuneTimed(frequency);
  const snaps = c.snapshots().slice(before);
  const snap = snaps.at(-1);
  return {
    ack,
    snap: snap?.payload,
    snapshotsForThisTune: snaps.length,
    beforeAck: !!snap && snap.seq < seq,
  };
}

// ---------------------------------------------------------------- 33
async function item33() {
  const I = '33';
  const rounds: { round: number; connected: number; failed: string[]; ms: number }[] = [];
  for (let round = 1; round <= 5; round++) {
    // fresh() kills the previous server, so rounds 2-5 are restarts.
    await fresh(`[33] startup wait round ${round}`);
    const t = now();
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => connect(`S${round}-${i}`)),
    );
    const ok = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    rounds.push({
      round,
      connected: ok.length,
      failed: settled
        .filter((s): s is PromiseRejectedResult => s.status === 'rejected')
        .map((s) => String(s.reason)),
      ms: now() - t,
    });
    closeAll(...ok);
  }
  check(
    I,
    '10 sockets right after startup all connect, 5 rounds (with restarts)',
    rounds.every((r) => r.connected === 10),
    rounds,
  );
}

// ---------------------------------------------------------------- 34
async function item34() {
  const I = '34';
  await fresh('[34] snapshot basic');
  const a = await connect('A');
  await a.tune(99.1);
  const s1 = await submitOk(a, LONG);
  const s2 = await submitOk(a, LONG);
  await a.waitFor(() => a.submitteds().length >= 2, 2000, 'two story:submitted');
  const lastSubmitted = a.submitteds().at(-1)!.payload;
  const state = await lists('99.1');

  const b = await connect('B');
  const r = await tuneWithSnapshot(b, 99.1);
  const order = b.events
    .filter((e) => e.seq <= (b.snapshots().at(-1)?.seq ?? 0) + 1)
    .map((e) => e.event);
  check(I, 'tune ack ok', r.ack.ok, r.ack);
  check(
    I,
    'story:snapshot arrives before the tune ack (exactly one)',
    r.beforeAck && r.snapshotsForThisTune === 1,
    {
      beforeAck: r.beforeAck,
      count: r.snapshotsForThisTune,
      eventOrder: [...order, 'ack'],
    },
  );
  check(
    I,
    'recent = 2 items, newest first',
    JSON.stringify(ids(r.snap)) === JSON.stringify([s2.storyId, s1.storyId]),
    { recent: ids(r.snap), submitted: [s1.storyId, s2.storyId] },
  );
  const queueAtTune = state.queue.length;
  check(
    I,
    'queueLength = last story:submitted queueLength (= Redis queue length)',
    r.snap?.queueLength === lastSubmitted.queueLength && r.snap?.queueLength === queueAtTune,
    {
      snapshot: r.snap?.queueLength,
      lastSubmitted: lastSubmitted.queueLength,
      redisQueue: state.queue,
      redisOnAir: state.onair,
      note: 'A listens, so the first story went on air (onair list) and is not counted',
    },
  );
  closeAll(a, b);
}

// ---------------------------------------------------------------- 35
async function item35() {
  const I = '35';
  await fresh('[35] snapshot limit + duplicates');
  const a = await connect('A');
  await a.tune(95.1);
  const subs = [];
  for (let i = 0; i < 5; i++) subs.push(await submitOk(a, `story ${i}`));
  const newest3 = subs
    .slice(-3)
    .reverse()
    .map((s) => s.storyId);
  const b = await connect('B');
  const rb = await tuneWithSnapshot(b, 95.1);
  check(
    I,
    '5 submitted -> recent is the newest 3, newest first',
    JSON.stringify(ids(rb.snap)) === JSON.stringify(newest3),
    {
      recent: ids(rb.snap),
      expected: newest3,
    },
  );
  const dup = await a.submit({ clientRequestId: subs[4]!.clientRequestId, content: 'story 4' });
  const dupOld = await a.submit({ clientRequestId: subs[0]!.clientRequestId, content: 'story 0' });
  const c = await connect('C');
  const rc = await tuneWithSnapshot(c, 95.1);
  check(
    I,
    'duplicate resubmits (newest and oldest clientRequestId) do not change recent',
    dup.ok &&
      dup.data.duplicate &&
      dupOld.ok &&
      dupOld.data.duplicate &&
      JSON.stringify(ids(rc.snap)) === JSON.stringify(newest3),
    { dup: dup.ok && dup.data, dupOld: dupOld.ok && dupOld.data, recent: ids(rc.snap) },
  );
  closeAll(a, b, c);
}

// ---------------------------------------------------------------- 36
async function item36() {
  const I = '36';
  await fresh('[36] snapshot per frequency');
  const a = await connect('A');
  await a.tune(99.1);
  await submitOk(a, 'on 99.1 #1');
  await submitOk(a, 'on 99.1 #2');
  await a.tune(88.1);
  const s881 = await submitOk(a, 'on 88.1');
  const b = await connect('B');
  const r881 = await tuneWithSnapshot(b, 88.1);
  check(
    I,
    '88.1 tune -> only 88.1 stories',
    r881.snap?.frequency === 88.1 &&
      JSON.stringify(ids(r881.snap)) === JSON.stringify([s881.storyId]) &&
      r881.snap.recent.every((x) => x.frequency === 88.1),
    r881.snap,
  );
  const c = await connect('C');
  const empty = await tuneWithSnapshot(c, 92.5);
  check(
    I,
    'empty frequency 92.5 -> recent [], queueLength 0',
    empty.snap?.frequency === 92.5 &&
      empty.snap.recent.length === 0 &&
      empty.snap.queueLength === 0,
    empty.snap,
  );
  closeAll(a, b, c);
}

// ---------------------------------------------------------------- 37
async function item37() {
  const I = '37';
  await fresh('[37] snapshot after reconnect');
  const a = await connect('A');
  await a.tune(99.1);
  const first = await submitOk(a, 'before reconnect');
  const b = await connect('B');
  const r1 = await tuneWithSnapshot(b, 99.1);
  b.socket.disconnect();
  await sleep(200);
  const second = await submitOk(a, 'while B was away');
  b.socket.connect();
  await b.connected();
  const r2 = await tuneWithSnapshot(b, 99.1);
  check(
    I,
    'after disconnect + reconnect + re-tune, a new snapshot arrives with the story submitted while away',
    r1.snap !== undefined &&
      r2.snap !== undefined &&
      r2.beforeAck &&
      JSON.stringify(ids(r2.snap)) === JSON.stringify([second.storyId, first.storyId]),
    { first: ids(r1.snap), second: ids(r2.snap), totalSnapshots: b.snapshots().length },
  );
  closeAll(a, b);
}

// ---------------------------------------------------------------- 38
async function item38() {
  const I = '38';
  await fresh('[38] tune vs submit race');
  const sub = await connect('B');
  await sub.tune(99.1);
  const rounds: { round: number; via: string }[] = [];
  const missing: unknown[] = [];
  for (let round = 1; round <= 20; round++) {
    const a = await connect(`A${round}`);
    // Offset the submit by 0-20 ms (alternating sides) so both orders get exercised:
    // submit lands before the snapshot read, or after A joined the room.
    const offset = Math.floor(Math.random() * 21);
    const [r, s] = await Promise.all([
      round % 2 ? sleep(offset).then(() => tuneWithSnapshot(a, 99.1)) : tuneWithSnapshot(a, 99.1),
      round % 2
        ? submitOk(sub, `race ${round}`)
        : sleep(offset).then(() => submitOk(sub, `race ${round}`)),
    ]);
    // Let a story:submitted that went out after the ack arrive.
    await sleep(150);
    const inSnapshot = ids(r.snap).includes(s.storyId);
    const inEvents = a.submitteds().some((e) => e.payload.storyId === s.storyId);
    const merged = new Set([...ids(r.snap), ...a.submitteds().map((e) => e.payload.storyId)]);
    if (!merged.has(s.storyId)) missing.push({ round, storyId: s.storyId, snap: ids(r.snap) });
    rounds.push({
      round,
      via: inSnapshot && inEvents ? 'both' : inSnapshot ? 'snapshot' : inEvents ? 'event' : 'none',
    });
    a.close();
  }
  const tally = rounds.reduce<Record<string, number>>((acc, r) => {
    acc[r.via] = (acc[r.via] ?? 0) + 1;
    return acc;
  }, {});
  check(
    I,
    '20 races: snapshot ∪ story:submitted always has the concurrent story',
    missing.length === 0,
    {
      tally,
      missing,
    },
  );
  sub.close();
}

export const syncItems: Record<string, () => Promise<void>> = {
  '33': item33,
  '34': item34,
  '35': item35,
  '36': item36,
  '37': item37,
  '38': item38,
};
