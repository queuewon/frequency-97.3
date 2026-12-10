import { describe, expect, it } from 'vitest';
import { createStore } from '../store';
import { FakeConnection } from '../store/testing/fake-connection';
import { onAir } from '../store/testing/fixtures';
import { connectAudio } from './audio-controller';
import type { VoicePlayer, VoiceStart } from './voice-player';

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
}

function setup() {
  const connection = new FakeConnection();
  const store = createStore({ connection, createId: () => 'id' });
  const player = new RecordingPlayer();
  const startedAt = Date.parse('2026-12-11T00:00:01.000Z');
  const audio = connectAudio(store, player, () => startedAt + 2_000);
  connection.setConnected(true);
  return { connection, store, player, audio };
}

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
    expect(player.calls.at(-2)).toBe('stop');
    expect(player.calls.at(-1)).toBe('static:true');
    audio.dispose();
  });
});
