// Pure broadcast domain logic: no IO, no Nest, no timers. BroadcastService
// wires these to the scheduler.
import { BROADCAST_VOICE_COUNT } from '@frequency/contracts';

// Air time for one story, in milliseconds:
//   min(8000 + 80 * content.length, 45000) * scale
// content.length counts UTF-16 units (same unit as STORY_CONTENT_MAX_LENGTH).
// scale comes from BROADCAST_DURATION_SCALE (default 1; integration checks use
// a small value such as 0.05 to shorten broadcasts). The cap applies before
// scale, so scale shrinks or stretches every broadcast proportionally.
export function airDurationMs(content: string, scale: number): number {
  void content;
  void scale;
  throw new Error('not implemented');
}

// Voice for a story: an integer in [0, BROADCAST_VOICE_COUNT), determined only
// by storyId (same id -> same voice, on every call and every server), so every
// listener on the frequency plays the same voice file.
export function pickVoiceId(storyId: string): number {
  void storyId;
  void BROADCAST_VOICE_COUNT;
  throw new Error('not implemented');
}
