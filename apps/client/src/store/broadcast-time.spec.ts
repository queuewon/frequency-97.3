import { describe, expect, it } from 'vitest';
import { broadcastProgress } from './broadcast-time';

const onAir = { startedAt: '2026-12-11T00:00:00.000Z', durationMs: 10_000, content: '0123456789' };
const start = Date.parse(onAir.startedAt);

describe('broadcastProgress', () => {
  it('computes remaining time and typed length from startedAt', () => {
    expect(broadcastProgress(onAir, start + 2_500)).toEqual({
      elapsedMs: 2_500,
      remainingMs: 7_500,
      ratio: 0.25,
      typedLength: 2,
    });
  });

  it('clamps to [0, durationMs] when clocks disagree', () => {
    expect(broadcastProgress(onAir, start - 5_000).remainingMs).toBe(10_000);
    const late = broadcastProgress(onAir, start + 60_000);
    expect(late.remainingMs).toBe(0);
    expect(late.typedLength).toBe(10);
  });
});
