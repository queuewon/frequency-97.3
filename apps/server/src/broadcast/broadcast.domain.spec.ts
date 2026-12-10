import { BROADCAST_VOICE_COUNT } from '@frequency/contracts';
import { airDurationMs, parseDurationScale, pickVoiceId } from './broadcast.domain';

describe('airDurationMs', () => {
  it('is 8 s plus 80 ms per character', () => {
    expect(airDurationMs('', 1)).toBe(8000);
    expect(airDurationMs('a'.repeat(10), 1)).toBe(8800);
    expect(airDurationMs('a'.repeat(100), 1)).toBe(16000);
  });

  it('caps at 45 s', () => {
    // 8000 + 80 * 462 = 44960, 463 chars = 45040 -> 45000
    expect(airDurationMs('a'.repeat(462), 1)).toBe(44960);
    expect(airDurationMs('a'.repeat(463), 1)).toBe(45000);
    expect(airDurationMs('a'.repeat(2000), 1)).toBe(45000);
  });

  it('applies scale after the cap and rounds to whole ms', () => {
    expect(airDurationMs('a'.repeat(2000), 0.05)).toBe(2250);
    expect(airDurationMs('a'.repeat(10), 2)).toBe(17600);
    expect(airDurationMs('a', 0.001)).toBe(8); // 8.08 -> 8
  });

  it('counts UTF-16 units', () => {
    expect(airDurationMs('😀', 1)).toBe(8160);
  });
});

describe('pickVoiceId', () => {
  const ids = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(24, '0'));

  it('returns an integer in [0, BROADCAST_VOICE_COUNT)', () => {
    for (const id of [...ids, '']) {
      const voice = pickVoiceId(id);
      expect(Number.isInteger(voice)).toBe(true);
      expect(voice).toBeGreaterThanOrEqual(0);
      expect(voice).toBeLessThan(BROADCAST_VOICE_COUNT);
    }
  });

  it('is deterministic for the same id', () => {
    expect(pickVoiceId('6579a1b2c3d4e5f601234567')).toBe(pickVoiceId('6579a1b2c3d4e5f601234567'));
  });

  it('uses every voice across many ids', () => {
    expect(new Set(ids.map(pickVoiceId)).size).toBe(BROADCAST_VOICE_COUNT);
  });
});

describe('parseDurationScale', () => {
  it.each([
    ['0.05', 0.05],
    ['1', 1],
    ['2.5', 2.5],
    [' 3 ', 3],
  ])('parses %p as %p', (raw, expected) => {
    expect(parseDurationScale(raw)).toBe(expected);
  });

  it.each([undefined, '', '   ', 'abc', '0', '-1', 'NaN', 'Infinity'])(
    'falls back to 1 for %p',
    (raw) => {
      expect(parseDurationScale(raw)).toBe(1);
    },
  );
});
