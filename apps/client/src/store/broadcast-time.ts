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
  const durationMs = Math.max(0, onAir.durationMs);
  const startedMs = Date.parse(onAir.startedAt);
  const rawElapsed = Number.isNaN(startedMs) ? 0 : nowMs - startedMs;
  const elapsedMs = Math.min(durationMs, Math.max(0, rawElapsed));
  const ratio = durationMs === 0 ? 1 : elapsedMs / durationMs;
  return {
    elapsedMs,
    remainingMs: durationMs - elapsedMs,
    ratio,
    typedLength: Math.floor(onAir.content.length * ratio),
  };
}
