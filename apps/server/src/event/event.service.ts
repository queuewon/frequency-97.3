import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  type AdminActiveAnomaly,
  type AdminAloneTimer,
  type AdminCooldown,
  type AdminEventInspection,
  AnomalyKind,
  type AnomalyPayload,
  type AnomalyRecord,
  formatFrequency,
  type RumorPayload,
} from '@frequency/contracts';
import { Redis } from 'ioredis';
import type { Model } from 'mongoose';
import { BroadcastService } from '../broadcast';
import { REDIS_CLIENT } from '../infra/redis';
import {
  ACTIVE_KEY_PATTERN,
  activeKey,
  COOLDOWN_KEY_PATTERN,
  cooldownKey,
  EVENT_SCAN_COUNT,
  frequencyFromActiveKey,
  maskFrequency,
  matchRules,
  parseCooldownKey,
  parseTimeScale,
  pickLine,
  RUMOR_COOLDOWN_KEY,
  scaleMs,
} from './event.domain';
import {
  ANOMALY_RULES,
  type AnomalyRule,
  RUMOR_COOLDOWN_MS,
  RUMOR_DURATION_MS,
  RUMOR_LINES,
} from './event.rules';
import { Anomaly } from './event.schema';
import { FIRE_ANOMALY_SCRIPT } from './event.scripts';

// Receives fired anomalies and rumors. The gateway subscribes one listener:
// onAnomaly -> the frequency's room, onRumor -> every connected socket.
// This module itself does not know about Socket.IO.
export interface AnomalyListener {
  // An anomaly started on payload.frequency.
  onAnomaly(payload: AnomalyPayload): void;
  // A global rumor (sent only when the global rumor cooldown was free).
  onRumor(payload: RumorPayload): void;
}

// Optional overrides, mainly for tests. Nest injects nothing here (no provider
// is registered), so production uses the defaults read from the environment.
export interface EventServiceOptions {
  // Clock. Default: () => new Date().
  now?: () => Date;
  // Tick period. Default: EVENT_TICK_MS, or DEFAULT_TICK_MS when invalid.
  tickMs?: number;
  // Multiplier for durations, cooldowns and the alone threshold.
  // Default: EVENT_TIME_SCALE (parseTimeScale).
  timeScale?: number;
}
export const EVENT_SERVICE_OPTIONS = Symbol('EVENT_SERVICE_OPTIONS');

const DEFAULT_TICK_MS = 30_000;

// Base alone threshold of the ghost-listener rule (unscaled), for inspect.
// matchRules compares aloneForMs × timeScale without rounding; so does inspect.
const GHOST_ALONE_BASE_MS =
  ANOMALY_RULES.find((rule) => rule.kind === AnomalyKind.GhostListener)?.aloneForMs ?? 0;

// EVENT_TICK_MS: a positive integer, or DEFAULT_TICK_MS otherwise.
function parseTickMs(raw: string | undefined): number {
  const value = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_TICK_MS;
}

// In-memory listener state of one frequency (count > 0 only).
interface TrackedFrequency {
  frequency: number;
  count: number;
  // Epoch ms when the count became exactly 1; null when it is not 1.
  aloneSince: number | null;
}

function isAnomalyPayload(value: unknown): value is AnomalyPayload {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.anomalyId === 'string' &&
    typeof v.frequency === 'number' &&
    typeof v.kind === 'string' &&
    (v.message === null || typeof v.message === 'string') &&
    (v.storyId === null || typeof v.storyId === 'string') &&
    typeof v.startedAt === 'string' &&
    typeof v.durationMs === 'number'
  );
}

// The stored AnomalyPayload, or null when the value is missing, not JSON, not
// an AnomalyPayload or has an unreadable startedAt.
function parseActive(raw: string | null): AnomalyPayload | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isAnomalyPayload(parsed) && Number.isFinite(Date.parse(parsed.startedAt))
      ? parsed
      : null;
  } catch {
    return null;
  }
}

// Decides and fires anomalies. Only the server judges; rules live in
// event.rules.ts and only results (AnomalyPayload) leave this module.
//
// Judged (a) when a frequency's listener count changes (notifyListeners, called
// by the gateway right after it broadcasts radio:listeners) and (b) on a tick
// every EVENT_TICK_MS for frequencies with listeners (time, alone time and
// on-air conditions) and (c) when a story goes on air (BroadcastService
// onAir), because stories air for 8-45 s and a 30 s tick would mostly miss
// them. Listener counts and "became 1 at" times are kept in memory from (a):
// single-instance assumption; after a restart they refill from reconnecting
// sockets' tunes. Only tracked frequencies (count > 0) are judged. On-air
// state comes from BroadcastService.getCurrent.
//
// Dedup is one atomic Redis Lua call per attempt: event:active:<freq> exists ->
// busy (one anomaly per frequency at a time); else SET NX the rule's cooldown
// key (taken -> try the next rule); else SET event:active. Keys live in Redis,
// so cooldowns and the running anomaly survive a restart.
//
// Delivery is at-most-once: notify subscribers, then write the Mongo history;
// a Mongo failure is a warning only. Unlike stories (at-least-once), losing a
// history entry costs less than blocking or replaying an anomaly.
@Injectable()
export class EventService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EventService.name);
  // Keyed by formatFrequency(frequency), like Redis keys and room names.
  private readonly tracked = new Map<string, TrackedFrequency>();
  private readonly listeners = new Set<AnomalyListener>();
  private readonly now: () => Date;
  private readonly tickMs: number;
  private readonly timeScale: number;
  private destroyed = false;
  private tickTimer: NodeJS.Timeout | null = null;
  // true while a tick's judgments are running; an overlapping tick is skipped.
  private ticking = false;
  private unsubscribeBroadcast: (() => void) | null = null;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectModel(Anomaly.name) private readonly anomalies: Model<Anomaly>,
    private readonly broadcast: BroadcastService,
    @Optional() @Inject(EVENT_SERVICE_OPTIONS) options?: EventServiceOptions,
  ) {
    this.now = options?.now ?? (() => new Date());
    this.tickMs = options?.tickMs ?? parseTickMs(process.env.EVENT_TICK_MS);
    this.timeScale = options?.timeScale ?? parseTimeScale(process.env.EVENT_TIME_SCALE);
  }

  // Fire-and-forget: returns immediately. Records the frequency's listener
  // count (0 removes it from the tracked set; a count other than 1 clears its
  // "alone since" time) and judges that frequency. Internal failures are
  // logged, never thrown to the caller.
  notifyListeners(frequency: number, count: number): void {
    try {
      if (this.destroyed) return;
      const key = formatFrequency(frequency);
      if (!(count > 0)) {
        this.tracked.delete(key);
        return;
      }
      const previous = this.tracked.get(key);
      const aloneSince =
        count !== 1 ? null : previous?.count === 1 ? previous.aloneSince : this.now().getTime();
      this.tracked.set(key, { frequency: Number(key), count, aloneSince });
      void this.judge(key);
    } catch (err) {
      this.logger.warn(`notifyListeners(${frequency}, ${count}) failed: ${String(err)}`);
    }
  }

  // The anomaly in progress on this frequency (event:active key, same payload
  // and startedAt as when it fired), or null when none is running.
  // Throws on Redis failure (the gateway catches and logs).
  async getActive(frequency: number): Promise<AnomalyPayload | null> {
    const raw = await this.redis.get(activeKey(frequency));
    if (raw === null) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isAnomalyPayload(parsed)) return parsed;
    } catch {
      // Fall through to the warning below.
    }
    this.logger.warn(`unreadable ${activeKey(frequency)}; ignoring it`);
    return null;
  }

  // Register a listener for anomalies and rumors on every frequency. Returns a
  // function that unsubscribes it (calling it twice is a no-op).
  subscribe(listener: AnomalyListener): () => void {
    // Wrap so the same listener object subscribed twice gets two independent
    // subscriptions, each removable once.
    const entry: AnomalyListener = {
      onAnomaly: (payload) => listener.onAnomaly(payload),
      onRumor: (payload) => listener.onRumor(payload),
    };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  // Up to limit history entries, newest startedAt first ([] when none).
  // Public API for the admin screen (stage 8). Throws on Mongo failure.
  async listRecent(limit: number): Promise<AnomalyRecord[]> {
    const n = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    if (n === 0) return [];
    const docs = await this.anomalies
      .find()
      .sort({ startedAt: -1 })
      .limit(n)
      .lean<Anomaly[]>()
      .exec();
    return docs.map((doc) => ({
      anomalyId: doc.anomalyId,
      frequency: doc.frequency,
      kind: doc.kind,
      message: doc.message ?? null,
      storyId: doc.storyId ?? null,
      startedAt: new Date(doc.startedAt).toISOString(),
      durationMs: doc.durationMs,
      ruleId: doc.ruleId,
      listenerCount: doc.listenerCount,
      rumorSent: doc.rumorSent,
    }));
  }

  // Read-only, for the admin snapshot (stage 8). Admin-only data (rule ids,
  // cooldowns, alone times): never send it to listeners.
  // - active: every event:active:* key (SCAN to cursor 0 + GET) with
  //   remainingMs = startedAt + durationMs - now (0 or more); unreadable JSON or
  //   keys frequencyFromActiveKey rejects are skipped. Sorted by frequency.
  // - cooldowns: every event:cooldown:* key (SCAN + PTTL), split with
  //   parseCooldownKey. PTTL -2 (expired meanwhile) is skipped; -1 (no expiry,
  //   should not happen) is skipped with a warning. Sorted by remainingMs.
  // - rumorCooldownMs: PTTL of event:rumor:cooldown, null when it is gone.
  // - alone: tracked frequencies whose count is exactly 1, aloneForMs = now -
  //   aloneSince. In memory: empty right after a restart until sockets re-tune.
  // - ghostAloneThresholdMs: the ghost-listener rule's aloneForMs × timeScale;
  //   tickMs and timeScale as this instance uses them.
  // "now" is this.now() (the injectable clock). Single-instance premise as for
  // tracked. Throws on Redis errors.
  async inspect(): Promise<AdminEventInspection> {
    const [activeKeys, cooldownKeys] = await Promise.all([
      this.scanKeys(ACTIVE_KEY_PATTERN),
      this.scanKeys(COOLDOWN_KEY_PATTERN),
    ]);
    const activeFrequencies = activeKeys.flatMap((key) => {
      const frequency = frequencyFromActiveKey(key);
      return frequency === null ? [] : [{ key, frequency }];
    });
    const cooldownEntries = cooldownKeys.flatMap((key) => {
      const parsed = parseCooldownKey(key);
      return parsed === null ? [] : [{ key, ...parsed }];
    });
    const [activeValues, cooldownTtls, rumorTtl] = await Promise.all([
      Promise.all(activeFrequencies.map(({ key }) => this.redis.get(key))),
      Promise.all(cooldownEntries.map(({ key }) => this.redis.pttl(key))),
      this.redis.pttl(RUMOR_COOLDOWN_KEY),
    ]);
    const nowMs = this.now().getTime();

    const active: AdminActiveAnomaly[] = [];
    activeFrequencies.forEach(({ key }, index) => {
      const payload = parseActive(activeValues[index]);
      if (payload === null) {
        // null = expired between SCAN and GET; anything else is unreadable.
        if (activeValues[index] !== null) this.logger.warn(`inspect: unreadable ${key}; skipped`);
        return;
      }
      const endsAt = Date.parse(payload.startedAt) + payload.durationMs;
      active.push({ ...payload, remainingMs: Math.max(0, endsAt - nowMs) });
    });
    active.sort((a, b) => a.frequency - b.frequency);

    const cooldowns: AdminCooldown[] = [];
    cooldownEntries.forEach(({ key, frequency, ruleId }, index) => {
      const ttl = cooldownTtls[index];
      if (ttl === -1) {
        this.logger.warn(`inspect: ${key} has no expiry; skipped`);
        return;
      }
      // -2: expired between SCAN and PTTL.
      if (ttl > 0) cooldowns.push({ frequency, ruleId, remainingMs: ttl });
    });
    cooldowns.sort(
      (a, b) =>
        a.remainingMs - b.remainingMs ||
        a.frequency - b.frequency ||
        a.ruleId.localeCompare(b.ruleId),
    );

    if (rumorTtl === -1) this.logger.warn(`inspect: ${RUMOR_COOLDOWN_KEY} has no expiry`);

    const alone: AdminAloneTimer[] = [];
    for (const entry of this.tracked.values()) {
      if (entry.count === 1 && entry.aloneSince !== null) {
        alone.push({
          frequency: entry.frequency,
          aloneForMs: Math.max(0, nowMs - entry.aloneSince),
        });
      }
    }
    alone.sort((a, b) => a.frequency - b.frequency);

    return {
      active,
      cooldowns,
      rumorCooldownMs: rumorTtl > 0 ? rumorTtl : null,
      alone,
      ghostAloneThresholdMs: GHOST_ALONE_BASE_MS * this.timeScale,
      tickMs: this.tickMs,
      timeScale: this.timeScale,
    };
  }

  // Called by Nest at startup: must not throw.
  // Starts the tick (unref: it never keeps the process alive) and judges a
  // frequency whenever a story goes on air there.
  onModuleInit(): void {
    if (this.destroyed || this.tickTimer) return;
    this.tickTimer = setInterval(() => void this.tick(), this.tickMs);
    this.tickTimer.unref();
    try {
      this.unsubscribeBroadcast = this.broadcast.subscribe({
        // judge awaits Redis before notifying, so the anomaly always reaches
        // the room after the gateway's synchronous broadcast:onAir relay.
        onAir: (payload) => {
          if (!this.destroyed) void this.judge(formatFrequency(payload.frequency));
        },
        onEnded: () => undefined,
      });
    } catch (err) {
      this.logger.warn(`broadcast subscribe failed: ${String(err)}`);
    }
  }

  // Called by Nest at shutdown: must not throw. Safe to call twice.
  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.unsubscribeBroadcast?.();
    this.unsubscribeBroadcast = null;
    this.tracked.clear();
    this.listeners.clear();
  }

  // Every key matching pattern: SCAN until the cursor is back at 0 (never
  // KEYS), de-duplicated because SCAN may report a key twice.
  private async scanKeys(pattern: string): Promise<string[]> {
    const keys = new Set<string>();
    let cursor = '0';
    do {
      const [next, batch] = await this.redis.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        EVENT_SCAN_COUNT,
      );
      for (const key of batch) keys.add(key);
      cursor = next;
    } while (cursor !== '0');
    return [...keys];
  }

  // Re-judge every tracked frequency. Skipped while the previous tick's
  // judgments are still running (slow Redis must not pile ticks up).
  private async tick(): Promise<void> {
    if (this.ticking || this.destroyed) return;
    this.ticking = true;
    try {
      await Promise.allSettled([...this.tracked.keys()].map((key) => this.judge(key)));
    } finally {
      this.ticking = false;
    }
  }

  // Judge one tracked frequency: try matching rules in table order until one
  // fires (stop), the frequency is busy (stop) or the rules run out (cooldown
  // -> next rule). Never rejects; failures are one-line warnings.
  private async judge(key: string): Promise<void> {
    try {
      const entry = this.tracked.get(key);
      if (this.destroyed || !entry) return;
      const now = this.now();
      const onAirStoryId = this.readOnAirStoryId(entry.frequency);
      const rules = matchRules(
        ANOMALY_RULES,
        {
          frequency: entry.frequency,
          listenerCount: entry.count,
          aloneForMs: entry.aloneSince === null ? null : now.getTime() - entry.aloneSince,
          onAirStoryId,
          now,
        },
        this.timeScale,
      );

      for (const rule of rules) {
        const payload = this.buildPayload(rule, entry.frequency, onAirStoryId, now);
        const result = await this.redis.eval(
          FIRE_ANOMALY_SCRIPT,
          2,
          activeKey(entry.frequency),
          cooldownKey(entry.frequency, rule.id),
          JSON.stringify(payload),
          payload.durationMs,
          scaleMs(rule.cooldownMs, this.timeScale),
        );
        if (this.destroyed) return;
        if (result === 'cooldown') continue;
        if (result === 'fired') await this.fire(rule, payload, entry.count);
        else if (result !== 'busy') {
          this.logger.warn(`unexpected fire result for ${key}: ${String(result)}`);
        }
        return;
      }
    } catch (err) {
      this.logger.warn(`anomaly judgment on ${key} failed: ${String(err)}`);
    }
  }

  private readOnAirStoryId(frequency: number): string | null {
    try {
      return this.broadcast.getCurrent(frequency)?.storyId ?? null;
    } catch (err) {
      this.logger.warn(`getCurrent(${formatFrequency(frequency)}) failed: ${String(err)}`);
      return null;
    }
  }

  private buildPayload(
    rule: AnomalyRule,
    frequency: number,
    onAirStoryId: string | null,
    now: Date,
  ): AnomalyPayload {
    const anomalyId = randomUUID();
    return {
      anomalyId,
      frequency,
      kind: rule.kind,
      message: rule.lines ? pickLine(rule.lines, anomalyId) : null,
      storyId: rule.requiresReversalTarget ? onAirStoryId : null,
      startedAt: now.toISOString(),
      durationMs: scaleMs(rule.durationMs, this.timeScale),
    };
  }

  // The anomaly is already marked active in Redis: tell subscribers, send a
  // rumor if the global rumor cooldown is free, then record the history.
  private async fire(rule: AnomalyRule, payload: AnomalyPayload, listenerCount: number) {
    this.notify('onAnomaly', (listener) => listener.onAnomaly(payload));
    const rumorSent = await this.trySendRumor(payload);
    try {
      await this.anomalies.create({
        ...payload,
        startedAt: new Date(payload.startedAt),
        ruleId: rule.id,
        listenerCount,
        rumorSent,
      });
    } catch (err) {
      this.logger.warn(`anomaly history write for ${payload.anomalyId} failed: ${String(err)}`);
    }
  }

  private async trySendRumor(anomaly: AnomalyPayload): Promise<boolean> {
    try {
      const taken = await this.redis.set(
        RUMOR_COOLDOWN_KEY,
        anomaly.anomalyId,
        'PX',
        scaleMs(RUMOR_COOLDOWN_MS, this.timeScale),
        'NX',
      );
      if (taken !== 'OK' || this.destroyed) return false;
    } catch (err) {
      this.logger.warn(`rumor cooldown for ${anomaly.anomalyId} failed: ${String(err)}`);
      return false;
    }
    const rumorId = randomUUID();
    const rumor: RumorPayload = {
      rumorId,
      frequencyHint: maskFrequency(anomaly.frequency),
      message: pickLine(RUMOR_LINES, rumorId),
      startedAt: this.now().toISOString(),
      durationMs: scaleMs(RUMOR_DURATION_MS, this.timeScale),
    };
    this.notify('onRumor', (listener) => listener.onRumor(rumor));
    return true;
  }

  // One failing listener must not stop the others or the judgment.
  private notify(event: keyof AnomalyListener, call: (listener: AnomalyListener) => void): void {
    for (const listener of [...this.listeners]) {
      try {
        call(listener);
      } catch (err) {
        this.logger.error(`anomaly listener ${event} threw`, err);
      }
    }
  }
}
