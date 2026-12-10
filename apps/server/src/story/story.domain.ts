// Pure story domain logic: no IO, no Nest. StoryService wires these to Mongo/Redis.
import {
  CommonErrorCode,
  formatFrequency,
  type OnAirStory,
  STORY_CLIENT_REQUEST_ID_MAX_LENGTH,
  STORY_CONTENT_MAX_LENGTH,
  STORY_NICKNAME_MAX_LENGTH,
  StoryErrorCode,
  type StorySubmitResult,
  type StorySubmittedPayload,
  type WsError,
} from '@frequency/contracts';

export type StoryValidationError = WsError<StoryErrorCode | CommonErrorCode>;

export interface ValidStorySubmission {
  clientRequestId: string;
  content: string;
  nickname: string | null;
}

export type StoryValidationResult =
  { ok: true; value: ValidStorySubmission } | { ok: false; error: StoryValidationError };

// The persisted facts a submit result is rebuilt from (new or duplicate).
export interface StoredStory {
  storyId: string;
  frequency: number;
  nickname: string | null;
  queuePosition: number;
  submittedAt: Date;
}

// Result of StoryService.claimNext. OnAirStory is the contracts shape
// (broadcast:onAir payload minus the fields the broadcast module adds).
export type ClaimResult =
  // The story is now in-flight (story:onair:<freq>); queueLength is what is
  // left in that frequency's queue after the claim (0 or more).
  | { kind: 'story'; story: OnAirStory; queueLength: number }
  // The queue is empty: nothing to air on this frequency.
  | { kind: 'empty' }
  // The head id is a recent orphan (no document, ObjectId under 10 s old),
  // moved back to the queue head; call claimNext again after retryAfterMs (ms).
  | { kind: 'pending'; retryAfterMs: number };

const fail = (code: StoryValidationError['code'], message: string): StoryValidationResult => ({
  ok: false,
  error: { code, message },
});

// Payload arrives from the socket untyped, so every field is checked at runtime.
// Lengths are UTF-16 units after trim, matching the client's input maxlength.
export function validateStorySubmission(payload: unknown): StoryValidationResult {
  if (typeof payload !== 'object' || payload === null) {
    return fail(CommonErrorCode.ValidationFailed, 'payload must be an object');
  }
  const { clientRequestId, content, nickname } = payload as Record<string, unknown>;

  if (typeof clientRequestId !== 'string') {
    return fail(CommonErrorCode.ValidationFailed, 'clientRequestId is required');
  }
  const trimmedRequestId = clientRequestId.trim();
  if (trimmedRequestId === '') {
    return fail(CommonErrorCode.ValidationFailed, 'clientRequestId is required');
  }
  if (trimmedRequestId.length > STORY_CLIENT_REQUEST_ID_MAX_LENGTH) {
    return fail(
      CommonErrorCode.ValidationFailed,
      `clientRequestId exceeds ${STORY_CLIENT_REQUEST_ID_MAX_LENGTH} characters`,
    );
  }
  if (typeof content !== 'string') {
    return fail(CommonErrorCode.ValidationFailed, 'content must be a string');
  }
  // Contract: omit nickname for "no nickname"; null is not accepted.
  if (nickname !== undefined && typeof nickname !== 'string') {
    return fail(CommonErrorCode.ValidationFailed, 'nickname must be a string when present');
  }

  const trimmedContent = content.trim();
  if (trimmedContent === '') {
    return fail(StoryErrorCode.ContentEmpty, 'content is empty');
  }
  if (trimmedContent.length > STORY_CONTENT_MAX_LENGTH) {
    return fail(
      StoryErrorCode.ContentTooLong,
      `content exceeds ${STORY_CONTENT_MAX_LENGTH} characters`,
    );
  }

  const trimmedNickname = typeof nickname === 'string' ? nickname.trim() : '';
  if (trimmedNickname.length > STORY_NICKNAME_MAX_LENGTH) {
    return fail(
      CommonErrorCode.ValidationFailed,
      `nickname exceeds ${STORY_NICKNAME_MAX_LENGTH} characters`,
    );
  }

  return {
    ok: true,
    value: {
      clientRequestId: trimmedRequestId,
      content: trimmedContent,
      nickname: trimmedNickname === '' ? null : trimmedNickname,
    },
  };
}

// Redis list holding queued story ids for one frequency (FIFO: RPUSH / LPOP).
// The frequency part comes from contracts' formatFrequency, so it matches
// room names and radio keys for the same frequency.
export function storyQueueKey(frequency: number): string {
  return `story:queue:${formatFrequency(frequency)}`;
}

export function toSubmitResult(story: StoredStory, duplicate: boolean): StorySubmitResult {
  return {
    storyId: story.storyId,
    frequency: story.frequency,
    queuePosition: story.queuePosition,
    duplicate,
  };
}

// queueLength equals the new story's position: it was just appended to the tail.
export function toSubmittedPayload(story: StoredStory): StorySubmittedPayload {
  return {
    storyId: story.storyId,
    frequency: story.frequency,
    nickname: story.nickname,
    queueLength: story.queuePosition,
    submittedAt: story.submittedAt.toISOString(),
  };
}

export function toOnAirStory(
  storyId: string,
  doc: { frequency: number; nickname: string | null; content: string; submittedAt: Date },
): OnAirStory {
  return {
    storyId,
    frequency: doc.frequency,
    nickname: doc.nickname,
    content: doc.content,
    submittedAt: doc.submittedAt.toISOString(),
  };
}

// MongoServerError E11000: the clientRequestId unique index rejected the insert.
export function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}
