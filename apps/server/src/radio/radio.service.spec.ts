import { CommonErrorCode, RadioErrorCode } from '@frequency/contracts';
import type { Redis } from 'ioredis';
import { LISTENERS_KEY_PREFIX } from './radio.domain';
import { LEAVE_SCRIPT, TUNE_SCRIPT } from './radio.scripts';
import { RadioService } from './radio.service';

type RedisMock = {
  eval: jest.Mock<Promise<unknown>, unknown[]>;
  get: jest.Mock<Promise<string | null>, [string]>;
  scard: jest.Mock<Promise<number>, [string]>;
};

function setup() {
  const redis: RedisMock = {
    eval: jest.fn<Promise<unknown>, unknown[]>(),
    get: jest.fn<Promise<string | null>, [string]>(),
    scard: jest.fn<Promise<number>, [string]>(),
  };
  const service = new RadioService(redis as unknown as Redis);
  return { redis, service };
}

describe('RadioService', () => {
  describe('tune', () => {
    it('moves the socket atomically and reports the frequency it left', async () => {
      const { redis, service } = setup();
      redis.eval.mockResolvedValue('97.3');

      const result = await service.tune('s1', 101.14);

      expect(redis.eval).toHaveBeenCalledWith(
        TUNE_SCRIPT,
        2,
        'radio:socket:s1',
        'radio:listeners:101.1',
        's1',
        '101.1',
        LISTENERS_KEY_PREFIX,
      );
      expect(result).toEqual({
        ack: { ok: true, data: { frequency: 101.1 } },
        previousFrequency: 97.3,
      });
    });

    it('returns previousFrequency null on first tune', async () => {
      const { redis, service } = setup();
      redis.eval.mockResolvedValue(null);

      await expect(service.tune('s1', 97.3)).resolves.toEqual({
        ack: { ok: true, data: { frequency: 97.3 } },
        previousFrequency: null,
      });
    });

    it('returns previousFrequency null when re-tuning to the same frequency', async () => {
      const { redis, service } = setup();
      redis.eval.mockResolvedValue('97.3');

      const result = await service.tune('s1', 97.3);
      expect(result.previousFrequency).toBeNull();
    });

    it('rejects out-of-range without touching Redis', async () => {
      const { redis, service } = setup();

      const result = await service.tune('s1', 120);

      expect(redis.eval).not.toHaveBeenCalled();
      expect(result.previousFrequency).toBeNull();
      expect(result.ack.ok).toBe(false);
      if (!result.ack.ok) expect(result.ack.error.code).toBe(RadioErrorCode.FrequencyOutOfRange);
    });

    it('rejects a non-number payload as VALIDATION_FAILED', async () => {
      const { redis, service } = setup();

      const result = await service.tune('s1', '97.3' as unknown as number);

      expect(redis.eval).not.toHaveBeenCalled();
      if (!result.ack.ok) expect(result.ack.error.code).toBe(CommonErrorCode.ValidationFailed);
      else throw new Error('expected failure');
    });

    it('propagates Redis errors', async () => {
      const { redis, service } = setup();
      redis.eval.mockRejectedValue(new Error('down'));

      await expect(service.tune('s1', 97.3)).rejects.toThrow('down');
    });
  });

  describe('getFrequency', () => {
    it('reads the socket session key', async () => {
      const { redis, service } = setup();
      redis.get.mockResolvedValue('108.0');

      await expect(service.getFrequency('s1')).resolves.toBe(108);
      expect(redis.get).toHaveBeenCalledWith('radio:socket:s1');
    });

    it('returns null when not tuned', async () => {
      const { redis, service } = setup();
      redis.get.mockResolvedValue(null);

      await expect(service.getFrequency('s1')).resolves.toBeNull();
    });
  });

  describe('leave', () => {
    it('removes session and membership atomically and returns the left frequency', async () => {
      const { redis, service } = setup();
      redis.eval.mockResolvedValue('97.3');

      await expect(service.leave('s1')).resolves.toBe(97.3);
      expect(redis.eval).toHaveBeenCalledWith(
        LEAVE_SCRIPT,
        1,
        'radio:socket:s1',
        's1',
        LISTENERS_KEY_PREFIX,
      );
    });

    it('returns null when the socket was not tuned', async () => {
      const { redis, service } = setup();
      redis.eval.mockResolvedValue(null);

      await expect(service.leave('s1')).resolves.toBeNull();
    });
  });

  describe('getListeners', () => {
    it('counts the frequency listener set', async () => {
      const { redis, service } = setup();
      redis.scard.mockResolvedValue(3);

      await expect(service.getListeners(108)).resolves.toEqual({ frequency: 108, count: 3 });
      expect(redis.scard).toHaveBeenCalledWith('radio:listeners:108.0');
    });

    it('normalizes the frequency before keying', async () => {
      const { redis, service } = setup();
      redis.scard.mockResolvedValue(0);

      await expect(service.getListeners(97.34)).resolves.toEqual({ frequency: 97.3, count: 0 });
      expect(redis.scard).toHaveBeenCalledWith('radio:listeners:97.3');
    });
  });
});
