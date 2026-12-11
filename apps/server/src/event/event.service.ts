import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { AnomalyPayload, AnomalyRecord, RumorPayload } from '@frequency/contracts';
import { Redis } from 'ioredis';
import type { Model } from 'mongoose';
import { BroadcastService } from '../broadcast';
import { REDIS_CLIENT } from '../infra/redis';
import { Anomaly } from './event.schema';

// Receives fired anomalies and rumors. The gateway subscribes one listener:
// onAnomaly -> the frequency's room, onRumor -> every connected socket.
// This module itself does not know about Socket.IO.
export interface AnomalyListener {
  // An anomaly started on payload.frequency.
  onAnomaly(payload: AnomalyPayload): void;
  // A global rumor (sent only when the global rumor cooldown was free).
  onRumor(payload: RumorPayload): void;
}

// Decides and fires anomalies. Only the server judges; rules live in
// event.rules.ts and only results (AnomalyPayload) leave this module.
//
// Judged (a) when a frequency's listener count changes (notifyListeners, called
// by the gateway right after it broadcasts radio:listeners) and (b) on a tick
// every EVENT_TICK_MS for frequencies with listeners (time, alone time and
// on-air conditions). Listener counts and "became 1 at" times are kept in
// memory from (a): single-instance assumption; after a restart they refill
// from reconnecting sockets' tunes. On-air state comes from
// BroadcastService.getCurrent.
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
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectModel(Anomaly.name) private readonly anomalies: Model<Anomaly>,
    private readonly broadcast: BroadcastService,
  ) {}

  // Fire-and-forget: returns immediately. Records the frequency's listener
  // count (0 removes it from the tracked set; a count other than 1 clears its
  // "alone since" time) and judges that frequency. Internal failures are
  // logged, never thrown to the caller.
  notifyListeners(frequency: number, count: number): void {
    void frequency;
    void count;
    throw new Error('not implemented');
  }

  // The anomaly in progress on this frequency (event:active key, same payload
  // and startedAt as when it fired), or null when none is running.
  // Throws on Redis failure (the gateway catches and logs).
  getActive(frequency: number): Promise<AnomalyPayload | null> {
    void frequency;
    throw new Error('not implemented');
  }

  // Register a listener for anomalies and rumors on every frequency. Returns a
  // function that unsubscribes it (calling it twice is a no-op).
  subscribe(listener: AnomalyListener): () => void {
    void listener;
    throw new Error('not implemented');
  }

  // Up to limit history entries, newest startedAt first ([] when none).
  // Public API for the admin screen (stage 8). Throws on Mongo failure.
  listRecent(limit: number): Promise<AnomalyRecord[]> {
    void limit;
    throw new Error('not implemented');
  }

  // Called by Nest at startup: must not throw.
  onModuleInit(): void {
    // TODO(event): start the tick (setInterval EVENT_TICK_MS, unref).
  }

  // Called by Nest at shutdown: must not throw.
  onModuleDestroy(): void {
    // TODO(event): clear the tick and stop judging.
  }
}
