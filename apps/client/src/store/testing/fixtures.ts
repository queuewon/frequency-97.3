import {
  AnomalyEvent,
  AnomalyKind,
  type AnomalyPayload,
  type BroadcastEndedPayload,
  BroadcastEvent,
  type BroadcastOnAirPayload,
  RadioEvent,
  type RumorPayload,
  StoryEvent,
  type StorySnapshotPayload,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import type { ServerEvent } from '../connection';

export function onAirPayload(
  overrides: Partial<BroadcastOnAirPayload> = {},
): BroadcastOnAirPayload {
  return {
    storyId: 'story-1',
    frequency: 97.3,
    nickname: null,
    content: 'hello',
    submittedAt: '2026-12-11T00:00:00.000Z',
    startedAt: '2026-12-11T00:00:01.000Z',
    durationMs: 8000,
    voiceId: 0,
    queueLength: 0,
    ...overrides,
  };
}

export function onAir(overrides: Partial<BroadcastOnAirPayload> = {}): ServerEvent {
  return { type: BroadcastEvent.OnAir, payload: onAirPayload(overrides) };
}

export function ended(overrides: Partial<BroadcastEndedPayload> = {}): ServerEvent {
  return {
    type: BroadcastEvent.Ended,
    payload: { storyId: 'story-1', frequency: 97.3, queueLength: 0, ...overrides },
  };
}

export function listeners(frequency: number, count: number): ServerEvent {
  return { type: RadioEvent.Listeners, payload: { frequency, count } };
}

export function submittedPayload(
  overrides: Partial<StorySubmittedPayload> = {},
): StorySubmittedPayload {
  return {
    storyId: 'story-1',
    frequency: 97.3,
    nickname: null,
    queueLength: 1,
    submittedAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

export function submitted(overrides: Partial<StorySubmittedPayload> = {}): ServerEvent {
  return { type: StoryEvent.Submitted, payload: submittedPayload(overrides) };
}

export function snapshot(overrides: Partial<StorySnapshotPayload> = {}): ServerEvent {
  return {
    type: StoryEvent.Snapshot,
    payload: { frequency: 97.3, queueLength: 0, recent: [], ...overrides },
  };
}

export function anomalyPayload(overrides: Partial<AnomalyPayload> = {}): AnomalyPayload {
  return {
    anomalyId: 'anomaly-1',
    frequency: 97.3,
    kind: AnomalyKind.Whisper,
    message: '거기 누구 있나요',
    storyId: null,
    startedAt: '2026-12-11T00:00:01.000Z',
    durationMs: 9000,
    ...overrides,
  };
}

export function anomaly(overrides: Partial<AnomalyPayload> = {}): ServerEvent {
  return { type: AnomalyEvent.Anomaly, payload: anomalyPayload(overrides) };
}

export function rumorPayload(overrides: Partial<RumorPayload> = {}): RumorPayload {
  return {
    rumorId: 'rumor-1',
    frequencyHint: '10▒.4',
    message: '…무언가 수신되었습니다',
    startedAt: '2026-12-11T00:00:01.000Z',
    durationMs: 5000,
    ...overrides,
  };
}

export function rumor(overrides: Partial<RumorPayload> = {}): ServerEvent {
  return { type: AnomalyEvent.Rumor, payload: rumorPayload(overrides) };
}
