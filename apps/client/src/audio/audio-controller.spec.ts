import { AnomalyKind } from '@frequency/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ClientState, createInitialState, createStore } from '../store';
import { FakeConnection } from '../store/testing/fake-connection';
import { anomaly, anomalyPayload, onAir, onAirPayload, rumor } from '../store/testing/fixtures';
import { anomalySound, connectAudio } from './audio-controller';
import type { AnomalySound, VoicePlayer, VoiceStart } from './voice-player';

class RecordingPlayer implements VoicePlayer {
  readonly calls: string[] = [];
  powerOn(): Promise<void> {
    this.calls.push('powerOn');
    return Promise.resolve();
  }
  start(voice: VoiceStart): void {
    this.calls.push(`start:${voice.voiceId}:${voice.offsetMs}:${voice.remainingMs}`);
  }
  stop(): void {
    this.calls.push('stop');
  }
  setStatic(on: boolean): void {
    this.calls.push(`static:${on}`);
  }
  setAnomaly(sound: AnomalySound | null): void {
    this.calls.push(`anomaly:${sound}`);
  }
  playRumorBurst(): void {
    this.calls.push('rumor');
  }
  last(prefix: string): string | undefined {
    return this.calls.filter((call) => call.startsWith(prefix)).at(-1);
  }
}

const start = Date.parse('2026-12-11T00:00:01.000Z');

// The clock follows vitest fake time so the end timer and now() agree.
function setup() {
  vi.useFakeTimers({ now: start + 2_000 });
  const connection = new FakeConnection();
  const store = createStore({ connection, createId: () => 'id' });
  const player = new RecordingPlayer();
  const audio = connectAudio(store, player, () => Date.now());
  connection.setConnected(true);
  return { connection, store, player, audio };
}

afterEach(() => {
  vi.useRealTimers();
});

function stateWith(overrides: Partial<ClientState>): ClientState {
  return { ...createInitialState('id'), connected: true, tunedFrequency: 97.3, ...overrides };
}

describe('anomalySound', () => {
  it.each([
    [AnomalyKind.Static, 'static'],
    [AnomalyKind.Silence, 'silence'],
    [AnomalyKind.Whisper, 'whisper'],
    [AnomalyKind.GhostListener, 'ghost'],
  ] as const)('maps %s to %s while it runs', (kind, sound) => {
    const state = stateWith({ anomaly: anomalyPayload({ kind, durationMs: 6_000 }) });
    expect(anomalySound(state, start + 1_000)).toBe(sound);
    expect(anomalySound(state, start + 6_000)).toBeNull();
  });

  it('wobbles only when REVERSED targets the story on air', () => {
    const reversed = anomalyPayload({ kind: AnomalyKind.Reversed, storyId: 'story-1' });
    expect(
      anomalySound(stateWith({ anomaly: reversed, onAir: onAirPayload() }), start + 1_000),
    ).toBe('reversed');
    expect(
      anomalySound(
        stateWith({ anomaly: reversed, onAir: onAirPayload({ storyId: 'story-2' }) }),
        start + 1_000,
      ),
    ).toBeNull();
  });

  it('is null without an anomaly', () => {
    expect(anomalySound(stateWith({}), start)).toBeNull();
  });
});

describe('connectAudio', () => {
  it('makes no sound before power on', () => {
    const { connection, store, player } = setup();
    store.tuneNow();
    connection.emit(onAir({ voiceId: 2 }));
    expect(player.calls).toEqual([]);
  });

  it('starts the on-air voice at its elapsed offset and stops when it clears', async () => {
    const { connection, store, player, audio } = setup();
    await audio.powerOn();
    store.tuneNow();
    connection.emit(onAir({ voiceId: 2, durationMs: 8_000 }));
    expect(player.calls).toContain('start:2:2000:6000');
    store.setDial(100);
    store.tuneNow();
    expect(player.calls.slice(-3)).toEqual(['stop', 'static:true', 'anomaly:null']);
    audio.dispose();
  });

  it('makes no anomaly sound or rumor burst before power on', () => {
    const { connection, store, player } = setup();
    store.tuneNow();
    connection.emit(anomaly({ kind: AnomalyKind.Static }));
    connection.emit(rumor());
    expect(player.calls).toEqual([]);
  });

  it('applies the anomaly and restores the normal sound when it ends', async () => {
    const { connection, store, player, audio } = setup();
    await audio.powerOn();
    store.tuneNow();
    connection.emit(onAir({ durationMs: 60_000 }));
    // Started at `start`, 2s elapsed: 4s left.
    connection.emit(anomaly({ kind: AnomalyKind.Silence, durationMs: 6_000 }));
    expect(player.last('anomaly:')).toBe('anomaly:silence');
    vi.advanceTimersByTime(3_999);
    expect(player.last('anomaly:')).toBe('anomaly:silence');
    vi.advanceTimersByTime(1);
    expect(player.last('anomaly:')).toBe('anomaly:null');
    // The on-air voice was never stopped, so it is heard again as is.
    expect(player.calls.filter((call) => call === 'stop')).toEqual([]);
    audio.dispose();
  });

  it('clears the anomaly sound when tuning away', async () => {
    const { connection, store, player, audio } = setup();
    await audio.powerOn();
    store.tuneNow();
    connection.emit(anomaly({ kind: AnomalyKind.Static }));
    expect(player.last('anomaly:')).toBe('anomaly:static');
    store.setDial(100);
    store.tuneNow();
    expect(player.last('anomaly:')).toBe('anomaly:null');
    audio.dispose();
  });

  it('plays the rumor burst once per rumorId, only while it is visible', async () => {
    const { connection, player, audio } = setup();
    await audio.powerOn();
    connection.emit(rumor({ rumorId: 'r-1' }));
    connection.emit(rumor({ rumorId: 'r-1' }));
    expect(player.calls.filter((call) => call === 'rumor')).toHaveLength(1);
    connection.emit(rumor({ rumorId: 'r-2', durationMs: 1_000 })); // already over
    expect(player.calls.filter((call) => call === 'rumor')).toHaveLength(1);
    connection.emit(rumor({ rumorId: 'r-3' }));
    expect(player.calls.filter((call) => call === 'rumor')).toHaveLength(2);
    audio.dispose();
  });
});
