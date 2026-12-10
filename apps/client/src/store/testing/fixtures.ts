import {
  type BroadcastEndedPayload,
  BroadcastEvent,
  type BroadcastOnAirPayload,
  RadioEvent,
  StoryEvent,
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

export function submitted(overrides: Partial<StorySubmittedPayload> = {}): ServerEvent {
  return {
    type: StoryEvent.Submitted,
    payload: {
      storyId: 'story-1',
      frequency: 97.3,
      nickname: null,
      queueLength: 1,
      submittedAt: '2026-12-11T00:00:00.000Z',
      ...overrides,
    },
  };
}
