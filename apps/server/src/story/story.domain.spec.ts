import {
  CommonErrorCode,
  STORY_CLIENT_REQUEST_ID_MAX_LENGTH,
  STORY_CONTENT_MAX_LENGTH,
  STORY_NICKNAME_MAX_LENGTH,
  StoryErrorCode,
} from '@frequency/contracts';
import {
  classifyOrphan,
  frequencyFromOnAirKey,
  isDuplicateKeyError,
  ORPHAN_GRACE_MS,
  STORY_ONAIR_KEY_PATTERN,
  storyOnAirKey,
  storyQueueKey,
  storyRecentKey,
  parseRecentEntry,
  frequencyFromQueueKey,
  STORY_QUEUE_KEY_PATTERN,
  toOnAirStory,
  toSubmitResult,
  toSubmittedPayload,
  validateStorySubmission,
} from './story.domain';

describe('validateStorySubmission', () => {
  const base = { clientRequestId: 'req-1', content: 'hello' };

  it('accepts a valid payload and trims content and nickname', () => {
    expect(validateStorySubmission({ ...base, content: '  hello  ', nickname: '  dj  ' })).toEqual({
      ok: true,
      value: { clientRequestId: 'req-1', content: 'hello', nickname: 'dj' },
    });
  });

  it('treats a missing, empty or blank nickname as null', () => {
    expect(validateStorySubmission(base)).toMatchObject({ ok: true, value: { nickname: null } });
    expect(validateStorySubmission({ ...base, nickname: '' })).toMatchObject({
      ok: true,
      value: { nickname: null },
    });
    expect(validateStorySubmission({ ...base, nickname: '   ' })).toMatchObject({
      ok: true,
      value: { nickname: null },
    });
  });

  it.each(['', '   ', '\n\t'])('rejects empty content %j with STORY_CONTENT_EMPTY', (content) => {
    expect(validateStorySubmission({ ...base, content })).toMatchObject({
      ok: false,
      error: { code: StoryErrorCode.ContentEmpty },
    });
  });

  it('accepts content at exactly the max length', () => {
    const content = 'a'.repeat(STORY_CONTENT_MAX_LENGTH);
    expect(validateStorySubmission({ ...base, content })).toMatchObject({ ok: true });
  });

  it('rejects content over the max length with STORY_CONTENT_TOO_LONG', () => {
    const content = 'a'.repeat(STORY_CONTENT_MAX_LENGTH + 1);
    expect(validateStorySubmission({ ...base, content })).toMatchObject({
      ok: false,
      error: { code: StoryErrorCode.ContentTooLong },
    });
  });

  it('measures length after trimming', () => {
    const content = ` ${'a'.repeat(STORY_CONTENT_MAX_LENGTH)} `;
    expect(validateStorySubmission({ ...base, content })).toMatchObject({ ok: true });
  });

  it('accepts a nickname at exactly the max length', () => {
    const nickname = 'n'.repeat(STORY_NICKNAME_MAX_LENGTH);
    expect(validateStorySubmission({ ...base, nickname })).toMatchObject({ ok: true });
  });

  it('rejects a nickname over the max length with VALIDATION_FAILED', () => {
    const nickname = 'n'.repeat(STORY_NICKNAME_MAX_LENGTH + 1);
    expect(validateStorySubmission({ ...base, nickname })).toMatchObject({
      ok: false,
      error: { code: CommonErrorCode.ValidationFailed },
    });
  });

  it('accepts a clientRequestId at exactly the max length and trims it', () => {
    const clientRequestId = 'r'.repeat(STORY_CLIENT_REQUEST_ID_MAX_LENGTH);
    expect(
      validateStorySubmission({ ...base, clientRequestId: ` ${clientRequestId} ` }),
    ).toMatchObject({ ok: true, value: { clientRequestId } });
  });

  it('rejects a clientRequestId over the max length with VALIDATION_FAILED', () => {
    const clientRequestId = 'r'.repeat(STORY_CLIENT_REQUEST_ID_MAX_LENGTH + 1);
    expect(validateStorySubmission({ ...base, clientRequestId })).toMatchObject({
      ok: false,
      error: { code: CommonErrorCode.ValidationFailed },
    });
  });

  it.each([
    ['null payload', null],
    ['missing clientRequestId', { content: 'x' }],
    ['empty clientRequestId', { clientRequestId: '', content: 'x' }],
    ['whitespace-only clientRequestId', { clientRequestId: ' \t\n ', content: 'x' }],
    ['non-string clientRequestId', { clientRequestId: 42, content: 'x' }],
    ['non-string content', { clientRequestId: 'r', content: 42 }],
    ['non-string nickname', { clientRequestId: 'r', content: 'x', nickname: 7 }],
    ['null nickname', { clientRequestId: 'r', content: 'x', nickname: null }],
  ])('rejects malformed input (%s) with VALIDATION_FAILED', (_label, payload) => {
    expect(validateStorySubmission(payload)).toMatchObject({
      ok: false,
      error: { code: CommonErrorCode.ValidationFailed },
    });
  });
});

describe('storyQueueKey', () => {
  it('is prefixed with story: and keyed by one-decimal frequency', () => {
    expect(storyQueueKey(97.3)).toBe('story:queue:97.3');
    expect(storyQueueKey(100)).toBe('story:queue:100.0');
  });

  it('gives the same key for float noise around the same frequency', () => {
    expect(storyQueueKey(0.1 + 97.2)).toBe(storyQueueKey(97.3));
  });
});

describe('storyOnAirKey', () => {
  it('is keyed by one-decimal frequency like the queue key', () => {
    expect(storyOnAirKey(97.3)).toBe('story:onair:97.3');
    expect(storyOnAirKey(100)).toBe('story:onair:100.0');
    expect(storyOnAirKey(0.1 + 97.2)).toBe(storyOnAirKey(97.3));
  });

  it('is matched by the SCAN pattern', () => {
    expect(STORY_ONAIR_KEY_PATTERN).toBe('story:onair:*');
    expect(storyOnAirKey(88.1).startsWith(STORY_ONAIR_KEY_PATTERN.slice(0, -1))).toBe(true);
  });
});

describe('frequencyFromOnAirKey', () => {
  it('round-trips keys built by storyOnAirKey', () => {
    expect(frequencyFromOnAirKey(storyOnAirKey(97.3))).toBe(97.3);
    expect(frequencyFromOnAirKey(storyOnAirKey(100))).toBe(100);
  });

  it.each([
    'story:onair:97.30',
    'story:onair:97',
    'story:onair:',
    'story:onair:abc',
    'story:queue:97.3',
    'other:onair:97.3',
  ])('rejects %s', (key) => {
    expect(frequencyFromOnAirKey(key)).toBeNull();
  });
});

describe('frequencyFromQueueKey', () => {
  it('round-trips keys built by storyQueueKey', () => {
    expect(frequencyFromQueueKey(storyQueueKey(97.3))).toBe(97.3);
    expect(frequencyFromQueueKey(storyQueueKey(100))).toBe(100);
  });

  it('is matched by the SCAN pattern', () => {
    expect(STORY_QUEUE_KEY_PATTERN).toBe('story:queue:*');
    expect(storyQueueKey(88.1).startsWith(STORY_QUEUE_KEY_PATTERN.slice(0, -1))).toBe(true);
  });

  it.each([
    'story:queue:97.30',
    'story:queue:97',
    'story:queue:100',
    'story:queue:',
    'story:queue:abc',
    'story:onair:97.3',
    'other:queue:97.3',
  ])('rejects %s', (key) => {
    expect(frequencyFromQueueKey(key)).toBeNull();
  });
});

describe('classifyOrphan', () => {
  // ObjectId whose creation time is the given Unix seconds.
  const idAt = (seconds: number) => seconds.toString(16).padStart(8, '0') + '0'.repeat(16);
  const created = 1_800_000_000;
  const createdMs = created * 1000;

  it.each([
    ['not hex', 'z'.repeat(24)],
    ['too short', 'a'.repeat(23)],
    ['too long', 'a'.repeat(25)],
    ['empty', ''],
  ])('is invalid for a non-ObjectId (%s)', (_label, id) => {
    expect(classifyOrphan(id, createdMs)).toBe('invalid');
  });

  it('is recent at creation and up to the grace limit', () => {
    expect(classifyOrphan(idAt(created), createdMs)).toBe('recent');
    expect(classifyOrphan(idAt(created), createdMs + ORPHAN_GRACE_MS)).toBe('recent');
  });

  it('is stale just past the grace limit', () => {
    expect(classifyOrphan(idAt(created), createdMs + ORPHAN_GRACE_MS + 1)).toBe('stale');
  });

  it('treats small clock skew (id ahead of now) as recent and large skew as stale', () => {
    expect(classifyOrphan(idAt(created), createdMs - 3_000)).toBe('recent');
    expect(classifyOrphan(idAt(created), createdMs - ORPHAN_GRACE_MS - 1)).toBe('stale');
  });

  it('accepts upper-case hex', () => {
    expect(classifyOrphan(idAt(created).toUpperCase(), createdMs)).toBe('recent');
  });
});

describe('result mapping', () => {
  const stored = {
    storyId: 's1',
    frequency: 97.3,
    nickname: null,
    queuePosition: 3,
    submittedAt: new Date('2026-12-10T00:00:00.000Z'),
  };

  it('toSubmitResult carries the stored position and duplicate flag', () => {
    expect(toSubmitResult(stored, true)).toEqual({
      storyId: 's1',
      frequency: 97.3,
      queuePosition: 3,
      duplicate: true,
    });
  });

  it('toSubmittedPayload uses the queue position as queue length and ISO time', () => {
    expect(toSubmittedPayload(stored)).toEqual({
      storyId: 's1',
      frequency: 97.3,
      nickname: null,
      queueLength: 3,
      submittedAt: '2026-12-10T00:00:00.000Z',
    });
  });
});

describe('storyRecentKey', () => {
  it('uses the story: prefix and formatFrequency like the other story keys', () => {
    expect(storyRecentKey(97.3)).toBe('story:recent:97.3');
    expect(storyRecentKey(100)).toBe('story:recent:100.0');
    expect(storyRecentKey(0.1 + 97.2)).toBe(storyRecentKey(97.3));
  });
});

describe('parseRecentEntry', () => {
  const entry = {
    storyId: 's1',
    frequency: 97.3,
    nickname: 'dj',
    queueLength: 2,
    submittedAt: '2026-12-10T00:00:00.000Z',
  };

  it('round-trips a stored story:submitted payload', () => {
    expect(parseRecentEntry(JSON.stringify(entry))).toEqual(entry);
    const anonymous = { ...entry, nickname: null };
    expect(parseRecentEntry(JSON.stringify(anonymous))).toEqual(anonymous);
  });

  it('keeps only the payload fields', () => {
    expect(parseRecentEntry(JSON.stringify({ ...entry, extra: 1 }))).toEqual(entry);
  });

  it.each([
    ['not JSON', '{oops'],
    ['JSON null', 'null'],
    ['a JSON string', '"s1"'],
    ['missing storyId', JSON.stringify({ ...entry, storyId: undefined })],
    ['string frequency', JSON.stringify({ ...entry, frequency: '97.3' })],
    ['numeric nickname', JSON.stringify({ ...entry, nickname: 7 })],
    ['missing nickname', JSON.stringify({ ...entry, nickname: undefined })],
    ['fractional queueLength', JSON.stringify({ ...entry, queueLength: 1.5 })],
    ['negative queueLength', JSON.stringify({ ...entry, queueLength: -1 })],
    ['numeric submittedAt', JSON.stringify({ ...entry, submittedAt: 0 })],
  ])('returns null for %s', (_label, raw) => {
    expect(parseRecentEntry(raw)).toBeNull();
  });
});

describe('toOnAirStory', () => {
  it('maps a stored document to the on-air shape with ISO time', () => {
    const doc = {
      frequency: 97.3,
      nickname: null,
      content: 'hello',
      submittedAt: new Date('2026-12-10T00:00:00.000Z'),
    };
    expect(toOnAirStory('s1', doc)).toEqual({
      storyId: 's1',
      frequency: 97.3,
      nickname: null,
      content: 'hello',
      submittedAt: '2026-12-10T00:00:00.000Z',
    });
  });
});

describe('isDuplicateKeyError', () => {
  it('detects Mongo E11000', () => {
    expect(isDuplicateKeyError({ code: 11000 })).toBe(true);
  });

  it.each([new Error('boom'), { code: 121 }, null, 'x'])('ignores other errors (%p)', (err) => {
    expect(isDuplicateKeyError(err)).toBe(false);
  });
});
