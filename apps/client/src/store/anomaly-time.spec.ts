import { AnomalyKind } from '@frequency/contracts';
import { describe, expect, it } from 'vitest';
import {
  activeAnomaly,
  anomalyProgress,
  displayedListenerCount,
  reversedOnAir,
  rumorVisible,
} from './anomaly-time';
import { type ClientState, createInitialState } from './state';
import { anomalyPayload, onAirPayload, rumorPayload } from './testing/fixtures';

const start = Date.parse('2026-12-11T00:00:01.000Z');

function stateWith(overrides: Partial<ClientState>): ClientState {
  return { ...createInitialState('id'), connected: true, tunedFrequency: 97.3, ...overrides };
}

describe('anomalyProgress', () => {
  const anomaly = anomalyPayload({ durationMs: 10_000, message: '0123456789' });

  it('reports elapsed, remaining, ratio and typed length', () => {
    expect(anomalyProgress(anomaly, start + 2_500)).toEqual({
      active: true,
      elapsedMs: 2_500,
      remainingMs: 7_500,
      ratio: 0.25,
      typedLength: 2,
    });
  });

  it('is active until just before the end and not at the end', () => {
    expect(anomalyProgress(anomaly, start + 9_999).active).toBe(true);
    expect(anomalyProgress(anomaly, start + 10_000)).toMatchObject({
      active: false,
      remainingMs: 0,
      ratio: 1,
      typedLength: 10,
    });
  });

  it('clamps a start in the future (clock skew) to zero and stays active', () => {
    expect(anomalyProgress(anomaly, start - 1_000)).toMatchObject({
      active: true,
      elapsedMs: 0,
      ratio: 0,
    });
  });

  it('types nothing without a message', () => {
    const silence = anomalyPayload({ kind: AnomalyKind.Silence, message: null });
    expect(anomalyProgress(silence, start + 5_000).typedLength).toBe(0);
  });
});

describe('activeAnomaly', () => {
  it('returns the anomaly only while it runs', () => {
    const state = stateWith({ anomaly: anomalyPayload({ durationMs: 9_000 }) });
    expect(activeAnomaly(state, start + 1_000)).toBe(state.anomaly);
    expect(activeAnomaly(state, start + 9_000)).toBeNull();
    expect(activeAnomaly(stateWith({}), start)).toBeNull();
  });
});

describe('rumorVisible', () => {
  it('is visible until startedAt + durationMs', () => {
    const rumor = rumorPayload({ durationMs: 5_000 });
    expect(rumorVisible(rumor, start)).toBe(true);
    expect(rumorVisible(rumor, start + 4_999)).toBe(true);
    expect(rumorVisible(rumor, start + 5_000)).toBe(false);
    expect(rumorVisible(null, start)).toBe(false);
  });
});

describe('displayedListenerCount', () => {
  const ghost = anomalyPayload({ kind: AnomalyKind.GhostListener, durationMs: 15_000 });

  it('adds one listener only while a GHOST_LISTENER anomaly runs', () => {
    const state = stateWith({ listeners: 1, anomaly: ghost });
    expect(displayedListenerCount(state, start + 1_000)).toBe(2);
    expect(displayedListenerCount(state, start + 15_000)).toBe(1);
    expect(state.listeners).toBe(1);
  });

  it('does not add one for other kinds or an unknown count', () => {
    expect(
      displayedListenerCount(stateWith({ listeners: 3, anomaly: anomalyPayload() }), start),
    ).toBe(3);
    expect(
      displayedListenerCount(stateWith({ listeners: null, anomaly: ghost }), start),
    ).toBeNull();
  });
});

describe('reversedOnAir', () => {
  const onAir = onAirPayload({ storyId: 'story-1', content: 'abcd' });
  const reversed = anomalyPayload({
    kind: AnomalyKind.Reversed,
    storyId: 'story-1',
    message: 'X',
    durationMs: 10_000,
  });

  it('reverses the on-air content and mixes the line into the middle', () => {
    const state = stateWith({ onAir, anomaly: reversed });
    expect(reversedOnAir(state, start + 1_000)).toBe('dc …X… ba');
  });

  it('does nothing when the storyId does not match the story on air', () => {
    const state = stateWith({ onAir, anomaly: { ...reversed, storyId: 'story-2' } });
    expect(reversedOnAir(state, start + 1_000)).toBeNull();
    expect(reversedOnAir(stateWith({ anomaly: reversed }), start + 1_000)).toBeNull();
  });

  it('does nothing after the anomaly ends or for other kinds', () => {
    expect(reversedOnAir(stateWith({ onAir, anomaly: reversed }), start + 10_000)).toBeNull();
    expect(
      reversedOnAir(
        stateWith({ onAir, anomaly: { ...reversed, kind: AnomalyKind.Static } }),
        start,
      ),
    ).toBeNull();
  });
});
