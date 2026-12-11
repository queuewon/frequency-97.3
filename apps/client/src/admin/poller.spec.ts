import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SnapshotResult } from './api';
import { ADMIN_POLL_INTERVAL_MS, createPoller, type PollStatus } from './poller';
import { emptySnapshot } from './testing/fixtures';

const ok: SnapshotResult = { kind: 'ok', snapshot: emptySnapshot(), receivedAt: 0 };
const network: SnapshotResult = { kind: 'network', reason: 'down' };

// A load() whose responses the test resolves by hand.
function manualLoad() {
  const pending: ((result: SnapshotResult) => void)[] = [];
  const load = vi.fn(() => new Promise<SnapshotResult>((resolve) => pending.push(resolve)));
  return {
    load,
    async respond(result: SnapshotResult) {
      const resolve = pending.shift();
      if (!resolve) throw new Error('no request in flight');
      resolve(result);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

function setup(load: () => Promise<SnapshotResult>) {
  const results: [SnapshotResult, PollStatus][] = [];
  const poller = createPoller({
    load,
    onResult: (result, status) => results.push([result, status]),
  });
  return { poller, results };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createPoller', () => {
  it('polls right away and then every interval after each response', async () => {
    const load = vi.fn(() => Promise.resolve(ok));
    const { poller, results } = setup(load);
    poller.start();
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS - 1);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS);
    expect(load).toHaveBeenCalledTimes(3);
    poller.stop();
    expect(poller.running).toBe(false);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual([ok, { consecutiveFailures: 0, stopped: false }]);
  });

  it('does not overlap a slow request with the next one', async () => {
    const manual = manualLoad();
    const { poller } = setup(manual.load);
    poller.start();
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS * 5);
    expect(manual.load).toHaveBeenCalledTimes(1);
    await manual.respond(ok);
    expect(manual.load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS);
    expect(manual.load).toHaveBeenCalledTimes(2);
    poller.stop();
  });

  it('keeps polling after failures and counts them in a row', async () => {
    const manual = manualLoad();
    const { poller, results } = setup(manual.load);
    poller.start();
    await manual.respond(network);
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS);
    await manual.respond({ kind: 'unavailable' });
    expect(poller.consecutiveFailures).toBe(2);
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS);
    await manual.respond(ok);
    expect(results.map(([, status]) => status)).toEqual([
      { consecutiveFailures: 1, stopped: false },
      { consecutiveFailures: 2, stopped: false },
      { consecutiveFailures: 0, stopped: false },
    ]);
    expect(poller.running).toBe(true);
    poller.stop();
  });

  it('treats a throwing load as a network failure', async () => {
    const { poller, results } = setup(() => Promise.reject(new Error('boom')));
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(results[0]).toEqual([
      { kind: 'network', reason: 'boom' },
      { consecutiveFailures: 1, stopped: false },
    ]);
    poller.stop();
  });

  it.each(['unauthorized', 'disabled'] as const)('stops and reports on %s', async (kind) => {
    const load = vi.fn(() => Promise.resolve<SnapshotResult>({ kind }));
    const { poller, results } = setup(load);
    poller.start();
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS * 3);
    expect(load).toHaveBeenCalledTimes(1);
    expect(results).toEqual([[{ kind }, { consecutiveFailures: 1, stopped: true }]]);
    expect(poller.running).toBe(false);
  });

  it('stop() cancels the next poll, drops an in-flight response and is safe twice', async () => {
    const manual = manualLoad();
    const { poller, results } = setup(manual.load);
    poller.start();
    poller.stop();
    poller.stop();
    await manual.respond(ok);
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS * 3);
    expect(results).toEqual([]);
    expect(manual.load).toHaveBeenCalledTimes(1);
  });

  it('stop() between polls cancels the pending timer', async () => {
    const load = vi.fn(() => Promise.resolve(ok));
    const { poller } = setup(load);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    poller.stop();
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS * 3);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('start() is a no-op while running and restarts with a fresh count after stop', async () => {
    const manual = manualLoad();
    const { poller, results } = setup(manual.load);
    poller.start();
    poller.start();
    expect(manual.load).toHaveBeenCalledTimes(1);
    await manual.respond(network);
    poller.stop();
    poller.start();
    expect(poller.consecutiveFailures).toBe(0);
    await manual.respond(network);
    expect(results.at(-1)?.[1]).toEqual({ consecutiveFailures: 1, stopped: false });
    poller.stop();
  });

  it('can be stopped from inside onResult', async () => {
    const load = vi.fn(() => Promise.resolve(ok));
    const poller = createPoller({ load, onResult: () => poller.stop() });
    poller.start();
    await vi.advanceTimersByTimeAsync(ADMIN_POLL_INTERVAL_MS * 3);
    expect(load).toHaveBeenCalledTimes(1);
    expect(poller.running).toBe(false);
  });
});
