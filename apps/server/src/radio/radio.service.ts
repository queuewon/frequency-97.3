import { Inject, Injectable } from '@nestjs/common';
import type { RadioListenersPayload, RadioTuneAck } from '@frequency/contracts';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../infra/redis';

@Injectable()
export class RadioService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Normalize + range-check the frequency, then move the socket's session and
  // listener-set membership to it. previousFrequency is the frequency the socket
  // left (null if it was not tuned or the tune failed), so the gateway can leave
  // that room and rebroadcast its listener count.
  tune(
    socketId: string,
    frequency: number,
  ): Promise<{ ack: RadioTuneAck; previousFrequency: number | null }> {
    void socketId;
    void frequency;
    throw new Error('not implemented');
  }

  // The socket's currently tuned frequency, or null if not tuned.
  getFrequency(socketId: string): Promise<number | null> {
    void socketId;
    throw new Error('not implemented');
  }

  // Disconnect cleanup: drop the socket's session and listener membership.
  // Returns the frequency it left, or null if it was not tuned.
  leave(socketId: string): Promise<number | null> {
    void socketId;
    throw new Error('not implemented');
  }

  // Current listener count for a frequency (payload for radio:listeners).
  getListeners(frequency: number): Promise<RadioListenersPayload> {
    void frequency;
    throw new Error('not implemented');
  }
}
