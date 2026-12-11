import type { BroadcastOnAirPayload } from '@frequency/contracts';

export interface BroadcastProgress {
  elapsedMs: number;
  remainingMs: number;
  // 0..1 share of the air time already elapsed.
  ratio: number;
  // How many characters of the content have been "read out" so far, so a
  // listener who tunes in mid-broadcast sees the same position as everyone else.
  typedLength: number;
}

// Position in an on-air story at `nowMs`. Callers pass the clock (renderers
// use Date.now()); the store never holds "now".
// Limitation: startedAt comes from the server clock and nowMs from the client
// clock, so clock skew shifts the position. The result is clamped to
// [0, durationMs]; broadcast:ended from the server is what actually ends it.
export function broadcastProgress(
  onAir: Pick<BroadcastOnAirPayload, 'startedAt' | 'durationMs' | 'content'>,
  nowMs: number,
): BroadcastProgress {
  const { elapsedMs, remainingMs, ratio } = timeWindow(onAir.startedAt, onAir.durationMs, nowMs);
  return {
    elapsedMs,
    remainingMs,
    ratio,
    typedLength: Math.floor(onAir.content.length * ratio),
  };
}

export interface TimeWindow {
  // Unclamped nowMs - startedAt (negative when the server clock is ahead).
  rawElapsedMs: number;
  elapsedMs: number;
  remainingMs: number;
  ratio: number;
}

// Position inside [startedAt, startedAt + durationMs] at nowMs, clamped to it.
// Same clock-skew limitation as broadcastProgress.
export function timeWindow(startedAt: string, durationMs: number, nowMs: number): TimeWindow {
  const duration = Math.max(0, durationMs);
  const startedMs = Date.parse(startedAt);
  const rawElapsedMs = Number.isNaN(startedMs) ? 0 : nowMs - startedMs;
  const elapsedMs = Math.min(duration, Math.max(0, rawElapsedMs));
  return {
    rawElapsedMs,
    elapsedMs,
    remainingMs: duration - elapsedMs,
    ratio: duration === 0 ? 1 : elapsedMs / duration,
  };
}
