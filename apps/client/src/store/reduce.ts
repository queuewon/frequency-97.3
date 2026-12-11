import {
  AnomalyEvent,
  BroadcastEvent,
  CommonErrorCode,
  FREQUENCY_MAX,
  FREQUENCY_MIN,
  formatFrequency,
  RadioEvent,
  StoryErrorCode,
  STORY_RECENT_LIMIT,
  StoryEvent,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import type { ServerEvent } from './connection';
import { type Action, ClientErrorCode, type ClientState } from './state';

// Snap to the 0.1 MHz grid and clamp to the band.
export function normalizeDial(value: number): number {
  const clamped = Math.min(FREQUENCY_MAX, Math.max(FREQUENCY_MIN, value));
  return Math.round(clamped * 10) / 10;
}

// The frequency whose server events we currently accept: the newest requested
// one while a tune is pending (the server sends radio:listeners and
// broadcast:onAir before the ack), otherwise the confirmed one.
export function acceptedFrequency(state: ClientState): number | null {
  return state.pendingTune?.frequency ?? state.tunedFrequency;
}

export function acceptsFrequency(state: ClientState, frequency: number): boolean {
  const accepted = acceptedFrequency(state);
  return (
    state.connected && accepted !== null && formatFrequency(accepted) === formatFrequency(frequency)
  );
}

// Merges two lists of submitted notices: one entry per storyId (the first one
// seen wins, so `primary` takes precedence), newest submittedAt first, at most
// STORY_RECENT_LIMIT. Ties keep their input order (primary before secondary).
export function mergeRecentSubmitted(
  primary: readonly StorySubmittedPayload[],
  secondary: readonly StorySubmittedPayload[],
): StorySubmittedPayload[] {
  const seen = new Set<string>();
  const unique: StorySubmittedPayload[] = [];
  for (const item of [...primary, ...secondary]) {
    if (seen.has(item.storyId)) continue;
    seen.add(item.storyId);
    unique.push(item);
  }
  const time = (item: StorySubmittedPayload) => Date.parse(item.submittedAt) || 0;
  return unique.sort((a, b) => time(b) - time(a)).slice(0, STORY_RECENT_LIMIT);
}

// Per-frequency data; cleared whenever the frequency changes or the link drops.
const CLEARED_STATION = {
  listeners: null,
  queueLength: null,
  onAir: null,
  anomaly: null,
  recentSubmitted: [],
} as const satisfies Partial<ClientState>;

export function reduce(state: ClientState, action: Action): ClientState {
  switch (action.type) {
    case 'connected':
      return { ...state, connected: true };

    case 'disconnected':
      // A new socket id means the server forgot our frequency; wantedFrequency
      // is kept so the next connect can tune back. In-flight acks are dropped.
      return {
        ...state,
        ...CLEARED_STATION,
        rumor: null,
        connected: false,
        tunedFrequency: null,
        pendingTune: null,
      };

    case 'dialSet':
      return { ...state, dial: normalizeDial(action.dial) };

    case 'tuneDeferred': {
      const frequency = normalizeDial(action.frequency);
      return { ...state, dial: frequency, wantedFrequency: frequency };
    }

    case 'tuneStarted': {
      // Switching frequency: the old frequency's broadcast:ended will never
      // arrive, so drop its on-air story and counters right away.
      const frequency = normalizeDial(action.frequency);
      const seq = state.tuneSeq + 1;
      return {
        ...state,
        ...CLEARED_STATION,
        dial: frequency,
        wantedFrequency: frequency,
        pendingTune: { seq, frequency },
        tuneSeq: seq,
        tuneError: null,
      };
    }

    case 'tuneAcked': {
      if (state.pendingTune?.seq !== action.seq) return state; // stale ack
      const { ack } = action;
      if (ack.ok) {
        return {
          ...state,
          pendingTune: null,
          tunedFrequency: ack.data.frequency,
          wantedFrequency: ack.data.frequency,
          tuneError: null,
        };
      }
      if (ack.error.code === CommonErrorCode.Internal) {
        // The server either left us untuned or kept the old frequency; we cannot
        // tell which, so assume nothing and let the user tune again.
        // No confirmed frequency: an anomaly we were shown no longer applies.
        return {
          ...state,
          pendingTune: null,
          tunedFrequency: null,
          anomaly: null,
          tuneError: ack.error,
        };
      }
      // Any other error: the server stayed on the previous frequency. The store
      // re-tunes there; until then point the dial and the target back at it.
      return {
        ...state,
        pendingTune: null,
        tuneError: ack.error,
        wantedFrequency: state.tunedFrequency,
        dial: state.tunedFrequency ?? state.dial,
      };
    }

    case 'tuneTimedOut':
      if (state.pendingTune?.seq !== action.seq) return state;
      // Unknown server state: same handling as INTERNAL.
      return {
        ...state,
        pendingTune: null,
        tunedFrequency: null,
        anomaly: null,
        tuneError: { code: ClientErrorCode.Timeout, message: 'Tune timed out' },
      };

    case 'serverEvent':
      return reduceServerEvent(state, action.event);

    case 'draftChanged':
      return { ...state, draft: { ...state.draft, ...action.draft } };

    case 'clientRequestIdRotated':
      return { ...state, clientRequestId: action.clientRequestId };

    case 'submitStarted':
      return { ...state, submission: { status: 'sending', payload: action.payload } };

    case 'submitAcked': {
      const { submission } = state;
      if (
        submission.status !== 'sending' ||
        submission.payload.clientRequestId !== action.clientRequestId
      ) {
        return state;
      }
      const { ack } = action;
      if (ack.ok) {
        return {
          ...state,
          draft: { content: '', nickname: '' },
          clientRequestId: action.nextClientRequestId,
          submission: { status: 'done', result: ack.data },
        };
      }
      const failed = {
        status: 'failed',
        payload: submission.payload,
        error: ack.error,
        retryable: ack.error.code === CommonErrorCode.Internal,
      } as const;
      if (ack.error.code === StoryErrorCode.NotTuned) {
        // The server lost this socket's frequency (e.g. its session expired).
        // Same as a tune INTERNAL: drop the confirmed frequency so "다시 맞추기"
        // shows, keep wantedFrequency as its target, and keep the submission
        // retryable so it can be resent with the same clientRequestId after retuning.
        return {
          ...state,
          ...CLEARED_STATION,
          tunedFrequency: null,
          submission: { ...failed, retryable: true },
        };
      }
      return { ...state, submission: failed };
    }

    case 'submitTimedOut': {
      const { submission } = state;
      if (
        submission.status !== 'sending' ||
        submission.payload.clientRequestId !== action.clientRequestId
      ) {
        return state;
      }
      return {
        ...state,
        submission: {
          status: 'failed',
          payload: submission.payload,
          error: { code: ClientErrorCode.Timeout, message: 'Submit timed out' },
          retryable: true,
        },
      };
    }
  }
}

function reduceServerEvent(state: ClientState, event: ServerEvent): ClientState {
  if (event.type === AnomalyEvent.Rumor) {
    // Global: accepted whatever the frequency. Only the newest one is kept.
    if (!state.connected || state.rumor?.rumorId === event.payload.rumorId) return state;
    return { ...state, rumor: event.payload };
  }
  if (!acceptsFrequency(state, event.payload.frequency)) return state;
  switch (event.type) {
    case AnomalyEvent.Anomaly:
      // A late tuner can receive the same anomaly twice (room broadcast + catch-up).
      if (state.anomaly?.anomalyId === event.payload.anomalyId) return state;
      return { ...state, anomaly: event.payload };
    case RadioEvent.Listeners:
      return { ...state, listeners: event.payload.count };
    case StoryEvent.Submitted:
      return {
        ...state,
        queueLength: event.payload.queueLength,
        recentSubmitted: mergeRecentSubmitted([event.payload], state.recentSubmitted),
      };
    case StoryEvent.Snapshot:
      // Arrives before the tune ack (accepted through pendingTune, like listeners
      // and onAir); tuneAcked leaves recentSubmitted alone. Merged, not replaced:
      // a story:submitted may overtake the snapshot the server read earlier.
      // queueLength takes the snapshot value; the next event corrects it.
      return {
        ...state,
        queueLength: event.payload.queueLength,
        recentSubmitted: mergeRecentSubmitted(state.recentSubmitted, event.payload.recent),
      };
    case BroadcastEvent.OnAir:
      return { ...state, onAir: event.payload, queueLength: event.payload.queueLength };
    case BroadcastEvent.Ended:
      return {
        ...state,
        queueLength: event.payload.queueLength,
        // Only end the story we are showing; a late ended for another story is ignored.
        onAir: state.onAir?.storyId === event.payload.storyId ? null : state.onAir,
      };
  }
}
