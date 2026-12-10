import type { WsAck } from './common.js';

export const STORY_CONTENT_MAX_LENGTH = 500;
export const STORY_NICKNAME_MAX_LENGTH = 20;
// Clients send a UUID (36 chars); the limit leaves headroom for other id formats.
// The server trims clientRequestId; if it is then empty or longer than this, the ack is VALIDATION_FAILED.
export const STORY_CLIENT_REQUEST_ID_MAX_LENGTH = 64;

export const StoryEvent = {
  // client → server: submit a story to the socket's currently tuned frequency;
  // server persists it to MongoDB (idempotent on clientRequestId) and appends it to that frequency's queue.
  Submit: 'story:submit',
  // server → clients in the frequency room: a new story entered the queue; queue length changed.
  Submitted: 'story:submitted',
} as const;
export type StoryEvent = (typeof StoryEvent)[keyof typeof StoryEvent];

export const StoryErrorCode = {
  NotTuned: 'STORY_NOT_TUNED',
  ContentTooLong: 'STORY_CONTENT_TOO_LONG',
  ContentEmpty: 'STORY_CONTENT_EMPTY',
} as const;
export type StoryErrorCode = (typeof StoryErrorCode)[keyof typeof StoryErrorCode];

export interface StorySubmitPayload {
  // Client-generated UUID; resubmitting the same id returns the original result.
  // Trimmed by the server; empty or longer than STORY_CLIENT_REQUEST_ID_MAX_LENGTH -> VALIDATION_FAILED.
  clientRequestId: string;
  content: string;
  // Omit the field when there is no nickname (do not send null).
  // null or any non-string value -> VALIDATION_FAILED.
  // Empty or whitespace-only strings are treated as "no nickname" (stored and broadcast as null).
  // Trimmed by the server before the STORY_NICKNAME_MAX_LENGTH check.
  nickname?: string;
}

export interface StorySubmitResult {
  storyId: string;
  // Taken from the server session, not from the client.
  frequency: number;
  // 1-based position in the frequency's queue at submit time.
  queuePosition: number;
  // true when clientRequestId was already processed and this is the stored result.
  duplicate: boolean;
}

export type StorySubmitAck = WsAck<StorySubmitResult, StoryErrorCode>;

// Content is withheld until the story goes on air.
export interface StorySubmittedPayload {
  storyId: string;
  frequency: number;
  // null means "no nickname".
  nickname: string | null;
  queueLength: number;
  // ISO 8601
  submittedAt: string;
}
