import { type AdminSnapshot, type AnomalyKind, formatFrequency } from '@frequency/contracts';
import { ANOMALY_NAME, formatRemaining } from '../ui/messages';
import type { SnapshotResult } from './api';

// Pure view model for the admin screen: (snapshot, receivedAt, now) → display strings.
// No DOM. It only formats what the server sent; it never invents values the server did not give.
//
// Countdowns: every remainingMs in the snapshot was computed on the server clock at
// generatedAt. The page counts down from receivedAt (client clock, when the response arrived):
// remaining = receivedAt + remainingMs - now. Both receivedAt and now come from the browser
// clock, so browser/server clock skew cancels out; the only error is the network latency
// between the server building the snapshot and the browser receiving it.

// Number of failed polls in a row after which the shown data is marked stale.
export const STALE_AFTER_FAILURES = 2;
// Characters of the on-air story shown in the frequency table.
export const ON_AIR_EXCERPT_LENGTH = 30;

const TIME_ZONE = 'Asia/Seoul';
const EMPTY = '—';
export const READY_TEXT = '준비됨';
export const CAN_FIRE_TEXT = '다음 판정에서 발화 가능';

export interface FrequencyRow {
  key: string;
  frequency: string;
  listeners: string;
  queueLength: string;
  onAir: string;
  onAirRemaining: string;
  anomaly: string;
}

export interface ActiveAnomalyRow {
  key: string;
  frequency: string;
  kind: string;
  message: string;
  remaining: string;
  // true once the countdown reached 0 (the server drops it on a later snapshot).
  ended: boolean;
}

export interface CooldownRow {
  key: string;
  frequency: string;
  ruleId: string;
  remaining: string;
  ready: boolean;
}

export interface AloneRow {
  key: string;
  frequency: string;
  aloneFor: string;
  // aloneFor reached ghostAloneThresholdMs: the ghost-listener rule may fire on the next tick.
  canFire: boolean;
  note: string;
}

export interface HistoryRow {
  key: string;
  time: string;
  frequency: string;
  kind: string;
  ruleId: string;
  listenerCount: string;
  rumorSent: string;
  message: string;
}

export type HistoryView = { ok: true; rows: HistoryRow[] } | { ok: false; text: string };

export interface AdminView {
  generatedAt: string;
  summary: { listeners: string; activeFrequencies: string; queued: string; onAir: string };
  freshness: { text: string; stale: boolean };
  frequencies: FrequencyRow[];
  active: ActiveAnomalyRow[];
  cooldowns: CooldownRow[];
  rumorCooldown: { text: string; ready: boolean };
  alone: AloneRow[];
  ghostAloneThreshold: string;
  tick: string;
  timeScale: string;
  history: HistoryView;
}

// Time left at `now` for a server-side remainingMs received at `receivedAt`, never below 0.
export function remainingAt(remainingMs: number, receivedAt: number, now: number): number {
  return Math.max(0, receivedAt + remainingMs - now);
}

// Elapsed-time format (floors, unlike formatRemaining which rounds up for countdowns).
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

const kstFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

// "MM-DD HH:mm:ss" in KST, fixed so the page (and the tests) do not depend on the machine time zone.
export function formatKst(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of kstFormat.formatToParts(date)) parts[part.type] = part.value;
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

export function kindName(kind: AnomalyKind): string {
  // The server may know kinds this build does not; show the raw value then.
  return (ANOMALY_NAME as Partial<Record<string, string>>)[kind] ?? kind;
}

export function excerpt(content: string, length: number = ON_AIR_EXCERPT_LENGTH): string {
  const chars = Array.from(content);
  return chars.length > length ? `${chars.slice(0, length).join('')}…` : content;
}

export function freshness(
  receivedAt: number,
  now: number,
  consecutiveFailures: number,
): { text: string; stale: boolean } {
  const seconds = Math.floor(Math.max(0, now - receivedAt) / 1000);
  const stale = consecutiveFailures >= STALE_AFTER_FAILURES;
  return {
    text: `마지막 갱신 ${seconds}초 전${stale ? ` (연속 실패 ${consecutiveFailures}회)` : ''}`,
    stale,
  };
}

export function buildAdminView(
  snapshot: AdminSnapshot,
  receivedAt: number,
  now: number,
  consecutiveFailures = 0,
): AdminView {
  const left = (ms: number) => remainingAt(ms, receivedAt, now);
  const sinceReceived = Math.max(0, now - receivedAt);
  const { events } = snapshot;

  const frequencies = snapshot.frequencies.map((item): FrequencyRow => {
    const frequency = formatFrequency(item.frequency);
    return {
      key: frequency,
      frequency,
      listeners: String(item.listeners),
      queueLength: String(item.queueLength),
      onAir: item.onAir ? excerpt(item.onAir.content) : EMPTY,
      onAirRemaining: item.onAir ? formatRemaining(left(item.onAir.remainingMs)) : EMPTY,
      anomaly: item.anomaly
        ? `${kindName(item.anomaly.kind)} ${formatRemaining(left(item.anomaly.remainingMs))}`
        : EMPTY,
    };
  });

  const active = events.active.map((item): ActiveAnomalyRow => {
    const remaining = left(item.remainingMs);
    return {
      key: item.anomalyId,
      frequency: formatFrequency(item.frequency),
      kind: kindName(item.kind),
      message: item.message ?? EMPTY,
      remaining: formatRemaining(remaining),
      ended: remaining === 0,
    };
  });

  const cooldowns = events.cooldowns.map((item): CooldownRow => {
    const remaining = left(item.remainingMs);
    const frequency = formatFrequency(item.frequency);
    return {
      key: `${frequency}|${item.ruleId}`,
      frequency,
      ruleId: item.ruleId,
      remaining: remaining === 0 ? READY_TEXT : formatRemaining(remaining),
      ready: remaining === 0,
    };
  });

  let rumorCooldown: { text: string; ready: boolean };
  if (events.rumorCooldownMs === null) {
    rumorCooldown = { text: READY_TEXT, ready: true };
  } else {
    const remaining = left(events.rumorCooldownMs);
    rumorCooldown =
      remaining === 0
        ? { text: READY_TEXT, ready: true }
        : { text: formatRemaining(remaining), ready: false };
  }

  const alone = events.alone.map((item): AloneRow => {
    // The server counted up to generatedAt; keep counting from receivedAt. If the listener left
    // in the meantime, the next snapshot drops the row.
    const aloneFor = item.aloneForMs + sinceReceived;
    const canFire = aloneFor >= events.ghostAloneThresholdMs;
    const frequency = formatFrequency(item.frequency);
    return {
      key: frequency,
      frequency,
      aloneFor: formatElapsed(aloneFor),
      canFire,
      note: canFire ? CAN_FIRE_TEXT : EMPTY,
    };
  });

  const history: HistoryView = snapshot.history.ok
    ? {
        ok: true,
        rows: snapshot.history.items.map((item): HistoryRow => ({
          key: item.anomalyId,
          time: formatKst(item.startedAt),
          frequency: formatFrequency(item.frequency),
          kind: kindName(item.kind),
          ruleId: item.ruleId,
          listenerCount: String(item.listenerCount),
          rumorSent: item.rumorSent ? '예' : '아니오',
          message: item.message ?? EMPTY,
        })),
      }
    : { ok: false, text: `이력을 불러오지 못함(${snapshot.history.error})` };

  return {
    generatedAt: formatKst(snapshot.generatedAt),
    summary: {
      listeners: String(snapshot.totals.listeners),
      activeFrequencies: String(snapshot.totals.activeFrequencies),
      queued: String(snapshot.totals.queued),
      onAir: String(snapshot.totals.onAir),
    },
    freshness: freshness(receivedAt, now, consecutiveFailures),
    frequencies,
    active,
    cooldowns,
    rumorCooldown,
    alone,
    ghostAloneThreshold: formatElapsed(events.ghostAloneThresholdMs),
    tick: `${events.tickMs}ms`,
    timeScale: `×${events.timeScale}`,
    history,
  };
}

export const DISABLED_TEXT =
  '서버에 ADMIN_TOKEN이 없음: ADMIN_TOKEN=dev-admin pnpm dev 로 서버를 띄우세요';
export const UNAUTHORIZED_TEXT = '토큰이 틀림';

// Warning shown above the (kept) last data when a poll fails but polling continues.
// null for results that do not produce a warning banner.
export function failureBanner(result: SnapshotResult): string | null {
  switch (result.kind) {
    case 'unavailable':
      return '서버가 스냅샷을 만들지 못함(503: Redis 사용 불가). 마지막 데이터를 표시합니다';
    case 'network':
      return `서버에 연결하지 못함(${result.reason}). 마지막 데이터를 표시합니다`;
    default:
      return null;
  }
}
