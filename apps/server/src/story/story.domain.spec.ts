import {
  CommonErrorCode,
  STORY_CLIENT_REQUEST_ID_MAX_LENGTH,
  STORY_CONTENT_MAX_LENGTH,
  STORY_NICKNAME_MAX_LENGTH,
  StoryErrorCode,
} from '@frequency/contracts';
import {
  isDuplicateKeyError,
  storyQueueKey,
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
