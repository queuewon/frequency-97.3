import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { AdminHistory, AdminSnapshot, AnomalyRecord } from '@frequency/contracts';
import { BroadcastService } from '../broadcast';
import { EventService } from '../event';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import { buildSnapshot } from './admin.domain';
import { ADMIN_HISTORY_TIMEOUT_MS, ADMIN_OPTIONS, type AdminOptions } from './admin.options';

type HistoryOutcome =
  { kind: 'ok'; items: AnomalyRecord[] } | { kind: 'error'; error: unknown } | { kind: 'timeout' };

// Builds the admin snapshot from each module's read-only public API. admin
// never reads Redis keys or Mongo collections itself: the module that owns a
// key is the only place that knows its shape.
//
// Single-instance premise: listener sets, broadcasts and alone timers are
// those of this process (same as the modules it reads).
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  private readonly now: () => Date;
  private readonly historyTimeoutMs: number;

  constructor(
    private readonly radio: RadioService,
    private readonly story: StoryService,
    private readonly broadcast: BroadcastService,
    private readonly event: EventService,
    @Optional() @Inject(ADMIN_OPTIONS) options?: AdminOptions,
  ) {
    this.now = options?.now ?? (() => new Date());
    this.historyTimeoutMs = options?.historyTimeoutMs ?? ADMIN_HISTORY_TIMEOUT_MS;
  }

  // Gather everything and build the snapshot (admin.domain buildSnapshot).
  // - Redis-backed reads (radio.listListeners, story.listQueueLengths,
  //   event.inspect) run with Promise.all; any failure is thrown (the
  //   controller turns it into 503).
  // - broadcast.listCurrent is synchronous memory.
  // - event.listRecent(historyLimit) races ADMIN_HISTORY_TIMEOUT_MS: timeout ->
  //   history { ok: false, error: 'TIMEOUT' }, Mongo error -> 'MONGO_UNAVAILABLE'
  //   (one warning line). Never thrown: a Mongo outage must not take the
  //   monitoring screen down. The timer is cleared and a late rejection is
  //   handled, so nothing leaks as an unhandled rejection.
  async snapshot(historyLimit: number): Promise<AdminSnapshot> {
    // Started first so the Mongo read overlaps the Redis reads. It never
    // rejects, so a Redis failure below leaves nothing unhandled.
    const history = this.readHistory(historyLimit);
    const [listeners, queues, events] = await Promise.all([
      this.radio.listListeners(),
      this.story.listQueueLengths(),
      this.event.inspect(),
    ]);
    const onAir = this.broadcast.listCurrent();
    return buildSnapshot({
      now: this.now(),
      listeners,
      queues,
      onAir,
      events,
      history: await history,
    });
  }

  // event.listRecent raced against historyTimeoutMs. Never rejects.
  private async readHistory(limit: number): Promise<AdminHistory> {
    let timer: NodeJS.Timeout | undefined;
    // Both branches of then() are handled here, so a rejection that arrives
    // after the timeout won is not an unhandled rejection.
    const read: Promise<HistoryOutcome> = Promise.resolve()
      .then(() => this.event.listRecent(limit))
      .then(
        (items): HistoryOutcome => ({ kind: 'ok', items }),
        (error: unknown): HistoryOutcome => ({ kind: 'error', error }),
      );
    const timeout = new Promise<HistoryOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), this.historyTimeoutMs);
    });
    let outcome: HistoryOutcome;
    try {
      outcome = await Promise.race([read, timeout]);
    } finally {
      clearTimeout(timer);
    }

    switch (outcome.kind) {
      case 'ok':
        return { ok: true, items: outcome.items };
      case 'timeout':
        this.logger.warn(`history read timed out after ${this.historyTimeoutMs} ms`);
        return { ok: false, error: 'TIMEOUT' };
      case 'error':
        this.logger.warn(`history read failed: ${errorMessage(outcome.error)}`);
        return { ok: false, error: 'MONGO_UNAVAILABLE' };
    }
  }
}

// One line: Mongo errors carry a multi-line topology description in their
// stack, which must not flood the log on every 2 s poll.
function errorMessage(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.split('\n', 1)[0];
}
