import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  type BroadcastEndedPayload,
  type BroadcastOnAirPayload,
  formatFrequency,
} from '@frequency/contracts';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import {
  airDurationMs,
  BROADCAST_RETRY_DELAY_MS,
  parseDurationScale,
  pickVoiceId,
} from './broadcast.domain';

// Receives broadcast lifecycle events. The gateway subscribes one listener and
// relays each call to the frequency's Socket.IO room; this module itself does
// not know about Socket.IO.
export interface BroadcastListener {
  // A story started airing on payload.frequency.
  onAir(payload: BroadcastOnAirPayload): void;
  // The story payload.storyId finished airing normally on payload.frequency.
  onEnded(payload: BroadcastEndedPayload): void;
}

// Per-frequency scheduler state. A frequency missing from the map is idle
// (nothing on air, nothing scheduled); kick() only acts on idle frequencies.
type FrequencyState =
  // getListeners / claimNext in progress.
  | { status: 'claiming' }
  // The story's air time is over and completeAir is in progress.
  | { status: 'completing' }
  // A story is on air; timer fires completeAir when its air time elapses.
  | { status: 'onAir'; payload: BroadcastOnAirPayload; timer: NodeJS.Timeout }
  // Waiting to retry: a claim after pending or a failure, or completeAir of
  // the story that just finished airing. Nothing is on air meanwhile.
  | { status: 'retrying'; timer: NodeJS.Timeout };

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
  private readonly logger = new Logger(BroadcastService.name);
  // Keyed by formatFrequency(frequency), the same string form as Redis keys
  // and room names, so float noise cannot split one frequency into two entries.
  private readonly states = new Map<string, FrequencyState>();
  private readonly listeners = new Set<BroadcastListener>();
  // Read once at construction (see .env.example).
  private readonly durationScale = parseDurationScale(process.env.BROADCAST_DURATION_SCALE);
  private destroyed = false;

  constructor(
    private readonly story: StoryService,
    private readonly radio: RadioService,
  ) {}

  // Fire-and-forget: returns immediately. If the frequency has nothing on air
  // and at least one listener, claim the next story and start airing it.
  // No-op when the frequency is not idle (claiming, on air or waiting to
  // retry: the pending work continues by itself) or there are no listeners.
  // Internal failures (Mongo/Redis) are logged and a retry is scheduled; they
  // are never thrown to the caller.
  kick(frequency: number): void {
    if (this.destroyed) return;
    const key = formatFrequency(frequency);
    if (this.states.has(key)) return;
    void this.claim(key);
  }

  // The story currently on air on this frequency (same payload that was sent
  // as broadcast:onAir, unchanged startedAt), or null when nothing is on air.
  getCurrent(frequency: number): BroadcastOnAirPayload | null {
    const state = this.states.get(formatFrequency(frequency));
    return state?.status === 'onAir' ? state.payload : null;
  }

  // Read-only, for the admin snapshot (stage 8). Every story currently on air
  // (the same payloads getCurrent returns, unchanged startedAt), sorted by
  // frequency ascending; [] when nothing is on air. In-memory and synchronous,
  // never throws. Single-instance: only this process's broadcasts.
  listCurrent(): BroadcastOnAirPayload[] {
    const current: BroadcastOnAirPayload[] = [];
    for (const state of this.states.values()) {
      if (state.status === 'onAir') current.push(state.payload);
    }
    return current.sort((a, b) => a.frequency - b.frequency);
  }

  // Register a listener for onAir/onEnded on every frequency. Returns a
  // function that unsubscribes it (calling it twice is a no-op).
  subscribe(listener: BroadcastListener): () => void {
    // Wrap so the same listener object subscribed twice gets two independent
    // subscriptions, each removable once.
    const entry: BroadcastListener = {
      onAir: (payload) => listener.onAir(payload),
      onEnded: (payload) => listener.onEnded(payload),
    };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  // Startup: story.recover() returns in-flight stories to their queues, then
  // kick() each frequency it reports (kick skips frequencies with no
  // listeners). Nest runs this before the Socket.IO server accepts clients.
  // A recover() failure is logged and startup continues: the server is still
  // useful (tune, submit), and the next submit or tune kicks the frequency
  // again. Stories left in-flight by the failure are only returned to their
  // queues by a later successful recover() (next restart).
  async onApplicationBootstrap(): Promise<void> {
    let frequencies: number[];
    try {
      frequencies = await this.story.recover();
    } catch (err) {
      this.logger.error('story.recover failed at startup; continuing without recovery', err);
      return;
    }
    for (const frequency of frequencies) this.kick(frequency);
  }

  // Shutdown: clear every pending timer (air timers and retry timers) so the
  // process can exit, and ignore kick() from now on. On-air stories stay
  // in-flight and return to the queue through recover() at the next start.
  onModuleDestroy(): void {
    this.destroyed = true;
    for (const state of this.states.values()) {
      if ('timer' in state) clearTimeout(state.timer);
    }
    this.states.clear();
    this.listeners.clear();
  }

  // Check listeners, then claim and air the next story. The caller has
  // checked that key is idle (or owns its state, when continuing a cycle).
  // Never rejects.
  private async claim(key: string): Promise<void> {
    this.states.set(key, { status: 'claiming' });
    const frequency = Number(key);
    try {
      const { count } = await this.radio.getListeners(frequency);
      if (this.destroyed) return;
      if (count < 1) {
        this.states.delete(key);
        return;
      }

      const result = await this.story.claimNext(frequency);
      if (this.destroyed) return;
      switch (result.kind) {
        case 'empty':
          this.states.delete(key);
          return;
        case 'pending':
          this.scheduleRetry(key, result.retryAfterMs, () => void this.claim(key));
          return;
        case 'story': {
          const { story, queueLength } = result;
          const payload: BroadcastOnAirPayload = {
            ...story,
            startedAt: new Date().toISOString(),
            durationMs: airDurationMs(story.content, this.durationScale),
            voiceId: pickVoiceId(story.storyId),
            queueLength,
          };
          const timer = setTimeout(() => void this.complete(key, payload), payload.durationMs);
          this.states.set(key, { status: 'onAir', payload, timer });
          this.notify('onAir', (listener) => listener.onAir(payload));
          return;
        }
      }
    } catch (err) {
      if (this.destroyed) return;
      this.logger.error(`claim on ${key} failed; retrying in ${BROADCAST_RETRY_DELAY_MS} ms`, err);
      this.scheduleRetry(key, BROADCAST_RETRY_DELAY_MS, () => void this.claim(key));
    }
  }

  // The story's air time elapsed: mark it aired, announce the end, and move on
  // to the next story. If completeAir fails, retry it for the same story rather
  // than claiming the next one: claiming on top of an unfinished story would
  // pile ids up in the in-flight list. Never rejects.
  private async complete(key: string, payload: BroadcastOnAirPayload): Promise<void> {
    // No longer on air (getCurrent -> null) while completeAir runs or waits.
    this.states.set(key, { status: 'completing' });
    let queueLength: number;
    try {
      ({ queueLength } = await this.story.completeAir(payload.frequency, payload.storyId));
    } catch (err) {
      if (this.destroyed) return;
      this.logger.error(
        `completeAir for ${payload.storyId} on ${key} failed; retrying in ${BROADCAST_RETRY_DELAY_MS} ms`,
        err,
      );
      this.scheduleRetry(key, BROADCAST_RETRY_DELAY_MS, () => void this.complete(key, payload));
      return;
    }
    if (this.destroyed) return;
    const ended: BroadcastEndedPayload = {
      storyId: payload.storyId,
      frequency: payload.frequency,
      queueLength,
    };
    this.notify('onEnded', (listener) => listener.onEnded(ended));
    await this.claim(key);
  }

  private scheduleRetry(key: string, delayMs: number, retry: () => void): void {
    const timer = setTimeout(retry, delayMs);
    this.states.set(key, { status: 'retrying', timer });
  }

  // One failing listener must not stop the others or the scheduler.
  private notify(
    event: keyof BroadcastListener,
    call: (listener: BroadcastListener) => void,
  ): void {
    for (const listener of [...this.listeners]) {
      try {
        call(listener);
      } catch (err) {
        this.logger.error(`broadcast listener ${event} threw`, err);
      }
    }
  }
}
