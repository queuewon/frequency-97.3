import { Inject, Injectable, Optional } from '@nestjs/common';
import type { AdminSnapshot } from '@frequency/contracts';
import { BroadcastService } from '../broadcast';
import { EventService } from '../event';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import { ADMIN_OPTIONS, type AdminOptions } from './admin.options';

// Builds the admin snapshot from each module's read-only public API. admin
// never reads Redis keys or Mongo collections itself: the module that owns a
// key is the only place that knows its shape.
//
// Single-instance premise: listener sets, broadcasts and alone timers are
// those of this process (same as the modules it reads).
@Injectable()
export class AdminService {
  constructor(
    private readonly radio: RadioService,
    private readonly story: StoryService,
    private readonly broadcast: BroadcastService,
    private readonly event: EventService,
    @Optional() @Inject(ADMIN_OPTIONS) private readonly options?: AdminOptions,
  ) {}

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
  snapshot(historyLimit: number): Promise<AdminSnapshot> {
    void historyLimit;
    void this.radio;
    void this.story;
    void this.broadcast;
    void this.event;
    void this.options;
    throw new Error('not implemented');
  }
}
