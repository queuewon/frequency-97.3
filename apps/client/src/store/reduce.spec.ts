import { STORY_RECENT_LIMIT, StoryErrorCode } from '@frequency/contracts';
import { describe, expect, it } from 'vitest';
import { acceptsFrequency, mergeRecentSubmitted, normalizeDial, reduce } from './reduce';
import { canRetrySubmit, needsRetune } from './selectors';
import { type ClientState, createInitialState } from './state';
import { ended, listeners, onAir, snapshot, submitted, submittedPayload } from './testing/fixtures';

function tunedTo(frequency: number): ClientState {
  let state = reduce(createInitialState('id-0'), { type: 'connected' });
  state = reduce(state, { type: 'tuneStarted', frequency });
  return reduce(state, {
    type: 'tuneAcked',
    seq: state.tuneSeq,
    ack: { ok: true, data: { frequency } },
  });
}

describe('normalizeDial', () => {
  it('clamps to the band and snaps to 0.1', () => {
    expect(normalizeDial(80)).toBe(87.5);
    expect(normalizeDial(200)).toBe(108);
    expect(normalizeDial(97.30000000000001)).toBe(97.3);
    expect(normalizeDial(97.26)).toBe(97.3);
  });
});

describe('acceptsFrequency', () => {
  it('compares with formatFrequency, not float equality', () => {
    const state = tunedTo(97.3);
    expect(acceptsFrequency(state, 97.30000000000001)).toBe(true);
    expect(acceptsFrequency(state, 97.4)).toBe(false);
  });

  it('accepts nothing before any tune', () => {
    const state = reduce(createInitialState('id-0'), { type: 'connected' });
    expect(acceptsFrequency(state, 97.3)).toBe(false);
  });

  it('accepts only the requested frequency while a tune is pending', () => {
    const state = reduce(tunedTo(97.3), { type: 'tuneStarted', frequency: 100 });
    expect(acceptsFrequency(state, 100)).toBe(true);
    expect(acceptsFrequency(state, 97.3)).toBe(false);
  });
});

describe('mergeRecentSubmitted', () => {
  const at = (storyId: string, second: number) =>
    submittedPayload({
      storyId,
      submittedAt: `2026-12-11T00:00:${String(second).padStart(2, '0')}.000Z`,
    });

  it('orders by submittedAt, newest first, whatever the input order', () => {
    const merged = mergeRecentSubmitted([at('a', 1)], [at('c', 3), at('b', 2)]);
    expect(merged.map((s) => s.storyId)).toEqual(['c', 'b', 'a']);
  });

  it('keeps one entry per storyId, preferring the primary list', () => {
    const primary = { ...at('a', 1), nickname: 'primary' };
    const merged = mergeRecentSubmitted([primary], [at('a', 1), at('b', 2)]);
    expect(merged.map((s) => s.storyId)).toEqual(['b', 'a']);
    expect(merged[1].nickname).toBe('primary');
  });

  it(`keeps at most STORY_RECENT_LIMIT (${STORY_RECENT_LIMIT}) items`, () => {
    const merged = mergeRecentSubmitted(
      [at('a', 1), at('b', 2)],
      [at('c', 3), at('d', 4), at('e', 5)],
    );
    expect(merged).toHaveLength(STORY_RECENT_LIMIT);
    expect(merged.map((s) => s.storyId)).toEqual(['e', 'd', 'c']);
  });
});

describe('reduce', () => {
  it('keeps the newest three submitted notices', () => {
    let state = tunedTo(97.3);
    for (const id of ['a', 'b', 'c', 'd']) {
      state = reduce(state, { type: 'serverEvent', event: submitted({ storyId: id }) });
    }
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['d', 'c', 'b']);
  });

  it('keeps a story:submitted delivered twice only once', () => {
    let state = tunedTo(97.3);
    state = reduce(state, { type: 'serverEvent', event: submitted({ storyId: 'a' }) });
    state = reduce(state, { type: 'serverEvent', event: submitted({ storyId: 'a' }) });
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['a']);
  });

  it('updates listeners and queue length from accepted events', () => {
    let state = tunedTo(97.3);
    state = reduce(state, { type: 'serverEvent', event: listeners(97.3, 2) });
    state = reduce(state, { type: 'serverEvent', event: onAir({ queueLength: 4 }) });
    expect(state.listeners).toBe(2);
    expect(state.queueLength).toBe(4);
    state = reduce(state, { type: 'serverEvent', event: ended({ queueLength: 3 }) });
    expect(state.onAir).toBeNull();
    expect(state.queueLength).toBe(3);
  });

  it('returns the same state object for dropped events', () => {
    const state = tunedTo(97.3);
    expect(reduce(state, { type: 'serverEvent', event: listeners(100, 1) })).toBe(state);
  });

  it('ignores a submit ack for another clientRequestId', () => {
    let state = tunedTo(97.3);
    state = reduce(state, {
      type: 'submitStarted',
      payload: { clientRequestId: 'id-0', content: 'x' },
    });
    const next = reduce(state, {
      type: 'submitTimedOut',
      clientRequestId: 'other',
    });
    expect(next).toBe(state);
  });

  it('on STORY_NOT_TUNED drops the confirmed frequency and keeps the submission retryable', () => {
    let state = reduce(tunedTo(97.3), { type: 'serverEvent', event: listeners(97.3, 4) });
    state = reduce(state, {
      type: 'submitStarted',
      payload: { clientRequestId: 'id-0', content: 'x' },
    });
    state = reduce(state, {
      type: 'submitAcked',
      clientRequestId: 'id-0',
      ack: { ok: false, error: { code: StoryErrorCode.NotTuned, message: 'x' } },
      nextClientRequestId: 'id-1',
    });
    expect(state.tunedFrequency).toBeNull();
    expect(state.wantedFrequency).toBe(97.3);
    expect(state.listeners).toBeNull();
    expect(state.clientRequestId).toBe('id-0');
    expect(state.submission).toMatchObject({
      status: 'failed',
      retryable: true,
      payload: { clientRequestId: 'id-0' },
      error: { code: StoryErrorCode.NotTuned },
    });
    expect(needsRetune(state)).toBe(true);
    expect(canRetrySubmit(state)).toBe(false);
  });
});

describe('story:snapshot', () => {
  const item = (storyId: string, second: number) =>
    submittedPayload({ storyId, submittedAt: `2026-12-11T00:00:0${second}.000Z` });
  const pendingTo = (frequency: number) =>
    reduce(reduce(createInitialState('id-0'), { type: 'connected' }), {
      type: 'tuneStarted',
      frequency,
    });

  it('fills recent submissions and the queue length while the tune is pending', () => {
    const state = reduce(pendingTo(97.3), {
      type: 'serverEvent',
      event: snapshot({ queueLength: 2, recent: [item('b', 2), item('a', 1)] }),
    });
    expect(state.queueLength).toBe(2);
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['b', 'a']);
  });

  it('ignores a snapshot for another frequency, pending or confirmed', () => {
    const pending = pendingTo(100);
    const event = snapshot({ frequency: 97.3, queueLength: 5, recent: [item('a', 1)] });
    expect(reduce(pending, { type: 'serverEvent', event })).toBe(pending);
    const tuned = tunedTo(100);
    expect(reduce(tuned, { type: 'serverEvent', event })).toBe(tuned);
  });

  it('keeps a story:submitted that arrived before the snapshot', () => {
    let state = pendingTo(97.3);
    state = reduce(state, {
      type: 'serverEvent',
      event: submitted({ storyId: 'new', submittedAt: '2026-12-11T00:00:09.000Z', queueLength: 3 }),
    });
    state = reduce(state, {
      type: 'serverEvent',
      event: snapshot({ queueLength: 2, recent: [item('b', 2), item('a', 1)] }),
    });
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['new', 'b', 'a']);
    expect(state.queueLength).toBe(2);
  });

  it('keeps one entry when the snapshot repeats a storyId already shown', () => {
    let state = reduce(pendingTo(97.3), {
      type: 'serverEvent',
      event: submitted({ storyId: 'b', submittedAt: item('b', 2).submittedAt }),
    });
    state = reduce(state, {
      type: 'serverEvent',
      event: snapshot({ recent: [item('b', 2), item('a', 1)] }),
    });
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['b', 'a']);
  });

  it('is kept by the tune ack that follows it', () => {
    let state = pendingTo(97.3);
    state = reduce(state, {
      type: 'serverEvent',
      event: snapshot({ queueLength: 1, recent: [item('a', 1)] }),
    });
    state = reduce(state, {
      type: 'tuneAcked',
      seq: state.tuneSeq,
      ack: { ok: true, data: { frequency: 97.3 } },
    });
    expect(state.tunedFrequency).toBe(97.3);
    expect(state.queueLength).toBe(1);
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['a']);
  });

  it('is dropped when not connected', () => {
    const state = reduce(pendingTo(97.3), { type: 'disconnected' });
    expect(reduce(state, { type: 'serverEvent', event: snapshot() })).toBe(state);
  });
});
