import { STORY_CONTENT_MAX_LENGTH, STORY_NICKNAME_MAX_LENGTH } from '@frequency/contracts';
import type { ClientState } from './state';

// Why the submit button is disabled; null when submitting is allowed.
export type SubmitBlock =
  | 'disconnected'
  | 'notTuned'
  | 'tuning'
  | 'sending'
  | 'empty'
  | 'contentTooLong'
  | 'nicknameTooLong';

export function submitBlock(state: ClientState): SubmitBlock | null {
  if (!state.connected) return 'disconnected';
  // The server takes the frequency from its session; while a tune is pending
  // it may differ from what the screen shows as confirmed.
  if (state.pendingTune) return 'tuning';
  if (state.tunedFrequency === null) return 'notTuned';
  if (state.submission.status === 'sending') return 'sending';
  if (state.draft.content.trim() === '') return 'empty';
  if (state.draft.content.length > STORY_CONTENT_MAX_LENGTH) return 'contentTooLong';
  if (state.draft.nickname.trim().length > STORY_NICKNAME_MAX_LENGTH) return 'nicknameTooLong';
  return null;
}

// Connected, not tuning, but without a confirmed frequency after a tune attempt.
export function needsRetune(state: ClientState): boolean {
  return (
    state.connected &&
    state.pendingTune === null &&
    state.tunedFrequency === null &&
    state.wantedFrequency !== null
  );
}

export function canRetrySubmit(state: ClientState): boolean {
  return (
    state.connected &&
    state.pendingTune === null &&
    state.tunedFrequency !== null &&
    state.submission.status === 'failed' &&
    state.submission.retryable
  );
}
