import { CommonErrorCode, FREQUENCY_STEP, type StorySubmitPayload } from '@frequency/contracts';
import type { RadioConnection } from './connection';
import { reduce } from './reduce';
import { canRetrySubmit, submitBlock } from './selectors';
import { type Action, type ClientState, createInitialState, type Draft } from './state';

export const TUNE_DEBOUNCE_MS = 200;

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Resolved at call time so test fake timers installed later still apply.
const globalTimers: Timers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface StoreOptions {
  connection: RadioConnection;
  timers?: Timers;
  createId?: () => string;
  tuneDebounceMs?: number;
}

export type Listener = (state: ClientState, previous: ClientState) => void;

export interface Store {
  getState(): ClientState;
  // Returns an unsubscribe function.
  subscribe(listener: Listener): () => void;
  // Move the dial; tunes once the dial has been still for the debounce delay.
  setDial(value: number): void;
  // Move the dial by whole FREQUENCY_STEPs (negative = down).
  stepDial(steps: number): void;
  // Tune to the dial value immediately (e.g. on power on).
  tuneNow(): void;
  // Tune again to the last wanted frequency ("다시 맞추기").
  retune(): void;
  setDraft(draft: Partial<Draft>): void;
  submit(): void;
  // Resend the failed submission with the same clientRequestId.
  retrySubmit(): void;
  // Stop listening to the connection and cancel timers.
  dispose(): void;
}

export function createStore(options: StoreOptions): Store {
  const { connection } = options;
  const timers = options.timers ?? globalTimers;
  const createId = options.createId ?? (() => crypto.randomUUID());
  const debounceMs = options.tuneDebounceMs ?? TUNE_DEBOUNCE_MS;

  let state = createInitialState(createId());
  const listeners = new Set<Listener>();
  let debounceHandle: unknown = null;

  function dispatch(action: Action): void {
    const previous = state;
    state = reduce(state, action);
    if (state === previous) return;
    for (const listener of [...listeners]) listener(state, previous);
  }

  function cancelDebounce(): void {
    if (debounceHandle === null) return;
    timers.clearTimeout(debounceHandle);
    debounceHandle = null;
  }

  function startTune(frequency: number): void {
    cancelDebounce();
    if (!state.connected) {
      // Socket.IO would buffer the emit and send it on reconnect, racing the
      // reconnect re-tune; remember the target instead.
      dispatch({ type: 'tuneDeferred', frequency });
      return;
    }
    dispatch({ type: 'tuneStarted', frequency });
    const pending = state.pendingTune;
    if (!pending) return;
    const { seq } = pending;
    connection.tune({ frequency: pending.frequency }).then(
      (ack) => {
        const current = state.pendingTune?.seq === seq;
        dispatch({ type: 'tuneAcked', seq, ack });
        if (!current || ack.ok || ack.error.code === CommonErrorCode.Internal) return;
        // The server stayed on its previous frequency: tune there again so the
        // client resyncs (and receives that frequency's on-air story again).
        if (state.tunedFrequency !== null) startTune(state.tunedFrequency);
      },
      () => dispatch({ type: 'tuneTimedOut', seq }),
    );
  }

  function send(payload: StorySubmitPayload): void {
    dispatch({ type: 'submitStarted', payload });
    const { clientRequestId } = payload;
    connection.submit(payload).then(
      (ack) =>
        dispatch({ type: 'submitAcked', clientRequestId, ack, nextClientRequestId: createId() }),
      () => dispatch({ type: 'submitTimedOut', clientRequestId }),
    );
  }

  function setDial(value: number): void {
    dispatch({ type: 'dialSet', dial: value });
    cancelDebounce();
    debounceHandle = timers.setTimeout(() => {
      debounceHandle = null;
      startTune(state.dial);
    }, debounceMs);
  }

  const unsubscribeEvents = connection.onServerEvent((event) =>
    dispatch({ type: 'serverEvent', event }),
  );
  const unsubscribeStatus = connection.onStatus((connected) => {
    if (!connected) {
      dispatch({ type: 'disconnected' });
      return;
    }
    dispatch({ type: 'connected' });
    // A reconnect gets a new socket id, so the server no longer knows our
    // frequency. Only re-tune if the user has asked for one (not before power on).
    if (state.wantedFrequency !== null) startTune(state.wantedFrequency);
  });

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    setDial,

    stepDial(steps) {
      setDial(state.dial + steps * FREQUENCY_STEP);
    },

    tuneNow() {
      startTune(state.dial);
    },

    retune() {
      startTune(state.wantedFrequency ?? state.dial);
    },

    setDraft(draft) {
      dispatch({ type: 'draftChanged', draft });
    },

    submit() {
      if (submitBlock(state) !== null) return;
      const { submission, draft } = state;
      const nickname = draft.nickname.trim();
      // A failed attempt may have reached the server. Reusing its id for
      // different text would make the server return the old story, so a
      // changed draft gets a fresh id.
      if (
        submission.status === 'failed' &&
        (submission.payload.content !== draft.content ||
          (submission.payload.nickname ?? '') !== nickname)
      ) {
        dispatch({ type: 'clientRequestIdRotated', clientRequestId: createId() });
      }
      send({
        clientRequestId: state.clientRequestId,
        content: draft.content,
        // Omit the field instead of sending null or an empty string.
        ...(nickname === '' ? {} : { nickname }),
      });
    },

    retrySubmit() {
      if (!canRetrySubmit(state) || state.submission.status !== 'failed') return;
      send(state.submission.payload);
    },

    dispose() {
      cancelDebounce();
      unsubscribeEvents();
      unsubscribeStatus();
      listeners.clear();
    },
  };
}
