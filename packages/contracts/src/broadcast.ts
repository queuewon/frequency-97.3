// Story broadcast (on air). Server → client only: there is no client → server event and no ack.
// How long a story stays on air (durationMs) is computed inside the server and is not part of the contract.

// Number of prepared voice files on the client; voiceId is always in [0, BROADCAST_VOICE_COUNT).
export const BROADCAST_VOICE_COUNT = 4;

export const BroadcastEvent = {
  // server → clients in the frequency room: a story was taken off the front of that frequency's queue
  // and started airing (queue length dropped by one). Also sent to a single socket that tunes in
  // while a story is on air, with the same payload, so it can join mid-broadcast.
  OnAir: 'broadcast:onAir',
  // server → clients in the frequency room: the on-air story finished airing normally;
  // the frequency has nothing on air until the next broadcast:onAir.
  Ended: 'broadcast:ended',
} as const;
export type BroadcastEvent = (typeof BroadcastEvent)[keyof typeof BroadcastEvent];

// A story taken off a frequency's queue, with its content revealed.
// Same fields as StorySubmittedPayload minus queueLength, plus content.
export interface OnAirStory {
  storyId: string;
  // MHz, normalized to one decimal place.
  frequency: number;
  // null means "no nickname".
  nickname: string | null;
  content: string;
  // ISO 8601: when the story was submitted.
  submittedAt: string;
}

export interface BroadcastOnAirPayload extends OnAirStory {
  // ISO 8601: when the server started airing this story. Unchanged when re-sent to a late tuner.
  startedAt: string;
  // Milliseconds of air time decided by the server. The client computes the remaining time
  // as startedAt + durationMs - now; the server sends broadcast:ended when it elapses.
  durationMs: number;
  // Integer in [0, BROADCAST_VOICE_COUNT). Chosen by the server so every listener on the
  // frequency hears the same voice file.
  voiceId: number;
  // Stories left in that frequency's queue after this one was taken off (0 or more).
  queueLength: number;
}

export interface BroadcastEndedPayload {
  storyId: string;
  // MHz, normalized to one decimal place.
  frequency: number;
  // Stories left in that frequency's queue when the broadcast ended (0 or more).
  queueLength: number;
}
