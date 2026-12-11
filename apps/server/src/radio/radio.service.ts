import { Inject, Injectable } from '@nestjs/common';
import {
  formatFrequency,
  type RadioListenersPayload,
  type RadioTuneAck,
} from '@frequency/contracts';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';
import {
  frequencyFromListenersKey,
  LISTENERS_KEY_PATTERN,
  LISTENERS_KEY_PREFIX,
  LISTENERS_SCAN_COUNT,
  listenersKey,
  normalizeFrequency,
  parseStoredFrequency,
  resolveLeftFrequency,
  socketKey,
  toListenersPayload,
  validateFrequency,
} from './radio.domain';
import { LEAVE_SCRIPT, TUNE_SCRIPT } from './radio.scripts';

@Injectable()
export class RadioService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Normalize + range-check the frequency, then move the socket's session and
  // listener-set membership to it in one Lua call.
  // Returns { ack, previousFrequency }:
  // - ack: ok:true with the normalized frequency, or ok:false
  //   (RADIO_FREQUENCY_OUT_OF_RANGE / VALIDATION_FAILED) without touching Redis.
  // - previousFrequency: the frequency the socket left, so the gateway can leave
  //   that room and rebroadcast its count. null = nothing was left (first tune,
  //   same-frequency re-tune, or validation failure).
  // Throws on Redis errors (the gateway maps them to an INTERNAL ack).
  async tune(
    socketId: string,
    frequency: number,
  ): Promise<{ ack: RadioTuneAck; previousFrequency: number | null }> {
    const validation = validateFrequency(frequency);
    if (!validation.ok) {
      return { ack: { ok: false, error: validation.error }, previousFrequency: null };
    }
    const next = validation.frequency;

    const stored = await this.redis.eval(
      TUNE_SCRIPT,
      2,
      socketKey(socketId),
      listenersKey(next),
      socketId,
      formatFrequency(next),
      LISTENERS_KEY_PREFIX,
    );

    return {
      ack: { ok: true, data: { frequency: next } },
      previousFrequency: resolveLeftFrequency(toStoredFrequency(stored), next),
    };
  }

  // Returns the socket's currently tuned frequency (normalized MHz).
  // null = the socket is not tuned (or the stored value is unreadable).
  // Throws on Redis errors.
  async getFrequency(socketId: string): Promise<number | null> {
    return parseStoredFrequency(await this.redis.get(socketKey(socketId)));
  }

  // Disconnect cleanup: drop the socket's session and listener membership
  // atomically. Returns the frequency it left; null = it was not tuned.
  // Throws on Redis errors.
  async leave(socketId: string): Promise<number | null> {
    const stored = await this.redis.eval(
      LEAVE_SCRIPT,
      1,
      socketKey(socketId),
      socketId,
      LISTENERS_KEY_PREFIX,
    );
    return toStoredFrequency(stored);
  }

  // Returns { frequency (normalized), count } for radio:listeners. count is 0
  // for a frequency nobody listens to. Does not range-check. Throws on Redis errors.
  async getListeners(frequency: number): Promise<RadioListenersPayload> {
    const normalized = normalizeFrequency(frequency);
    const count = await this.redis.scard(listenersKey(normalized));
    return toListenersPayload(normalized, count);
  }

  // Read-only, for the admin snapshot (stage 8). Every frequency with at least
  // one listener as { frequency, count }, sorted by frequency ascending
  // ([] when nobody is tuned). Walks SCAN MATCH radio:listeners:* to the end
  // (cursor 0, never KEYS) and SCARDs each set; keys that
  // frequencyFromListenersKey rejects are skipped, and sets that empty out
  // between SCAN and SCARD (count 0) are left out. Not a single atomic read:
  // counts of different frequencies may come from slightly different moments.
  // Single-instance premise is the same as the startup purge (one process owns
  // every listener set). Throws on Redis errors.
  async listListeners(): Promise<RadioListenersPayload[]> {
    // SCAN may report a key more than once: keep one entry per frequency.
    const frequencies = new Map<string, number>();
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(
        cursor,
        'MATCH',
        LISTENERS_KEY_PATTERN,
        'COUNT',
        LISTENERS_SCAN_COUNT,
      );
      for (const key of keys) {
        const frequency = frequencyFromListenersKey(key);
        if (frequency !== null) frequencies.set(key, frequency);
      }
      cursor = next;
    } while (cursor !== '0');

    const entries = [...frequencies.entries()];
    const counts = await Promise.all(entries.map(([key]) => this.redis.scard(key)));
    return entries
      .map(([, frequency], index) => toListenersPayload(frequency, counts[index]))
      .filter((payload) => payload.count > 0)
      .sort((a, b) => a.frequency - b.frequency);
  }
}

// EVAL returns unknown; the scripts return a bulk string or nil.
function toStoredFrequency(value: unknown): number | null {
  return parseStoredFrequency(typeof value === 'string' ? value : null);
}
