import { Inject, Injectable } from '@nestjs/common';
import {
  formatFrequency,
  type RadioListenersPayload,
  type RadioTuneAck,
} from '@frequency/contracts';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';
import {
  LISTENERS_KEY_PREFIX,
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
  // listener-set membership to it. previousFrequency is the frequency the socket
  // left (null if it was not tuned or the tune failed), so the gateway can leave
  // that room and rebroadcast its listener count.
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

  // The socket's currently tuned frequency, or null if not tuned.
  async getFrequency(socketId: string): Promise<number | null> {
    return parseStoredFrequency(await this.redis.get(socketKey(socketId)));
  }

  // Disconnect cleanup: drop the socket's session and listener membership.
  // Returns the frequency it left, or null if it was not tuned.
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

  // Current listener count for a frequency (payload for radio:listeners).
  async getListeners(frequency: number): Promise<RadioListenersPayload> {
    const normalized = normalizeFrequency(frequency);
    const count = await this.redis.scard(listenersKey(normalized));
    return toListenersPayload(normalized, count);
  }
}

// EVAL returns unknown; the scripts return a bulk string or nil.
function toStoredFrequency(value: unknown): number | null {
  return parseStoredFrequency(typeof value === 'string' ? value : null);
}
