import type { SnapshotResult } from './api';

// Polls the admin snapshot with a setTimeout chain: the next request is scheduled only after the
// previous result was handled, so a slow response never overlaps the next request.
// unauthorized and disabled stop polling (retrying cannot fix them); every other failure keeps
// polling, since the next full snapshot repairs anything that was missed.

export const ADMIN_POLL_INTERVAL_MS = 2_000;

export interface PollerTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PollStatus {
  // Failed polls in a row since the last ok (0 after an ok).
  consecutiveFailures: number;
  // true when this result stopped the poller (unauthorized or disabled).
  stopped: boolean;
}

export interface PollerOptions {
  load: () => Promise<SnapshotResult>;
  onResult: (result: SnapshotResult, status: PollStatus) => void;
  intervalMs?: number;
  timers?: PollerTimers;
}

export interface Poller {
  // Polls right away, then every intervalMs. No-op while already running.
  start(): void;
  // Cancels the pending timer and ignores an in-flight response. Safe to call more than once.
  stop(): void;
  readonly running: boolean;
  readonly consecutiveFailures: number;
}

const defaultTimers: PollerTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function isStoppingResult(result: SnapshotResult): boolean {
  return result.kind === 'unauthorized' || result.kind === 'disabled';
}

export function createPoller(options: PollerOptions): Poller {
  const intervalMs = options.intervalMs ?? ADMIN_POLL_INTERVAL_MS;
  const timers = options.timers ?? defaultTimers;
  let running = false;
  let failures = 0;
  let timer: unknown = null;
  // Bumped by stop() and start() so a response from an earlier run is dropped.
  let generation = 0;

  async function poll(runId: number): Promise<void> {
    timer = null;
    let result: SnapshotResult;
    try {
      result = await options.load();
    } catch (err) {
      result = { kind: 'network', reason: err instanceof Error ? err.message : String(err) };
    }
    if (runId !== generation) return;
    failures = result.kind === 'ok' ? 0 : failures + 1;
    const stopping = isStoppingResult(result);
    if (stopping) {
      running = false;
      generation += 1;
    } else {
      timer = timers.setTimeout(() => void poll(runId), intervalMs);
    }
    options.onResult(result, { consecutiveFailures: failures, stopped: stopping });
  }

  return {
    start() {
      if (running) return;
      running = true;
      failures = 0;
      generation += 1;
      void poll(generation);
    },
    stop() {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      if (!running) return;
      running = false;
      generation += 1;
    },
    get running() {
      return running;
    },
    get consecutiveFailures() {
      return failures;
    },
  };
}
