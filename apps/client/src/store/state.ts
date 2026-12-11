import type {
  AnomalyPayload,
  BroadcastOnAirPayload,
  RadioTuneAck,
  RumorPayload,
  StorySubmitAck,
  StorySubmitPayload,
  StorySubmitResult,
  StorySubmittedPayload,
  WsError,
} from '@frequency/contracts';
import type { ServerEvent } from './connection';

export const DEFAULT_FREQUENCY = 97.3;

// Errors produced by the client itself (never sent by the server).
export const ClientErrorCode = {
  // No ack within the connection's timeout; the server-side result is unknown.
  Timeout: 'CLIENT_TIMEOUT',
} as const;
export type ClientErrorCode = (typeof ClientErrorCode)[keyof typeof ClientErrorCode];

export interface PendingTune {
  seq: number;
  frequency: number;
}

export interface Draft {
  content: string;
  nickname: string;
}

export type Submission =
  | { status: 'idle' }
  | { status: 'sending'; payload: StorySubmitPayload }
  // retryable: resending the same payload (same clientRequestId) may succeed.
  | { status: 'failed'; payload: StorySubmitPayload; error: WsError; retryable: boolean }
  | { status: 'done'; result: StorySubmitResult };

export interface ClientState {
  connected: boolean;
  // On-screen dial value; independent of what the server confirmed.
  dial: number;
  // Last frequency the user asked for. Survives disconnects and tune failures:
  // it is the target of the reconnect re-tune and of "다시 맞추기".
  // null until the first tune request (e.g. before the power button).
  wantedFrequency: number | null;
  // Frequency the server confirmed in the last accepted tune ack. null when the
  // server no longer knows this client's frequency (INTERNAL, timeout, disconnect).
  tunedFrequency: number | null;
  // The newest tune request still waiting for its ack.
  pendingTune: PendingTune | null;
  // Sequence number of the newest tune request; acks for older ones are ignored.
  tuneSeq: number;
  // Why the last tune left us without a frequency (shown with "다시 맞추기").
  tuneError: WsError | null;
  listeners: number | null;
  // null = unknown: only story:submitted / broadcast:onAir / broadcast:ended carry it.
  queueLength: number | null;
  onAir: BroadcastOnAirPayload | null;
  // Last anomaly the server sent for this frequency. Kept after it ends: whether
  // it is still running is computed from startedAt + durationMs and "now" by the
  // pure selectors in anomaly-time.ts (the store never holds "now").
  anomaly: AnomalyPayload | null;
  // Last global notice, whatever the frequency. Survives tuning; cleared on disconnect.
  rumor: RumorPayload | null;
  // Newest submittedAt first, unique by storyId, at most STORY_RECENT_LIMIT (contracts).
  // Content is not part of the event.
  recentSubmitted: readonly StorySubmittedPayload[];
  draft: Draft;
  // Id for the next submission; rotated only after a successful one so a retry is idempotent.
  clientRequestId: string;
  submission: Submission;
}

export type Action =
  | { type: 'connected' }
  | { type: 'disconnected' }
  | { type: 'dialSet'; dial: number }
  // A tune the user wants but that cannot be sent now (offline).
  | { type: 'tuneDeferred'; frequency: number }
  | { type: 'tuneStarted'; frequency: number }
  | { type: 'tuneAcked'; seq: number; ack: RadioTuneAck }
  | { type: 'tuneTimedOut'; seq: number }
  | { type: 'serverEvent'; event: ServerEvent }
  | { type: 'draftChanged'; draft: Partial<Draft> }
  | { type: 'clientRequestIdRotated'; clientRequestId: string }
  | { type: 'submitStarted'; payload: StorySubmitPayload }
  // nextClientRequestId is used when the ack is ok (generated outside the reducer).
  | {
      type: 'submitAcked';
      clientRequestId: string;
      ack: StorySubmitAck;
      nextClientRequestId: string;
    }
  | { type: 'submitTimedOut'; clientRequestId: string };

export function createInitialState(clientRequestId: string): ClientState {
  return {
    connected: false,
    dial: DEFAULT_FREQUENCY,
    wantedFrequency: null,
    tunedFrequency: null,
    pendingTune: null,
    tuneSeq: 0,
    tuneError: null,
    listeners: null,
    queueLength: null,
    onAir: null,
    anomaly: null,
    rumor: null,
    recentSubmitted: [],
    draft: { content: '', nickname: '' },
    clientRequestId,
    submission: { status: 'idle' },
  };
}
