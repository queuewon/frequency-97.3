import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  CommonErrorCode,
  RadioErrorCode,
  RadioEvent,
  StoryErrorCode,
  StoryEvent,
  type StorySubmittedPayload,
} from '@frequency/contracts';
import type { Socket } from 'socket.io';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import { AppGateway } from './app.gateway';

type Emitted = { room: string; event: string; payload: unknown };

function createFakeServer() {
  const emitted: Emitted[] = [];
  const server = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emitted.push({ room, event, payload });
        return true;
      },
    }),
  };
  return { server, emitted };
}

function createFakeSocket(id = 'socket-1') {
  return {
    id,
    join: jest.fn<Promise<void>, [string]>().mockResolvedValue(undefined),
    leave: jest.fn<Promise<void>, [string]>().mockResolvedValue(undefined),
  };
}

const asSocket = (s: ReturnType<typeof createFakeSocket>) => s as unknown as Socket;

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
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    radio.getListeners.mockImplementation((frequency) =>
      Promise.resolve({ frequency, count: frequency === 97.3 ? 2 : 0 }),
    );

    const moduleRef = await Test.createTestingModule({
      providers: [
        AppGateway,
        { provide: RadioService, useValue: radio },
        { provide: StoryService, useValue: story },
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
});
