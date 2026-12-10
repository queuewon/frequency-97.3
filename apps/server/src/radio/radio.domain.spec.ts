import {
  CommonErrorCode,
  FREQUENCY_MAX,
  FREQUENCY_MIN,
  RadioErrorCode,
} from '@frequency/contracts';
import {
  listenersKey,
  normalizeFrequency,
  parseStoredFrequency,
  resolveLeftFrequency,
  socketKey,
  toListenersPayload,
  validateFrequency,
} from './radio.domain';

describe('normalizeFrequency', () => {
  it.each([
    [97.3, 97.3],
    [97.34, 97.3],
    [97.36, 97.4],
    [97.25, 97.3],
    [88, 88],
    [0.1 + 0.2, 0.3],
  ])('%p -> %p', (input, expected) => {
    expect(normalizeFrequency(input)).toBe(expected);
  });
});

describe('validateFrequency', () => {
  it('accepts an in-range frequency and returns it normalized', () => {
    expect(validateFrequency(97.34)).toEqual({ ok: true, frequency: 97.3 });
  });

  it('accepts both bounds', () => {
    expect(validateFrequency(FREQUENCY_MIN)).toEqual({ ok: true, frequency: FREQUENCY_MIN });
    expect(validateFrequency(FREQUENCY_MAX)).toEqual({ ok: true, frequency: FREQUENCY_MAX });
  });

  it('checks the range after normalizing (87.46 rounds up to 87.5)', () => {
    expect(validateFrequency(87.46)).toEqual({ ok: true, frequency: 87.5 });
    expect(validateFrequency(108.04)).toEqual({ ok: true, frequency: 108 });
  });

  it.each([87.4, 87.44, 108.05, 108.1, 0, -97.3, 200])('rejects out-of-range %p', (input) => {
    const result = validateFrequency(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RadioErrorCode.FrequencyOutOfRange);
  });

  it.each([NaN, Infinity, -Infinity, '97.3', null, undefined, {}])(
    'rejects non-finite / non-number %p as VALIDATION_FAILED',
    (input) => {
      const result = validateFrequency(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(CommonErrorCode.ValidationFailed);
    },
  );
});

describe('redis keys', () => {
  it('keys the socket session by socket id', () => {
    expect(socketKey('abc123')).toBe('radio:socket:abc123');
  });

  it('keys listener sets by frequency with exactly one decimal', () => {
    expect(listenersKey(97.3)).toBe('radio:listeners:97.3');
    expect(listenersKey(108)).toBe('radio:listeners:108.0');
    expect(listenersKey(88)).toBe('radio:listeners:88.0');
  });

  it('uses formatFrequency, so float noise maps to the same key', () => {
    expect(listenersKey(97.30000000000001)).toBe('radio:listeners:97.3');
    expect(listenersKey(0.1 * 3 + 97)).toBe('radio:listeners:97.3');
  });
});

describe('parseStoredFrequency', () => {
  it('parses a stored value back to a number', () => {
    expect(parseStoredFrequency('97.3')).toBe(97.3);
    expect(parseStoredFrequency('108.0')).toBe(108);
  });

  it('returns null for missing or corrupt values', () => {
    expect(parseStoredFrequency(null)).toBeNull();
    expect(parseStoredFrequency(undefined)).toBeNull();
    expect(parseStoredFrequency('')).toBeNull();
    expect(parseStoredFrequency('abc')).toBeNull();
  });
});

describe('resolveLeftFrequency', () => {
  it('is null when the socket was not tuned', () => {
    expect(resolveLeftFrequency(null, 97.3)).toBeNull();
  });

  it('is null when re-tuning to the same frequency (nothing was left)', () => {
    expect(resolveLeftFrequency(97.3, 97.3)).toBeNull();
  });

  it('is the previous frequency when moving to another one', () => {
    expect(resolveLeftFrequency(97.3, 101.1)).toBe(97.3);
  });
});

describe('toListenersPayload', () => {
  it('builds the radio:listeners payload', () => {
    expect(toListenersPayload(97.3, 4)).toEqual({ frequency: 97.3, count: 4 });
  });
});
