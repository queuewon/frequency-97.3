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

// Redis list holding queued story ids for one frequency (FIFO: RPUSH at the
// tail, claimed from the head with LMOVE into storyOnAirKey).
// The frequency part comes from contracts' formatFrequency, so it matches
// room names and radio keys for the same frequency.
export function storyQueueKey(frequency: number): string {
  return `story:queue:${formatFrequency(frequency)}`;
}

// Redis list of claimed (in-flight) story ids for one frequency: an id moves
// here from the queue head on claim and is removed after airedAt is written.
// Same frequency formatting as storyQueueKey.
export function storyOnAirKey(frequency: number): string {
  return `story:onair:${formatFrequency(frequency)}`;
}

// Redis list of the frequency's most recent story:submitted payloads (JSON),
// newest at the head (LPUSH), trimmed to STORY_RECENT_LIMIT. Read on tune for
// story:snapshot. Same frequency formatting as storyQueueKey.
export function storyRecentKey(frequency: number): string {
  return `story:recent:${formatFrequency(frequency)}`;
}

// SCAN MATCH pattern for every in-flight list (startup recovery).
export const STORY_ONAIR_KEY_PATTERN = 'story:onair:*';

// Frequency of an in-flight key found by SCAN, or null when the key is not one
// that storyOnAirKey would build (e.g. 'story:onair:97.30' or a foreign key).
// The round trip guarantees that keys rebuilt from the result are the same key.
export function frequencyFromOnAirKey(key: string): number | null {
  return frequencyFromKey(key, 'story:onair:', storyOnAirKey);
}

// SCAN MATCH pattern for every queue list (admin snapshot).
export const STORY_QUEUE_KEY_PATTERN = 'story:queue:*';

// Frequency of a queue key found by SCAN, or null when the key is not one
// that storyQueueKey would build. Same round-trip check as
// frequencyFromOnAirKey.
export function frequencyFromQueueKey(key: string): number | null {
  return frequencyFromKey(key, 'story:queue:', storyQueueKey);
}

// Shared by the two parsers above: the number after prefix, accepted only when
// build(frequency) gives back exactly key.
function frequencyFromKey(
  key: string,
  prefix: string,
  build: (frequency: number) => string,
): number | null {
  if (!key.startsWith(prefix)) return null;
  const frequency = Number(key.slice(prefix.length));
  if (!Number.isFinite(frequency)) return null;
  return build(frequency) === key ? frequency : null;
}

// A queued id without a Mongo document whose ObjectId is younger than this is
// treated as a submit still inserting (submit enqueues before it inserts).
// ObjectId time has 1 s resolution, so the effective window is 9-10 s.
export const ORPHAN_GRACE_MS = 10_000;

// retryAfterMs for { kind: 'pending' }. Fixed rather than "time left in the
// grace window": the submit's insert normally lands within milliseconds, so a
// short fixed wait picks the story up promptly, and an id that never gets a
// document costs at most ORPHAN_GRACE_MS / 500 = 20 cheap retries before it
// turns stale and is dropped.
export const PENDING_RETRY_AFTER_MS = 500;

export type OrphanVerdict =
  // Not a 24-hex ObjectId: can never have a document; drop it.
  | 'invalid'
  // ObjectId created within ORPHAN_GRACE_MS of now: the insert may still land.
  | 'recent'
  // Older than that: a crash leftover; drop it.
  | 'stale';

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

// Classify a queued id by its ObjectId creation time (first 4 bytes, Unix
// seconds) against now (ms). Pure: callers pass now so tests can fix the clock.
// Also used before the Mongo lookup to reject ids that are not ObjectIds.
// A timestamp ahead of now (clock skew) counts as recent within the same window.
export function classifyOrphan(storyId: string, now: number): OrphanVerdict {
  if (!OBJECT_ID_HEX.test(storyId)) return 'invalid';
  const createdAtMs = parseInt(storyId.slice(0, 8), 16) * 1000;
  return Math.abs(now - createdAtMs) <= ORPHAN_GRACE_MS ? 'recent' : 'stale';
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

// One story:recent:<freq> entry back into the payload it was stored from, or
// null when it is not valid JSON of that shape (the caller skips it). Checks
// every field so a corrupted entry never reaches a client.
export function parseRecentEntry(raw: string): StorySubmittedPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { storyId, frequency, nickname, queueLength, submittedAt } = value as Record<
    string,
    unknown
  >;
  if (
    typeof storyId !== 'string' ||
    typeof frequency !== 'number' ||
    !Number.isFinite(frequency) ||
    (nickname !== null && typeof nickname !== 'string') ||
    typeof queueLength !== 'number' ||
    !Number.isInteger(queueLength) ||
    queueLength < 0 ||
    typeof submittedAt !== 'string'
  ) {
    return null;
  }
  return { storyId, frequency, nickname, queueLength, submittedAt };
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
