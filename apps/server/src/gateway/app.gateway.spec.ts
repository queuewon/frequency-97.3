import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AnomalyEvent,
  AnomalyKind,
  type AnomalyPayload,
  BroadcastEvent,
  type BroadcastOnAirPayload,
  CommonErrorCode,
  RadioErrorCode,
  RadioEvent,
  type RumorPayload,
  StoryErrorCode,
  StoryEvent,
  type StorySnapshotPayload,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import type { Socket } from 'socket.io';
import { type BroadcastListener, BroadcastService } from '../broadcast';
import { type AnomalyListener, EventService } from '../event';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import { AppGateway } from './app.gateway';

// room '*' = this.server.emit (every connected socket).
type Emitted = { room: string; event: string; payload: unknown };

function createFakeServer() {
  const emitted: Emitted[] = [];
  const server = {
    emit: (event: string, payload: unknown) => {
      emitted.push({ room: '*', event, payload });
      return true;
    },
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emitted.push({ room, event, payload });
        return true;
      },
    }),
  };
  return { server, emitted };
}

// Mirrors Socket.IO: every socket starts in its own room; join/leave update rooms.
function createFakeSocket(id = 'socket-1') {
  const rooms = new Set<string>([id]);
  return {
    id,
    rooms,
    // Direct emit to this socket only (not a room broadcast).
    emit: jest.fn<boolean, [string, unknown]>(() => true),
    join: jest.fn<Promise<void>, [string]>((room) => {
      rooms.add(room);
      return Promise.resolve();
    }),
    leave: jest.fn<Promise<void>, [string]>((room) => {
      rooms.delete(room);
      return Promise.resolve();
    }),
  };
}

const asSocket = (s: ReturnType<typeof createFakeSocket>) => s as unknown as Socket;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// Let every already-settled promise callback run.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

type TuneResult = Awaited<ReturnType<RadioService['tune']>>;
const tuned = (frequency: number, previousFrequency: number | null = null): TuneResult => ({
  ack: { ok: true, data: { frequency } },
  previousFrequency,
});

// What the story mock returns for every tune unless a test overrides it.
const snapshotFor = (frequency: number): StorySnapshotPayload => ({
  frequency,
  queueLength: 1,
  recent: [
    {
      storyId: 'story-9',
      frequency,
      nickname: null,
      queueLength: 1,
      submittedAt: '2026-12-10T00:00:09.000Z',
    },
  ],
});

describe('AppGateway', () => {
  let gateway: AppGateway;
  let emitted: Emitted[];
  const radio = {
    tune: jest.fn<ReturnType<RadioService['tune']>, Parameters<RadioService['tune']>>(),
    getFrequency: jest.fn<
      ReturnType<RadioService['getFrequency']>,
      Parameters<RadioService['getFrequency']>
    >(),
    leave: jest.fn<ReturnType<RadioService['leave']>, Parameters<RadioService['leave']>>(),
    getListeners: jest.fn<
      ReturnType<RadioService['getListeners']>,
      Parameters<RadioService['getListeners']>
    >(),
  };
  const story = {
    submit: jest.fn<ReturnType<StoryService['submit']>, Parameters<StoryService['submit']>>(),
    getSnapshot: jest.fn<
      ReturnType<StoryService['getSnapshot']>,
      Parameters<StoryService['getSnapshot']>
    >(),
  };
  const unsubscribe = jest.fn<void, []>();
  const broadcast = {
    kick: jest.fn<void, [number]>(),
    getCurrent: jest.fn<BroadcastOnAirPayload | null, [number]>(),
    subscribe: jest.fn<() => void, [BroadcastListener]>(),
  };
  const unsubscribeEvent = jest.fn<void, []>();
  const event = {
    notifyListeners: jest.fn<void, [number, number]>(),
    getActive: jest.fn<Promise<AnomalyPayload | null>, [number]>(),
    subscribe: jest.fn<() => void, [AnomalyListener]>(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    radio.getListeners.mockImplementation((frequency) =>
      Promise.resolve({ frequency, count: frequency === 97.3 ? 2 : 0 }),
    );
    broadcast.getCurrent.mockReturnValue(null);
    broadcast.subscribe.mockReturnValue(unsubscribe);
    event.getActive.mockResolvedValue(null);
    event.subscribe.mockReturnValue(unsubscribeEvent);
    story.getSnapshot.mockImplementation((frequency) => Promise.resolve(snapshotFor(frequency)));

    const moduleRef = await Test.createTestingModule({
      providers: [
        AppGateway,
        { provide: RadioService, useValue: radio },
        { provide: StoryService, useValue: story },
        { provide: BroadcastService, useValue: broadcast },
        { provide: EventService, useValue: event },
      ],
    }).compile();

    gateway = moduleRef.get(AppGateway);
    const fake = createFakeServer();
    emitted = fake.emitted;
    Object.assign(gateway, { server: fake.server });
  });

  describe('handleTune (radio:tune)', () => {
    it('joins the new room and broadcasts its listener count on first tune', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue({
        ack: { ok: true, data: { frequency: 97.3 } },
        previousFrequency: null,
      });

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(radio.tune).toHaveBeenCalledWith('socket-1', 97.3);
      expect(socket.leave).not.toHaveBeenCalled();
      expect(socket.join).toHaveBeenCalledWith('freq:97.3');
      expect(emitted).toEqual([
        { room: 'freq:97.3', event: RadioEvent.Listeners, payload: { frequency: 97.3, count: 2 } },
      ]);
    });

    it('leaves the previous room and broadcasts to both rooms', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue({
        ack: { ok: true, data: { frequency: 97.3 } },
        previousFrequency: 101.1,
      });

      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(socket.leave).toHaveBeenCalledWith('freq:101.1');
      expect(socket.join).toHaveBeenCalledWith('freq:97.3');
      expect(socket.leave.mock.invocationCallOrder[0]).toBeLessThan(
        socket.join.mock.invocationCallOrder[0],
      );
      expect(emitted).toEqual([
        {
          room: 'freq:101.1',
          event: RadioEvent.Listeners,
          payload: { frequency: 101.1, count: 0 },
        },
        { room: 'freq:97.3', event: RadioEvent.Listeners, payload: { frequency: 97.3, count: 2 } },
      ]);
    });

    it('does not leave the room when re-tuning to the same frequency', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue({
        ack: { ok: true, data: { frequency: 97.3 } },
        previousFrequency: 97.3,
      });

      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(socket.leave).not.toHaveBeenCalled();
      expect(emitted).toHaveLength(1);
    });

    it('returns the service error ack without touching rooms', async () => {
      const socket = createFakeSocket();
      const errorAck = {
        ok: false as const,
        error: { code: RadioErrorCode.FrequencyOutOfRange, message: 'out of range' },
      };
      radio.tune.mockResolvedValue({ ack: errorAck, previousFrequency: null });

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 200 });

      expect(ack).toEqual(errorAck);
      expect(socket.join).not.toHaveBeenCalled();
      expect(socket.leave).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it.each([undefined, null, {}, { frequency: '97.3' }, { frequency: Number.NaN }])(
      'rejects malformed payload %p with VALIDATION_FAILED',
      async (payload) => {
        const ack = await gateway.handleTune(asSocket(createFakeSocket()), payload);

        expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.ValidationFailed } });
        expect(radio.tune).not.toHaveBeenCalled();
      },
    );

    it('maps an unexpected service error to INTERNAL', async () => {
      radio.tune.mockRejectedValue(new Error('redis down'));

      const ack = await gateway.handleTune(asSocket(createFakeSocket()), { frequency: 97.3 });

      expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.Internal } });
      expect(emitted).toEqual([]);
      expect(radio.leave).not.toHaveBeenCalled();
    });

    it('still acks ok when the radio:listeners broadcast fails', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));
      radio.getListeners.mockRejectedValue(new Error('redis down'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect([...socket.rooms]).toEqual(['socket-1', 'freq:97.3']);
      // Both rooms are attempted even though the first broadcast failed.
      expect(radio.getListeners.mock.calls).toEqual([[101.1], [97.3]]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(radio.leave).not.toHaveBeenCalled();
    });

    it('untunes and acks INTERNAL when the room move fails', async () => {
      const socket = createFakeSocket();
      socket.rooms.add('freq:101.1');
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));
      radio.leave.mockResolvedValue(97.3);
      socket.join.mockRejectedValueOnce(new Error('adapter down'));

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.Internal } });
      expect(radio.leave).toHaveBeenCalledWith('socket-1');
      expect([...socket.rooms]).toEqual(['socket-1']);
      // Counts of both affected frequencies are re-broadcast after compensation.
      expect(emitted.map((e) => e.room).sort()).toEqual(['freq:101.1', 'freq:97.3']);
    });

    it('untunes with no previous frequency and leaves every frequency room', async () => {
      const socket = createFakeSocket();
      // Same-frequency re-tune: radio reports previousFrequency null.
      socket.rooms.add('freq:97.3');
      radio.tune.mockResolvedValue(tuned(97.3));
      radio.leave.mockResolvedValue(97.3);
      socket.join.mockRejectedValueOnce(new Error('adapter down'));

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.Internal } });
      expect(radio.leave).toHaveBeenCalledWith('socket-1');
      expect(socket.leave).toHaveBeenCalledWith('freq:97.3');
      expect([...socket.rooms]).toEqual(['socket-1']);
    });

    it('still leaves the rooms and acks INTERNAL when compensation radio.leave fails', async () => {
      const socket = createFakeSocket();
      socket.rooms.add('freq:101.1');
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));
      radio.leave.mockRejectedValue(new Error('redis down'));
      socket.leave.mockRejectedValueOnce(new Error('adapter down'));

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.Internal } });
      expect(socket.join).not.toHaveBeenCalled();
      expect([...socket.rooms]).toEqual(['socket-1']);
    });
  });

  describe('handleSubmit (story:submit)', () => {
    const payload = { clientRequestId: 'req-1', content: 'hello', nickname: 'kw' };
    const submitted: StorySubmittedPayload = {
      storyId: 'story-1',
      frequency: 97.3,
      nickname: 'kw',
      queueLength: 3,
      submittedAt: '2026-12-10T00:00:00.000Z',
    };

    it('returns STORY_NOT_TUNED when the socket has no frequency', async () => {
      radio.getFrequency.mockResolvedValue(null);

      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), payload);

      expect(ack).toMatchObject({ ok: false, error: { code: StoryErrorCode.NotTuned } });
      expect(story.submit).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it('submits with the server-side frequency and broadcasts story:submitted', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      const okAck = {
        ok: true as const,
        data: { storyId: 'story-1', frequency: 97.3, queuePosition: 3, duplicate: false },
      };
      story.submit.mockResolvedValue({ ack: okAck, submitted });

      // A client-sent frequency must be ignored.
      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), {
        ...payload,
        frequency: 88.1,
      });

      expect(ack).toEqual(okAck);
      expect(radio.getFrequency).toHaveBeenCalledWith('socket-1');
      expect(story.submit).toHaveBeenCalledWith(97.3, expect.objectContaining(payload));
      expect(emitted).toEqual([
        { room: 'freq:97.3', event: StoryEvent.Submitted, payload: submitted },
      ]);
    });

    it('does not broadcast on a duplicate submit', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      const dupAck = {
        ok: true as const,
        data: { storyId: 'story-1', frequency: 97.3, queuePosition: 3, duplicate: true },
      };
      story.submit.mockResolvedValue({ ack: dupAck, submitted: null });

      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), payload);

      expect(ack).toEqual(dupAck);
      expect(emitted).toEqual([]);
    });

    it('passes through a validation error ack from the service', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      const errorAck = {
        ok: false as const,
        error: { code: StoryErrorCode.ContentEmpty, message: 'empty' },
      };
      story.submit.mockResolvedValue({ ack: errorAck, submitted: null });

      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), {
        ...payload,
        content: '',
      });

      expect(ack).toEqual(errorAck);
      expect(emitted).toEqual([]);
    });

    it.each([
      undefined,
      { content: 'x' },
      { clientRequestId: '', content: 'x' },
      { clientRequestId: 'r', content: 1 },
      { clientRequestId: 'r', content: 'x', nickname: 5 },
    ])('rejects malformed payload %p with VALIDATION_FAILED', async (bad) => {
      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), bad);

      expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.ValidationFailed } });
      expect(radio.getFrequency).not.toHaveBeenCalled();
    });

    it('maps an unexpected service error to INTERNAL', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      story.submit.mockRejectedValue(new Error('mongo down'));

      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), payload);

      expect(ack).toMatchObject({ ok: false, error: { code: CommonErrorCode.Internal } });
    });
  });

  describe('per-socket serialization', () => {
    it('handles two concurrent tunes of one socket in arrival order', async () => {
      const socket = createFakeSocket();
      const firstTune = deferred<TuneResult>();
      radio.tune.mockReturnValueOnce(firstTune.promise).mockResolvedValueOnce(tuned(101.1, 97.3));

      const first = gateway.handleTune(asSocket(socket), { frequency: 97.3 });
      const second = gateway.handleTune(asSocket(socket), { frequency: 101.1 });
      await flush();

      // The second tune must not reach the radio service while the first is in flight.
      expect(radio.tune).toHaveBeenCalledTimes(1);

      firstTune.resolve(tuned(97.3));
      await expect(first).resolves.toEqual({ ok: true, data: { frequency: 97.3 } });
      await expect(second).resolves.toEqual({ ok: true, data: { frequency: 101.1 } });

      expect(radio.tune.mock.calls).toEqual([
        ['socket-1', 97.3],
        ['socket-1', 101.1],
      ]);
      expect(socket.join.mock.calls).toEqual([['freq:97.3'], ['freq:101.1']]);
      expect(socket.leave.mock.calls).toEqual([['freq:97.3']]);
    });

    it('runs the disconnect leave after an in-flight tune finishes', async () => {
      const socket = createFakeSocket();
      const pendingTune = deferred<TuneResult>();
      radio.tune.mockReturnValueOnce(pendingTune.promise);
      radio.leave.mockResolvedValue(97.3);

      const tune = gateway.handleTune(asSocket(socket), { frequency: 97.3 });
      const disconnect = gateway.handleDisconnect(asSocket(socket));
      await flush();
      expect(radio.leave).not.toHaveBeenCalled();

      pendingTune.resolve(tuned(97.3));
      await Promise.all([tune, disconnect]);

      expect(radio.leave).toHaveBeenCalledWith('socket-1');
      expect(radio.leave.mock.invocationCallOrder[0]).toBeGreaterThan(
        socket.join.mock.invocationCallOrder[0],
      );
    });

    it('runs the next task after a previous task throws', async () => {
      const socket = createFakeSocket();
      radio.tune.mockRejectedValueOnce(new Error('redis down'));
      radio.getFrequency.mockResolvedValue(null);

      const tune = gateway.handleTune(asSocket(socket), { frequency: 97.3 });
      const submit = gateway.handleSubmit(asSocket(socket), {
        clientRequestId: 'req-1',
        content: 'hello',
      });

      await expect(tune).resolves.toMatchObject({ error: { code: CommonErrorCode.Internal } });
      await expect(submit).resolves.toMatchObject({ error: { code: StoryErrorCode.NotTuned } });
    });

    it('does not make different sockets wait for each other', async () => {
      const blocked = createFakeSocket('socket-1');
      const other = createFakeSocket('socket-2');
      const pendingTune = deferred<TuneResult>();
      radio.tune.mockReturnValueOnce(pendingTune.promise).mockResolvedValueOnce(tuned(101.1));

      const first = gateway.handleTune(asSocket(blocked), { frequency: 97.3 });
      await flush();

      await expect(gateway.handleTune(asSocket(other), { frequency: 101.1 })).resolves.toEqual({
        ok: true,
        data: { frequency: 101.1 },
      });
      expect(blocked.join).not.toHaveBeenCalled();

      pendingTune.resolve(tuned(97.3));
      await first;
    });

    it('forgets the socket queue after disconnect', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      radio.leave.mockResolvedValue(97.3);

      void gateway.handleTune(asSocket(socket), { frequency: 97.3 });
      await gateway.handleDisconnect(asSocket(socket));
      await flush();

      expect((gateway as unknown as { queue: { size: number } }).queue.size).toBe(0);
    });
  });

  describe('handleDisconnect', () => {
    it('leaves the frequency and broadcasts the updated listener count', async () => {
      radio.leave.mockResolvedValue(97.3);

      await gateway.handleDisconnect(asSocket(createFakeSocket()));

      expect(radio.leave).toHaveBeenCalledWith('socket-1');
      expect(emitted).toEqual([
        { room: 'freq:97.3', event: RadioEvent.Listeners, payload: { frequency: 97.3, count: 2 } },
      ]);
    });

    it('does nothing when the socket was not tuned', async () => {
      radio.leave.mockResolvedValue(null);

      await gateway.handleDisconnect(asSocket(createFakeSocket()));

      expect(radio.getListeners).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
    });

    it('swallows cleanup errors', async () => {
      radio.leave.mockRejectedValue(new Error('redis down'));

      await expect(gateway.handleDisconnect(asSocket(createFakeSocket()))).resolves.toBeUndefined();
    });
  });

  describe('broadcast wiring', () => {
    const onAir: BroadcastOnAirPayload = {
      storyId: 'story-1',
      frequency: 97.3,
      nickname: 'kw',
      content: 'hello',
      submittedAt: '2026-12-10T00:00:00.000Z',
      startedAt: '2026-12-10T00:00:05.000Z',
      durationMs: 8400,
      voiceId: 2,
      queueLength: 1,
    };

    const subscribedListener = (): BroadcastListener => {
      gateway.onModuleInit();
      expect(broadcast.subscribe).toHaveBeenCalledTimes(1);
      return broadcast.subscribe.mock.calls[0][0];
    };

    it('relays onAir and onEnded to the frequency room', () => {
      const listener = subscribedListener();

      listener.onAir(onAir);
      listener.onEnded({ storyId: 'story-1', frequency: 97.3, queueLength: 0 });

      expect(emitted).toEqual([
        { room: 'freq:97.3', event: BroadcastEvent.OnAir, payload: onAir },
        {
          room: 'freq:97.3',
          event: BroadcastEvent.Ended,
          payload: { storyId: 'story-1', frequency: 97.3, queueLength: 0 },
        },
      ]);
    });

    it('unsubscribes on module destroy', () => {
      gateway.onModuleInit();
      gateway.onModuleDestroy();
      gateway.onModuleDestroy();

      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('kicks after a new story is submitted', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      const okAck = {
        ok: true as const,
        data: { storyId: 'story-1', frequency: 97.3, queuePosition: 1, duplicate: false },
      };
      story.submit.mockResolvedValue({
        ack: okAck,
        submitted: {
          storyId: 'story-1',
          frequency: 97.3,
          nickname: null,
          queueLength: 1,
          submittedAt: '2026-12-10T00:00:00.000Z',
        },
      });

      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), {
        clientRequestId: 'req-1',
        content: 'hello',
      });

      expect(ack).toEqual(okAck);
      expect(broadcast.kick).toHaveBeenCalledWith(97.3);
    });

    it('does not kick on a duplicate or rejected submit', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      story.submit.mockResolvedValue({
        ack: { ok: false, error: { code: StoryErrorCode.ContentEmpty, message: 'empty' } },
        submitted: null,
      });

      await gateway.handleSubmit(asSocket(createFakeSocket()), {
        clientRequestId: 'req-1',
        content: ' ',
      });

      expect(broadcast.kick).not.toHaveBeenCalled();
    });

    it('still acks ok when kick throws after submit', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      const okAck = {
        ok: true as const,
        data: { storyId: 'story-1', frequency: 97.3, queuePosition: 1, duplicate: false },
      };
      story.submit.mockResolvedValue({
        ack: okAck,
        submitted: {
          storyId: 'story-1',
          frequency: 97.3,
          nickname: null,
          queueLength: 1,
          submittedAt: '2026-12-10T00:00:00.000Z',
        },
      });
      broadcast.kick.mockImplementation(() => {
        throw new Error('scheduler bug');
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleSubmit(asSocket(createFakeSocket()), {
        clientRequestId: 'req-1',
        content: 'hello',
      });

      expect(ack).toEqual(okAck);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('kicks after a successful tune and sends no onAir when nothing is on air', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));

      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(broadcast.getCurrent).toHaveBeenCalledWith(97.3);
      expect(broadcast.kick).toHaveBeenCalledWith(97.3);
      expect(broadcast.kick).toHaveBeenCalledTimes(1);
      // Only the story snapshot, which every successful tune gets.
      expect(socket.emit.mock.calls).toEqual([[StoryEvent.Snapshot, snapshotFor(97.3)]]);
    });

    it('sends the on-air story only to the tuning socket', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      broadcast.getCurrent.mockReturnValue(onAir);

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(socket.emit).toHaveBeenCalledWith(BroadcastEvent.OnAir, onAir);
      // Not re-broadcast to the room: only radio:listeners went there.
      expect(emitted.map((e) => e.event)).toEqual([RadioEvent.Listeners]);
      // Sent after the socket joined the room.
      expect(socket.emit.mock.invocationCallOrder[0]).toBeGreaterThan(
        socket.join.mock.invocationCallOrder[0],
      );
    });

    it('does not kick or send onAir when the tune fails', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      radio.leave.mockResolvedValue(97.3);
      broadcast.getCurrent.mockReturnValue(onAir);
      socket.join.mockRejectedValueOnce(new Error('adapter down'));

      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(broadcast.kick).not.toHaveBeenCalled();
      expect(socket.emit).not.toHaveBeenCalled();
    });

    it('still acks ok and kicks when getCurrent or the socket emit throws', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      broadcast.getCurrent.mockImplementation(() => {
        throw new Error('scheduler bug');
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(broadcast.kick).toHaveBeenCalledWith(97.3);
    });
  });

  describe('anomaly wiring', () => {
    const anomaly: AnomalyPayload = {
      anomalyId: 'anomaly-1',
      frequency: 97.3,
      kind: AnomalyKind.Reversed,
      message: 'line',
      storyId: 'story-1',
      startedAt: '2026-12-10T00:00:05.000Z',
      durationMs: 10_000,
    };
    const rumor: RumorPayload = {
      rumorId: 'rumor-1',
      frequencyHint: '9▒.3',
      message: '…무언가 수신되었습니다.',
      startedAt: '2026-12-10T00:00:05.000Z',
      durationMs: 5000,
    };
    const onAir = { storyId: 'story-1', frequency: 97.3 } as BroadcastOnAirPayload;

    it('notifies the judge with the counts it broadcast for both frequencies on tune', async () => {
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));

      await gateway.handleTune(asSocket(createFakeSocket()), { frequency: 97.3 });

      expect(event.notifyListeners.mock.calls).toEqual([
        [101.1, 0],
        [97.3, 2],
      ]);
      // Right after each radio:listeners broadcast.
      expect(emitted).toHaveLength(2);
    });

    it('notifies on a same-frequency re-tune, untune compensation and disconnect', async () => {
      radio.tune.mockResolvedValue(tuned(97.3, 97.3));
      await gateway.handleTune(asSocket(createFakeSocket('a')), { frequency: 97.3 });
      expect(event.notifyListeners.mock.calls).toEqual([[97.3, 2]]);

      event.notifyListeners.mockClear();
      const socket = createFakeSocket('b');
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));
      radio.leave.mockResolvedValue(97.3);
      socket.join.mockRejectedValueOnce(new Error('adapter down'));
      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });
      expect(event.notifyListeners.mock.calls.sort()).toEqual([
        [101.1, 0],
        [97.3, 2],
      ]);

      event.notifyListeners.mockClear();
      await gateway.handleDisconnect(asSocket(createFakeSocket('c')));
      expect(event.notifyListeners.mock.calls).toEqual([[97.3, 2]]);
    });

    it('does not notify when the listener count could not be read', async () => {
      radio.tune.mockResolvedValue(tuned(97.3));
      radio.getListeners.mockRejectedValue(new Error('redis down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await gateway.handleTune(asSocket(createFakeSocket()), { frequency: 97.3 });

      expect(event.notifyListeners).not.toHaveBeenCalled();
    });

    it('still acks ok and broadcasts when notifyListeners throws', async () => {
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));
      event.notifyListeners.mockImplementation(() => {
        throw new Error('judge bug');
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleTune(asSocket(createFakeSocket()), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(emitted.map((e) => e.room)).toEqual(['freq:101.1', 'freq:97.3']);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('sends the running anomaly only to the tuning socket, after onAir and before the ack', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      broadcast.getCurrent.mockReturnValue(onAir);
      const active = deferred<AnomalyPayload | null>();
      event.getActive.mockReturnValue(active.promise);

      let acked = false;
      const pending = gateway.handleTune(asSocket(socket), { frequency: 97.3 }).then((ack) => {
        acked = true;
        return ack;
      });
      await flush();
      expect(event.getActive).toHaveBeenCalledWith(97.3);
      expect(acked).toBe(false);

      active.resolve(anomaly);
      const ack = await pending;

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(socket.emit.mock.calls).toEqual([
        [BroadcastEvent.OnAir, onAir],
        [AnomalyEvent.Anomaly, anomaly],
        [StoryEvent.Snapshot, snapshotFor(97.3)],
      ]);
      expect(emitted.map((e) => e.event)).toEqual([RadioEvent.Listeners]);
    });

    it('sends no anomaly when none is running', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));

      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(event.getActive).toHaveBeenCalledWith(97.3);
      expect(socket.emit.mock.calls).toEqual([[StoryEvent.Snapshot, snapshotFor(97.3)]]);
    });

    it('still acks ok when getActive fails', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      event.getActive.mockRejectedValue(new Error('redis down'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(socket.emit.mock.calls).toEqual([[StoryEvent.Snapshot, snapshotFor(97.3)]]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('does not look up the running anomaly when the tune fails', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      radio.leave.mockResolvedValue(97.3);
      socket.join.mockRejectedValueOnce(new Error('adapter down'));

      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(event.getActive).not.toHaveBeenCalled();
    });

    it('relays onAnomaly to the frequency room and onRumor to every socket', () => {
      gateway.onModuleInit();
      expect(event.subscribe).toHaveBeenCalledTimes(1);
      const listener = event.subscribe.mock.calls[0][0];

      listener.onAnomaly(anomaly);
      listener.onRumor(rumor);

      expect(emitted).toEqual([
        { room: 'freq:97.3', event: AnomalyEvent.Anomaly, payload: anomaly },
        { room: '*', event: AnomalyEvent.Rumor, payload: rumor },
      ]);
    });

    it('unsubscribes from the judge on module destroy', () => {
      gateway.onModuleInit();
      gateway.onModuleDestroy();
      gateway.onModuleDestroy();

      expect(unsubscribeEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('story snapshot on tune', () => {
    const anomaly = { anomalyId: 'anomaly-1', frequency: 97.3 } as AnomalyPayload;

    it('sends the snapshot of the new frequency only to the tuning socket', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3, 101.1));

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(story.getSnapshot).toHaveBeenCalledTimes(1);
      expect(story.getSnapshot).toHaveBeenCalledWith(97.3);
      expect(socket.emit.mock.calls).toEqual([[StoryEvent.Snapshot, snapshotFor(97.3)]]);
      // No room or global broadcast of the snapshot.
      expect(emitted.map((e) => e.event)).toEqual([RadioEvent.Listeners, RadioEvent.Listeners]);
      // Read after the socket joined the room.
      expect(story.getSnapshot.mock.invocationCallOrder[0]).toBeGreaterThan(
        socket.join.mock.invocationCallOrder[0],
      );
    });

    it('uses the frequency from the radio ack, not the requested one', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));

      await gateway.handleTune(asSocket(socket), { frequency: 97.30000000001 });

      expect(story.getSnapshot).toHaveBeenCalledWith(97.3);
    });

    it('sends it again on a same-frequency re-tune (reconnect)', async () => {
      radio.tune.mockResolvedValueOnce(tuned(97.3)).mockResolvedValueOnce(tuned(97.3, 97.3));
      const first = createFakeSocket('a');
      const second = createFakeSocket('b');

      await gateway.handleTune(asSocket(first), { frequency: 97.3 });
      await gateway.handleTune(asSocket(second), { frequency: 97.3 });

      expect(first.emit.mock.calls).toEqual([[StoryEvent.Snapshot, snapshotFor(97.3)]]);
      expect(second.emit.mock.calls).toEqual([[StoryEvent.Snapshot, snapshotFor(97.3)]]);
    });

    it('is sent after event:anomaly and before the ack', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      const active = deferred<AnomalyPayload | null>();
      event.getActive.mockReturnValue(active.promise);
      const snapshot = deferred<StorySnapshotPayload>();
      story.getSnapshot.mockReturnValue(snapshot.promise);

      let acked = false;
      const pending = gateway.handleTune(asSocket(socket), { frequency: 97.3 }).then((ack) => {
        acked = true;
        return ack;
      });
      await flush();
      // Not read until the anomaly step has finished.
      expect(story.getSnapshot).not.toHaveBeenCalled();

      active.resolve(anomaly);
      await flush();
      expect(story.getSnapshot).toHaveBeenCalledWith(97.3);
      expect(socket.emit.mock.calls).toEqual([[AnomalyEvent.Anomaly, anomaly]]);
      expect(acked).toBe(false);

      snapshot.resolve(snapshotFor(97.3));
      const ack = await pending;

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(socket.emit.mock.calls).toEqual([
        [AnomalyEvent.Anomaly, anomaly],
        [StoryEvent.Snapshot, snapshotFor(97.3)],
      ]);
    });

    it('still acks ok with one warning when getSnapshot fails', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      story.getSnapshot.mockRejectedValue(new Error('redis down'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(socket.emit).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(radio.leave).not.toHaveBeenCalled();
    });

    it('still acks ok with one warning when the socket emit throws', async () => {
      const socket = createFakeSocket();
      radio.tune.mockResolvedValue(tuned(97.3));
      socket.emit.mockImplementation(() => {
        throw new Error('socket closed');
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const ack = await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(ack).toEqual({ ok: true, data: { frequency: 97.3 } });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('is not read when the tune is rejected or the room move fails', async () => {
      radio.tune.mockResolvedValueOnce({
        ack: {
          ok: false,
          error: { code: RadioErrorCode.FrequencyOutOfRange, message: 'out of range' },
        },
        previousFrequency: null,
      });
      await gateway.handleTune(asSocket(createFakeSocket('a')), { frequency: 200 });

      const socket = createFakeSocket('b');
      radio.tune.mockResolvedValueOnce(tuned(97.3));
      radio.leave.mockResolvedValue(97.3);
      socket.join.mockRejectedValueOnce(new Error('adapter down'));
      await gateway.handleTune(asSocket(socket), { frequency: 97.3 });

      expect(story.getSnapshot).not.toHaveBeenCalled();
      expect(socket.emit).not.toHaveBeenCalled();
    });

    it('is not sent on story:submit or disconnect', async () => {
      radio.getFrequency.mockResolvedValue(97.3);
      story.submit.mockResolvedValue({
        ack: {
          ok: true,
          data: { storyId: 's1', frequency: 97.3, queuePosition: 1, duplicate: false },
        },
        submitted: null,
      });
      radio.leave.mockResolvedValue(null);
      const socket = createFakeSocket();

      await gateway.handleSubmit(asSocket(socket), { clientRequestId: 'r', content: 'hi' });
      await gateway.handleDisconnect(asSocket(socket));

      expect(story.getSnapshot).not.toHaveBeenCalled();
    });
  });
});
