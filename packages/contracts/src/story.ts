import type { WsAck } from './common.js';

export const STORY_CONTENT_MAX_LENGTH = 500;
export const STORY_NICKNAME_MAX_LENGTH = 20;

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
  clientRequestId: string;
  content: string;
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
  nickname: string | null;
  queueLength: number;
  // ISO 8601
  submittedAt: string;
}
