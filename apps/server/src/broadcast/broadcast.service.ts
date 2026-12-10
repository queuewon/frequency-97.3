import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { BroadcastEndedPayload, BroadcastOnAirPayload } from '@frequency/contracts';
import { RadioService } from '../radio';
import { StoryService } from '../story';

// Receives broadcast lifecycle events. The gateway subscribes one listener and
// relays each call to the frequency's Socket.IO room; this module itself does
// not know about Socket.IO.
export interface BroadcastListener {
  // A story started airing on payload.frequency.
  onAir(payload: BroadcastOnAirPayload): void;
  // The story payload.storyId finished airing normally on payload.frequency.
  onEnded(payload: BroadcastEndedPayload): void;
}

// Per-frequency broadcast scheduler: at most one story on air per frequency;
// when it ends, the next one is claimed from the story queue.
//
// Single-instance assumption: the "on air" state and its timers live in this
// process's memory. Running two servers would air the same queue twice; a
// multi-instance setup needs a Redis lock or a dedicated scheduler process.
//
// A broadcast starts only through kick(): after a new story is submitted,
// after a socket tunes in, and for each frequency returned by story.recover()
// at startup. A frequency with zero listeners does not start (its stories stay
// queued). A story already on air plays to the end even if listeners drop to 0.
@Injectable()
export class BroadcastService implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    private readonly story: StoryService,
    private readonly radio: RadioService,
  ) {}

  // Fire-and-forget: returns immediately. If the frequency has nothing on air
  // and at least one listener, claim the next story and start airing it.
  // No-op when something is already on air or there are no listeners.
  // Internal failures (Mongo/Redis) are logged and a retry is scheduled; they
  // are never thrown to the caller.
  // Until implemented (broadcast worktree) this throws; nothing calls it yet.
  kick(frequency: number): void {
    void frequency;
    throw new Error('not implemented');
  }

  // The story currently on air on this frequency (same payload that was sent
  // as broadcast:onAir, unchanged startedAt), or null when nothing is on air.
  getCurrent(frequency: number): BroadcastOnAirPayload | null {
    void frequency;
    throw new Error('not implemented');
  }

  // Register a listener for onAir/onEnded on every frequency. Returns a
  // function that unsubscribes it (calling it twice is a no-op).
  subscribe(listener: BroadcastListener): () => void {
    void listener;
    throw new Error('not implemented');
  }

  // Startup: story.recover() returns in-flight stories to their queues, then
  // kick() each frequency it reports (kick skips frequencies with no
  // listeners). Nest runs this before the Socket.IO server accepts clients.
  onApplicationBootstrap(): void {
    // TODO(broadcast worktree): implement. Left empty (not throwing) so main
    // still boots and AppModule tests pass before the scheduler exists.
  }

  // Shutdown: clear every pending timer (air timers and retry timers) so the
  // process can exit. On-air stories stay in-flight and return to the queue
  // through recover() at the next start.
  onModuleDestroy(): void {
    // TODO(broadcast worktree): implement. Left empty (not throwing) so
    // moduleRef.close() in tests keeps working before the scheduler exists.
  }
}
