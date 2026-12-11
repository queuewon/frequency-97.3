import {
  CommonErrorCode,
  FREQUENCY_MAX,
  RadioErrorCode,
  StoryErrorCode,
  type StorySubmitResult,
} from '@frequency/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canRetrySubmit, needsRetune, submitBlock } from './selectors';
import { ClientErrorCode } from './state';
import { createStore, type Store, TUNE_DEBOUNCE_MS } from './store';
import { FakeConnection } from './testing/fake-connection';
import {
  anomaly,
  ended,
  listeners,
  onAir,
  rumor,
  snapshot,
  submitted,
  submittedPayload,
} from './testing/fixtures';

// Let promise callbacks (ack handlers) run.
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

const okTune = (frequency: number) => ({ ok: true as const, data: { frequency } });
const failTune = (code: RadioErrorCode | CommonErrorCode) => ({
  ok: false as const,
  error: { code, message: code },
});

function submitResult(overrides: Partial<StorySubmitResult> = {}): StorySubmitResult {
  return { storyId: 's-1', frequency: 97.3, queuePosition: 1, duplicate: false, ...overrides };
}

let connection: FakeConnection;
let store: Store;
let ids: number;

beforeEach(() => {
  connection = new FakeConnection();
  ids = 0;
  store = createStore({ connection, createId: () => `id-${(ids += 1)}` });
});

afterEach(() => {
  store.dispose();
  vi.useRealTimers();
});

// Connect, power on (tuneNow at the default 97.3) and confirm.
async function tunedIn(): Promise<void> {
  connection.setConnected(true);
  store.tuneNow();
  connection.lastTune().resolve(okTune(97.3));
  await flush();
}

describe('connect and power on', () => {
  it('does not tune on the first connect before power on', () => {
    connection.setConnected(true);
    expect(connection.tuneCalls).toHaveLength(0);
    expect(store.getState().connected).toBe(true);
    expect(needsRetune(store.getState())).toBe(false);
  });

  it('does not tune on reconnect when nothing was ever tuned', () => {
    connection.setConnected(true);
    connection.setConnected(false);
    connection.setConnected(true);
    expect(connection.tuneCalls).toHaveLength(0);
  });

  it('tunes the dial on power on and confirms the ack frequency', async () => {
    connection.setConnected(true);
    store.tuneNow();
    expect(connection.lastTune().payload).toEqual({ frequency: 97.3 });
    expect(store.getState().pendingTune?.frequency).toBe(97.3);
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    expect(store.getState().tunedFrequency).toBe(97.3);
    expect(store.getState().pendingTune).toBeNull();
  });
});

describe('event acceptance', () => {
  it('accepts radio:listeners and broadcast:onAir sent before the tune ack', async () => {
    connection.setConnected(true);
    store.tuneNow();
    connection.emit(listeners(97.3, 2));
    connection.emit(onAir());
    expect(store.getState().listeners).toBe(2);
    expect(store.getState().onAir?.storyId).toBe('story-1');
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    expect(store.getState().onAir?.storyId).toBe('story-1');
  });

  it('drops events for other frequencies, before and after the ack', async () => {
    connection.setConnected(true);
    store.tuneNow();
    connection.emit(listeners(100, 9));
    connection.emit(onAir({ frequency: 100 }));
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    connection.emit(submitted({ frequency: 88.1 }));
    const state = store.getState();
    expect(state.listeners).toBeNull();
    expect(state.onAir).toBeNull();
    expect(state.recentSubmitted).toHaveLength(0);
  });

  it('matches frequencies with formatFrequency (float noise)', async () => {
    await tunedIn();
    connection.emit(listeners(97.30000000000001, 3));
    expect(store.getState().listeners).toBe(3);
  });

  it('drops the old frequency events while tuning to a new one', async () => {
    await tunedIn();
    store.setDial(100);
    store.tuneNow();
    connection.emit(listeners(97.3, 5));
    expect(store.getState().listeners).toBeNull();
    connection.emit(listeners(100, 1));
    expect(store.getState().listeners).toBe(1);
  });
});

describe('tune results', () => {
  it('ignores stale acks and keeps only the newest request', async () => {
    connection.setConnected(true);
    store.setDial(90);
    store.tuneNow();
    store.setDial(95);
    store.tuneNow();
    const [first, second] = connection.tuneCalls;
    second.resolve(okTune(95));
    await flush();
    first.resolve(okTune(90));
    await flush();
    expect(store.getState().tunedFrequency).toBe(95);

    store.setDial(100);
    store.tuneNow();
    connection.tuneCalls[2].resolve(okTune(100));
    store.setDial(101);
    store.tuneNow();
    await flush();
    // The ack for 100 arrived after the request for 101 started: ignored.
    expect(store.getState().pendingTune?.frequency).toBe(101);
    expect(store.getState().tunedFrequency).toBe(95);
  });

  it('on INTERNAL drops the confirmed frequency and offers retune to the wanted one', async () => {
    await tunedIn();
    store.setDial(100);
    store.tuneNow();
    connection.lastTune().resolve(failTune(CommonErrorCode.Internal));
    await flush();
    const state = store.getState();
    expect(state.tunedFrequency).toBeNull();
    expect(state.wantedFrequency).toBe(100);
    expect(state.tuneError?.code).toBe(CommonErrorCode.Internal);
    expect(needsRetune(state)).toBe(true);
    expect(submitBlock(state)).toBe('notTuned');
    expect(connection.tuneCalls).toHaveLength(2);

    store.retune();
    expect(connection.lastTune().payload).toEqual({ frequency: 100 });
  });

  it('on a timeout behaves like INTERNAL', async () => {
    await tunedIn();
    store.setDial(100);
    store.tuneNow();
    connection.lastTune().reject(new Error('operation has timed out'));
    await flush();
    expect(store.getState().tunedFrequency).toBeNull();
    expect(store.getState().tuneError?.code).toBe(ClientErrorCode.Timeout);
    expect(needsRetune(store.getState())).toBe(true);
  });

  it('on other errors re-tunes to the last confirmed frequency', async () => {
    await tunedIn();
    store.setDial(100);
    store.tuneNow();
    connection.lastTune().resolve(failTune(RadioErrorCode.FrequencyOutOfRange));
    await flush();
    expect(connection.tuneCalls).toHaveLength(3);
    expect(connection.lastTune().payload).toEqual({ frequency: 97.3 });
    expect(store.getState().dial).toBe(97.3);
    expect(store.getState().wantedFrequency).toBe(97.3);
    // The server re-sends the on-air story of 97.3 before the ack.
    connection.emit(onAir());
    expect(store.getState().onAir).not.toBeNull();
  });

  it('clears the on-air story, listeners and queue as soon as a tune starts', async () => {
    await tunedIn();
    connection.emit(listeners(97.3, 2));
    connection.emit(onAir({ queueLength: 3 }));
    connection.emit(submitted());
    store.setDial(100);
    store.tuneNow();
    const state = store.getState();
    expect(state.onAir).toBeNull();
    expect(state.listeners).toBeNull();
    expect(state.queueLength).toBeNull();
    expect(state.recentSubmitted).toHaveLength(0);
  });
});

describe('broadcast:ended', () => {
  it('clears onAir only when the storyId matches', async () => {
    await tunedIn();
    connection.emit(onAir({ storyId: 'b' }));
    connection.emit(ended({ storyId: 'a', queueLength: 2 }));
    expect(store.getState().onAir?.storyId).toBe('b');
    expect(store.getState().queueLength).toBe(2);
    connection.emit(ended({ storyId: 'b', queueLength: 1 }));
    expect(store.getState().onAir).toBeNull();
  });
});

describe('reconnect', () => {
  it('clears the station on disconnect and re-tunes the wanted frequency on connect', async () => {
    await tunedIn();
    connection.emit(listeners(97.3, 2));
    connection.emit(onAir());
    connection.setConnected(false);
    let state = store.getState();
    expect(state.onAir).toBeNull();
    expect(state.listeners).toBeNull();
    expect(state.queueLength).toBeNull();
    expect(state.tunedFrequency).toBeNull();
    expect(state.wantedFrequency).toBe(97.3);
    expect(submitBlock(state)).toBe('disconnected');

    connection.setConnected(true);
    expect(connection.tuneCalls).toHaveLength(2);
    expect(connection.lastTune().payload).toEqual({ frequency: 97.3 });
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    state = store.getState();
    expect(state.tunedFrequency).toBe(97.3);
  });

  it('re-tunes the wanted frequency even after a failed tune', async () => {
    await tunedIn();
    store.setDial(100);
    store.tuneNow();
    connection.lastTune().resolve(failTune(CommonErrorCode.Internal));
    await flush();
    connection.setConnected(false);
    connection.setConnected(true);
    expect(connection.lastTune().payload).toEqual({ frequency: 100 });
  });

  it('ignores an ack for a request sent before the disconnect', async () => {
    connection.setConnected(true);
    store.tuneNow();
    const beforeDrop = connection.lastTune();
    connection.setConnected(false);
    connection.setConnected(true);
    beforeDrop.resolve(okTune(97.3));
    await flush();
    expect(store.getState().pendingTune?.seq).toBe(2);
    expect(store.getState().tunedFrequency).toBeNull();
  });

  it('defers a tune requested while offline until the next connect', () => {
    store.setDial(100);
    store.tuneNow();
    expect(connection.tuneCalls).toHaveLength(0);
    expect(store.getState().wantedFrequency).toBe(100);
    connection.setConnected(true);
    expect(connection.lastTune().payload).toEqual({ frequency: 100 });
  });
});

describe('story:snapshot', () => {
  const recent = [
    submittedPayload({ storyId: 'b', submittedAt: '2026-12-11T00:00:02.000Z' }),
    submittedPayload({ storyId: 'a', submittedAt: '2026-12-11T00:00:01.000Z' }),
  ];

  it('fills the station from the snapshot sent before the ack and keeps it after the ack', async () => {
    connection.setConnected(true);
    store.tuneNow();
    connection.emit(listeners(97.3, 2));
    connection.emit(snapshot({ queueLength: 2, recent }));
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    const state = store.getState();
    expect(state.tunedFrequency).toBe(97.3);
    expect(state.queueLength).toBe(2);
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['b', 'a']);
  });

  it('ignores the snapshot of the frequency we are tuning away from', async () => {
    await tunedIn();
    store.setDial(100);
    store.tuneNow();
    connection.emit(snapshot({ frequency: 97.3, queueLength: 4, recent }));
    expect(store.getState().queueLength).toBeNull();
    expect(store.getState().recentSubmitted).toHaveLength(0);
    connection.emit(snapshot({ frequency: 100, queueLength: 1, recent: [] }));
    expect(store.getState().queueLength).toBe(1);
  });

  it('keeps a story:submitted that overtook the snapshot', async () => {
    connection.setConnected(true);
    store.tuneNow();
    connection.emit(
      submitted({ storyId: 'c', submittedAt: '2026-12-11T00:00:03.000Z', queueLength: 3 }),
    );
    connection.emit(snapshot({ queueLength: 2, recent }));
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    expect(store.getState().recentSubmitted.map((s) => s.storyId)).toEqual(['c', 'b', 'a']);
  });

  it('refills recent submissions after a reconnect re-tune', async () => {
    await tunedIn();
    connection.emit(snapshot({ queueLength: 2, recent }));
    expect(store.getState().recentSubmitted).toHaveLength(2);

    connection.setConnected(false);
    expect(store.getState().recentSubmitted).toHaveLength(0);
    expect(store.getState().queueLength).toBeNull();

    connection.setConnected(true);
    expect(connection.tuneCalls).toHaveLength(2);
    connection.emit(snapshot({ queueLength: 1, recent: recent.slice(0, 1) }));
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    const state = store.getState();
    expect(state.tunedFrequency).toBe(97.3);
    expect(state.queueLength).toBe(1);
    expect(state.recentSubmitted.map((s) => s.storyId)).toEqual(['b']);
  });
});

describe('dial', () => {
  it('debounces tunes until the dial is still for 200ms', () => {
    vi.useFakeTimers();
    connection.setConnected(true);
    store.stepDial(1);
    vi.advanceTimersByTime(TUNE_DEBOUNCE_MS - 1);
    store.stepDial(1);
    vi.advanceTimersByTime(TUNE_DEBOUNCE_MS - 1);
    store.setDial(97.6);
    expect(connection.tuneCalls).toHaveLength(0);
    expect(store.getState().dial).toBe(97.6);
    vi.advanceTimersByTime(TUNE_DEBOUNCE_MS);
    expect(connection.tuneCalls).toHaveLength(1);
    expect(connection.lastTune().payload).toEqual({ frequency: 97.6 });
  });

  it('uses injected timers', () => {
    const scheduled: (() => void)[] = [];
    const custom = createStore({
      connection,
      createId: () => 'x',
      timers: {
        setTimeout: (callback) => scheduled.push(callback),
        clearTimeout: () => {},
      },
    });
    connection.setConnected(true);
    custom.setDial(99);
    expect(connection.tuneCalls).toHaveLength(0);
    scheduled.at(-1)!();
    expect(connection.tuneCalls.at(-1)?.payload).toEqual({ frequency: 99 });
    custom.dispose();
  });

  it('cancels a pending debounce on tuneNow', () => {
    vi.useFakeTimers();
    connection.setConnected(true);
    store.setDial(99);
    store.tuneNow();
    vi.advanceTimersByTime(TUNE_DEBOUNCE_MS * 2);
    expect(connection.tuneCalls).toHaveLength(1);
  });

  it('clamps the dial to the band in 0.1 steps', () => {
    store.setDial(FREQUENCY_MAX);
    store.stepDial(1);
    expect(store.getState().dial).toBe(FREQUENCY_MAX);
    store.setDial(97.3);
    store.stepDial(-3);
    expect(store.getState().dial).toBe(97);
  });
});

describe('submit', () => {
  it('omits a blank nickname and trims a non-blank one', async () => {
    await tunedIn();
    store.setDraft({ content: 'first', nickname: '   ' });
    store.submit();
    expect(connection.lastSubmit().payload).toEqual({ clientRequestId: 'id-1', content: 'first' });
    expect('nickname' in connection.lastSubmit().payload).toBe(false);
    connection.lastSubmit().resolve({ ok: true, data: submitResult() });
    await flush();

    store.setDraft({ content: 'second', nickname: '  kim ' });
    store.submit();
    expect(connection.lastSubmit().payload).toEqual({
      clientRequestId: 'id-2',
      content: 'second',
      nickname: 'kim',
    });
  });

  it('clears the draft and rotates the id after success', async () => {
    await tunedIn();
    store.setDraft({ content: 'hello', nickname: 'kim' });
    store.submit();
    expect(submitBlock(store.getState())).toBe('sending');
    connection.lastSubmit().resolve({ ok: true, data: submitResult({ queuePosition: 2 }) });
    await flush();
    const state = store.getState();
    expect(state.draft).toEqual({ content: '', nickname: '' });
    expect(state.clientRequestId).toBe('id-2');
    expect(state.submission).toEqual({
      status: 'done',
      result: submitResult({ queuePosition: 2 }),
    });
  });

  it('retries with the same clientRequestId after INTERNAL', async () => {
    await tunedIn();
    store.setDraft({ content: 'hello' });
    store.submit();
    connection.lastSubmit().resolve({
      ok: false,
      error: { code: CommonErrorCode.Internal, message: 'x' },
    });
    await flush();
    expect(canRetrySubmit(store.getState())).toBe(true);
    store.retrySubmit();
    expect(connection.submitCalls.map((c) => c.payload.clientRequestId)).toEqual(['id-1', 'id-1']);
  });

  it('on STORY_NOT_TUNED offers retune, then resends with the same clientRequestId', async () => {
    await tunedIn();
    store.setDraft({ content: 'hello' });
    store.submit();
    connection.lastSubmit().resolve({
      ok: false,
      error: { code: StoryErrorCode.NotTuned, message: 'x' },
    });
    await flush();
    let state = store.getState();
    expect(state.tunedFrequency).toBeNull();
    expect(state.wantedFrequency).toBe(97.3);
    expect(needsRetune(state)).toBe(true);
    expect(canRetrySubmit(state)).toBe(false);
    expect(submitBlock(state)).toBe('notTuned');

    store.retune();
    expect(connection.lastTune().payload).toEqual({ frequency: 97.3 });
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    state = store.getState();
    expect(needsRetune(state)).toBe(false);
    expect(canRetrySubmit(state)).toBe(true);

    store.retrySubmit();
    expect(connection.submitCalls.map((c) => c.payload.clientRequestId)).toEqual(['id-1', 'id-1']);
  });

  it('retries with the same clientRequestId after a timeout, also via submit()', async () => {
    await tunedIn();
    store.setDraft({ content: 'hello' });
    store.submit();
    connection.lastSubmit().reject(new Error('operation has timed out'));
    await flush();
    expect(store.getState().submission).toMatchObject({
      status: 'failed',
      retryable: true,
      error: { code: ClientErrorCode.Timeout },
    });
    store.submit();
    expect(connection.lastSubmit().payload.clientRequestId).toBe('id-1');
  });

  it('uses a new id when the draft changed after a failure', async () => {
    await tunedIn();
    store.setDraft({ content: 'hello' });
    store.submit();
    connection.lastSubmit().reject(new Error('timeout'));
    await flush();
    store.setDraft({ content: 'hello, edited' });
    store.submit();
    expect(connection.lastSubmit().payload.clientRequestId).toBe('id-2');
  });

  it('does not offer a retry for validation errors', async () => {
    await tunedIn();
    store.setDraft({ content: 'hello' });
    store.submit();
    connection.lastSubmit().resolve({
      ok: false,
      error: { code: 'STORY_CONTENT_EMPTY', message: 'x' },
    });
    await flush();
    expect(canRetrySubmit(store.getState())).toBe(false);
  });

  it('is blocked without a confirmed frequency, while tuning, offline or for bad input', async () => {
    connection.setConnected(true);
    store.setDraft({ content: 'hello' });
    expect(submitBlock(store.getState())).toBe('notTuned');
    store.tuneNow();
    expect(submitBlock(store.getState())).toBe('tuning');
    connection.lastTune().resolve(okTune(97.3));
    await flush();
    expect(submitBlock(store.getState())).toBeNull();

    store.setDraft({ content: '   ' });
    expect(submitBlock(store.getState())).toBe('empty');
    store.setDraft({ content: 'x'.repeat(501) });
    expect(submitBlock(store.getState())).toBe('contentTooLong');
    store.setDraft({ content: 'ok', nickname: 'n'.repeat(21) });
    expect(submitBlock(store.getState())).toBe('nicknameTooLong');
    store.submit();
    expect(connection.submitCalls).toHaveLength(0);

    store.setDraft({ nickname: '' });
    connection.setConnected(false);
    store.submit();
    expect(connection.submitCalls).toHaveLength(0);
  });
});

describe('event:anomaly', () => {
  it('accepts an anomaly sent before the tune ack', () => {
    connection.setConnected(true);
    store.tuneNow();
    connection.emit(anomaly({ anomalyId: 'a-1' }));
    expect(store.getState().anomaly?.anomalyId).toBe('a-1');
  });

  it('drops anomalies for other frequencies', async () => {
    await tunedIn();
    connection.emit(anomaly({ frequency: 104.4 }));
    expect(store.getState().anomaly).toBeNull();
    connection.emit(anomaly({ frequency: 97.30000000001 }));
    expect(store.getState().anomaly).not.toBeNull();
  });

  it('ignores a duplicate anomalyId and replaces it with a different one', async () => {
    await tunedIn();
    connection.emit(anomaly({ anomalyId: 'a-1' }));
    const notify = vi.fn();
    store.subscribe(notify);
    connection.emit(anomaly({ anomalyId: 'a-1', message: 'again' }));
    expect(notify).not.toHaveBeenCalled();
    connection.emit(anomaly({ anomalyId: 'a-2' }));
    expect(store.getState().anomaly?.anomalyId).toBe('a-2');
  });

  it('clears the anomaly when a tune starts but keeps the rumor', async () => {
    await tunedIn();
    connection.emit(anomaly());
    connection.emit(rumor());
    store.setDial(100);
    store.tuneNow();
    expect(store.getState().anomaly).toBeNull();
    expect(store.getState().rumor?.rumorId).toBe('rumor-1');
  });

  it('clears the anomaly and the rumor on disconnect', async () => {
    await tunedIn();
    connection.emit(anomaly());
    connection.emit(rumor());
    connection.setConnected(false);
    expect(store.getState().anomaly).toBeNull();
    expect(store.getState().rumor).toBeNull();
  });

  it('clears the anomaly when the confirmed frequency is lost (INTERNAL, timeout)', async () => {
    await tunedIn();
    store.tuneNow();
    connection.emit(anomaly({ anomalyId: 'a-1' }));
    connection.lastTune().resolve(failTune(CommonErrorCode.Internal));
    await flush();
    expect(store.getState().anomaly).toBeNull();

    store.retune();
    connection.emit(anomaly({ anomalyId: 'a-2' }));
    connection.lastTune().reject(new Error('timeout'));
    await flush();
    expect(store.getState().tunedFrequency).toBeNull();
    expect(store.getState().anomaly).toBeNull();
  });
});

describe('event:rumor', () => {
  it('accepts a rumor whatever the frequency, even before tuning', () => {
    connection.setConnected(true);
    connection.emit(rumor());
    expect(store.getState().rumor?.rumorId).toBe('rumor-1');
  });

  it('ignores a duplicate rumorId and keeps only the newest one', async () => {
    await tunedIn();
    connection.emit(rumor({ rumorId: 'r-1' }));
    const notify = vi.fn();
    store.subscribe(notify);
    connection.emit(rumor({ rumorId: 'r-1' }));
    expect(notify).not.toHaveBeenCalled();
    connection.emit(rumor({ rumorId: 'r-2', message: 'newer' }));
    expect(store.getState().rumor).toMatchObject({ rumorId: 'r-2', message: 'newer' });
  });
});

describe('subscribe', () => {
  it('notifies with the previous state and stops after unsubscribe', () => {
    const calls: [number, number][] = [];
    const unsubscribe = store.subscribe((state, previous) =>
      calls.push([state.dial, previous.dial]),
    );
    store.setDial(99);
    unsubscribe();
    store.setDial(100);
    expect(calls).toEqual([[99, 97.3]]);
  });
});
