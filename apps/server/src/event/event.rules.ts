import { AnomalyKind } from '@frequency/contracts';

// Server-only rule table: condition -> anomaly. Never sent to clients; only
// the resulting AnomalyPayload is. Table order is priority: the service tries
// matching rules in this order and fires the first one whose cooldown is free.
// All *Ms values are base values; durationMs, cooldownMs and aloneForMs are
// multiplied by EVENT_TIME_SCALE (see parseTimeScale in event.domain.ts).
export interface AnomalyRule {
  // Stable id, used in cooldown keys and stored as ruleId in the history.
  readonly id: string;
  readonly kind: AnomalyKind;
  // How long the anomaly lasts (becomes AnomalyPayload.durationMs after scaling).
  readonly durationMs: number;
  // Per-frequency cooldown of this rule after it fires.
  readonly cooldownMs: number;
  // Condition: only this frequency (MHz, one decimal). Omitted = any frequency.
  readonly frequency?: number;
  // Condition: at least this many listeners on the frequency.
  readonly minListeners: number;
  // Condition: exactly one listener, continuously for at least this long.
  readonly aloneForMs?: number;
  // Condition: a story is on air and its storyId is a reversal target
  // (isReversalTarget). The payload's storyId is that story's id.
  readonly requiresReversalTarget?: boolean;
  // Condition: KST hour in [from, toExclusive).
  readonly kstHours?: readonly [from: number, toExclusive: number];
  // Lines the payload's message is picked from (pickLine by anomalyId).
  // null = the kind carries no message (message is null).
  readonly lines: readonly string[] | null;
}

export const WHISPER_LINES: readonly string[] = [
  '…거기 누구 있어요?',
  '이 주파수는 1987년에 폐국됐습니다.',
  '지금 듣고 있는 사람이 한 명 더 있어요. 당신 뒤에.',
  '보낸 적 없는 사연에 제 이름이 나왔어요.',
  '여긴 계속 3시 33분이에요.',
];

// Lines mixed into the reversed on-air story.
export const REVERSED_LINES: readonly string[] = [
  '이 사연을 보낸 사람은 아직 돌아오지 않았습니다.',
  '읽지 마세요. 읽지 마세요.',
  '끝까지 들으면 당신 차례입니다.',
];

// Text of the fake "story submitted" notice.
export const GHOST_LISTENER_LINES: readonly string[] = [
  '익명의 사연이 접수되었습니다. 보낸 곳: 이 방.',
  '사연이 접수되었습니다. 발신 시각 03:33.',
  '주소 없는 사연이 대기열에 들어왔습니다.',
];

// Global rumor lines. The client shows them after frequencyHint,
// e.g. "…9▒.3 에서 무언가 수신되었습니다".
export const RUMOR_LINES: readonly string[] = [
  '…무언가 수신되었습니다.',
  '…응답하지 않는 신호가 있습니다.',
  '…누군가 그 주파수를 듣고 있습니다.',
];

// How long the client shows a rumor (scaled).
export const RUMOR_DURATION_MS = 5_000;
// Global rumor cooldown across all frequencies (scaled).
export const RUMOR_COOLDOWN_MS = 60_000;

export const ANOMALY_RULES: readonly AnomalyRule[] = [
  {
    id: 'witching-hour',
    kind: AnomalyKind.Silence,
    durationMs: 12_000,
    cooldownMs: 3_600_000,
    minListeners: 1,
    kstHours: [3, 4],
    lines: null,
  },
  {
    id: 'reversed-broadcast',
    kind: AnomalyKind.Reversed,
    durationMs: 10_000,
    cooldownMs: 300_000,
    minListeners: 1,
    requiresReversalTarget: true,
    lines: REVERSED_LINES,
  },
  {
    id: 'ghost-listener',
    kind: AnomalyKind.GhostListener,
    durationMs: 15_000,
    cooldownMs: 600_000,
    minListeners: 1,
    aloneForMs: 60_000,
    lines: GHOST_LISTENER_LINES,
  },
  {
    id: 'cursed-104.4',
    kind: AnomalyKind.Whisper,
    durationMs: 9_000,
    cooldownMs: 90_000,
    frequency: 104.4,
    minListeners: 1,
    lines: WHISPER_LINES,
  },
  {
    id: 'crowd',
    kind: AnomalyKind.Static,
    durationMs: 6_000,
    cooldownMs: 180_000,
    minListeners: 3,
    lines: null,
  },
];
