// Pure broadcast domain logic: no IO, no Nest, no timers. BroadcastService
// wires these to the scheduler.
import { BROADCAST_VOICE_COUNT } from '@frequency/contracts';

const AIR_BASE_MS = 8000;
const AIR_PER_CHAR_MS = 80;
const AIR_MAX_MS = 45000;

// Delay before retrying after an infrastructure failure (claimNext or
// completeAir threw, or the listener count could not be read).
export const BROADCAST_RETRY_DELAY_MS = 5000;

// Air time for one story, in whole milliseconds:
//   round(min(8000 + 80 * content.length, 45000) * scale)
// content.length counts UTF-16 units (same unit as STORY_CONTENT_MAX_LENGTH).
// scale comes from BROADCAST_DURATION_SCALE (default 1; integration checks use
// a small value such as 0.05 to shorten broadcasts). The cap applies before
// scale, so scale shrinks or stretches every broadcast proportionally.
export function airDurationMs(content: string, scale: number): number {
  const base = Math.min(AIR_BASE_MS + AIR_PER_CHAR_MS * content.length, AIR_MAX_MS);
  return Math.round(base * scale);
}

// Voice for a story: an integer in [0, BROADCAST_VOICE_COUNT), determined only
// by storyId (same id -> same voice, on every call and every server), so every
// listener on the frequency plays the same voice file.
// FNV-1a (32-bit) over the UTF-16 units: stable across processes, unlike any
// randomness, and spreads ObjectId hex strings evenly enough for a handful of voices.
export function pickVoiceId(storyId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < storyId.length; i++) {
    hash ^= storyId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % BROADCAST_VOICE_COUNT;
}

// BROADCAST_DURATION_SCALE from the environment: a positive finite number, or 1
// when it is missing, blank, not a number, zero or negative.
export function parseDurationScale(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 1;
}
