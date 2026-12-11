import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ADMIN_HISTORY_LIMIT_DEFAULT,
  ADMIN_HISTORY_LIMIT_MAX,
  ADMIN_SNAPSHOT_PATH,
  ADMIN_TOKEN_HEADER,
  type AdminEventInspection,
  type AdminSnapshot,
  AnomalyKind,
  type AnomalyRecord,
  type BroadcastOnAirPayload,
} from '@frequency/contracts';
import { MaxRetriesPerRequestError, ReplyError } from 'ioredis';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BroadcastService } from '../broadcast';
import { EventService } from '../event';
import { RadioService } from '../radio';
import { StoryService } from '../story';
import { AdminController } from './admin.controller';
import { AdminTokenGuard } from './admin.guard';
import { ADMIN_OPTIONS, type AdminOptions } from './admin.options';
import { AdminService } from './admin.service';

// Route tests over real HTTP: a Nest app on an ephemeral port, called with
// Node's fetch. Module services are mocks, so no Redis or Mongo is needed.

const TOKEN = 'test-admin-token';
const NOW = new Date('2026-12-11T03:00:00.000Z');

const inspection = (): AdminEventInspection => ({
  active: [
    {
      anomalyId: 'a-1',
      frequency: 97.3,
      kind: AnomalyKind.Static,
      message: null,
      storyId: null,
      startedAt: new Date(NOW.getTime() - 1_000).toISOString(),
      durationMs: 6_000,
      remainingMs: 5_000,
    },
  ],
  cooldowns: [{ frequency: 97.3, ruleId: 'crowd', remainingMs: 179_000 }],
  rumorCooldownMs: 59_000,
  alone: [{ frequency: 88.1, aloneForMs: 12_000 }],
  ghostAloneThresholdMs: 60_000,
  tickMs: 30_000,
  timeScale: 1,
});

const playing: BroadcastOnAirPayload = {
  storyId: 's-1',
  frequency: 97.3,
  nickname: null,
  content: 'hello',
  submittedAt: '2026-12-11T02:00:00.000Z',
  startedAt: new Date(NOW.getTime() - 2_000).toISOString(),
  durationMs: 10_000,
  voiceId: 0,
  queueLength: 1,
};

const record: AnomalyRecord = {
  anomalyId: 'a-0',
  frequency: 97.3,
  kind: AnomalyKind.Whisper,
  message: '...',
  storyId: null,
  startedAt: '2026-12-11T02:00:00.000Z',
  durationMs: 9_000,
  ruleId: 'cursed-104.4',
  listenerCount: 1,
  rumorSent: true,
};

describe('AdminController routes', () => {
  const radio = { listListeners: jest.fn() };
  const story = { listQueueLengths: jest.fn() };
  const broadcast = { listCurrent: jest.fn() };
  const event = { inspect: jest.fn(), listRecent: jest.fn() };
  let app: INestApplication | null = null;
  let baseUrl: string;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  const start = async (options: AdminOptions) => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminController],
      providers: [
        AdminService,
        AdminTokenGuard,
        { provide: ADMIN_OPTIONS, useValue: { now: () => NOW, ...options } },
        { provide: RadioService, useValue: radio },
        { provide: StoryService, useValue: story },
        { provide: BroadcastService, useValue: broadcast },
        { provide: EventService, useValue: event },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as Server;
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  };

  const get = (path: string, token?: string) =>
    fetch(`${baseUrl}${path}`, {
      headers: token === undefined ? {} : { [ADMIN_TOKEN_HEADER]: token },
    });

  beforeEach(() => {
    jest.resetAllMocks();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    radio.listListeners.mockResolvedValue([
      { frequency: 88.1, count: 1 },
      { frequency: 97.3, count: 3 },
    ]);
    story.listQueueLengths.mockResolvedValue([{ frequency: 97.3, queueLength: 2 }]);
    broadcast.listCurrent.mockReturnValue([playing]);
    event.inspect.mockResolvedValue(inspection());
    event.listRecent.mockResolvedValue([record]);
  });

  afterEach(async () => {
    await app?.close();
    app = null;
    jest.restoreAllMocks();
  });

  describe('with ADMIN_TOKEN configured', () => {
    beforeEach(() => start({ token: TOKEN }));

    it('200: returns the snapshot with exactly the contract keys', async () => {
      const response = await get(ADMIN_SNAPSHOT_PATH, TOKEN);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      const body = (await response.json()) as AdminSnapshot;

      expect(Object.keys(body).sort()).toEqual([
        'events',
        'frequencies',
        'generatedAt',
        'history',
        'totals',
      ]);
      expect(Object.keys(body.totals).sort()).toEqual([
        'activeFrequencies',
        'listeners',
        'onAir',
        'queued',
      ]);
      expect(Object.keys(body.events).sort()).toEqual([
        'active',
        'alone',
        'cooldowns',
        'ghostAloneThresholdMs',
        'rumorCooldownMs',
        'tickMs',
        'timeScale',
      ]);
      for (const row of body.frequencies) {
        expect(Object.keys(row).sort()).toEqual([
          'anomaly',
          'frequency',
          'listeners',
          'onAir',
          'queueLength',
        ]);
      }
      expect(Object.keys(body.history).sort()).toEqual(['items', 'ok']);

      expect(body).toEqual({
        generatedAt: NOW.toISOString(),
        totals: { listeners: 4, activeFrequencies: 2, queued: 2, onAir: 1 },
        frequencies: [
          { frequency: 88.1, listeners: 1, queueLength: 0, onAir: null, anomaly: null },
          {
            frequency: 97.3,
            listeners: 3,
            queueLength: 2,
            onAir: { ...playing, remainingMs: 8_000 },
            anomaly: inspection().active[0],
          },
        ],
        events: inspection(),
        history: { ok: true, items: [record] },
      });
    });

    it('200: an empty server gives an empty snapshot', async () => {
      radio.listListeners.mockResolvedValue([]);
      story.listQueueLengths.mockResolvedValue([]);
      broadcast.listCurrent.mockReturnValue([]);
      event.inspect.mockResolvedValue({
        ...inspection(),
        active: [],
        cooldowns: [],
        rumorCooldownMs: null,
        alone: [],
      });
      event.listRecent.mockResolvedValue([]);

      const body = (await (await get(ADMIN_SNAPSHOT_PATH, TOKEN)).json()) as AdminSnapshot;
      expect(body.totals).toEqual({ listeners: 0, activeFrequencies: 0, queued: 0, onAir: 0 });
      expect(body.frequencies).toEqual([]);
      expect(body.history).toEqual({ ok: true, items: [] });
    });

    it.each([
      ['', ADMIN_HISTORY_LIMIT_DEFAULT],
      ['?historyLimit=5', 5],
      ['?historyLimit=abc', ADMIN_HISTORY_LIMIT_DEFAULT],
      ['?historyLimit=0', ADMIN_HISTORY_LIMIT_DEFAULT],
      ['?historyLimit=5000', ADMIN_HISTORY_LIMIT_MAX],
      ['?historyLimit=3&historyLimit=4', ADMIN_HISTORY_LIMIT_DEFAULT],
    ])('clamps the query %p to %p history items', async (query, expected) => {
      const response = await get(`${ADMIN_SNAPSHOT_PATH}${query}`, TOKEN);
      expect(response.status).toBe(200);
      expect(event.listRecent).toHaveBeenCalledWith(expected);
    });

    it('200: a Mongo failure only marks history', async () => {
      event.listRecent.mockRejectedValue(new Error('mongo down'));
      const response = await get(ADMIN_SNAPSHOT_PATH, TOKEN);
      expect(response.status).toBe(200);
      const body = (await response.json()) as AdminSnapshot;
      expect(body.history).toEqual({ ok: false, error: 'MONGO_UNAVAILABLE' });
      expect(body.totals.listeners).toBe(4);
    });

    it.each([
      ['missing', undefined],
      ['wrong', 'test-admin-tokeN'],
      ['shorter', 'test'],
      ['longer', `${TOKEN}-and-more`],
      ['empty', ''],
    ])('401 for a %s token, without echoing any token', async (_label, token) => {
      const response = await get(ADMIN_SNAPSHOT_PATH, token);
      expect(response.status).toBe(401);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ statusCode: 401, message: 'Unauthorized' });
      expect(text).not.toContain(TOKEN);
      if (token) expect(text).not.toContain(token);
      expect(radio.listListeners).not.toHaveBeenCalled();
    });

    // The errors ioredis rejects commands with while Redis is unreachable
    // (see infra/redis redis-errors.ts and redis.options.spec.ts).
    it.each([
      ['MaxRetriesPerRequestError', () => new MaxRetriesPerRequestError(1)],
      ['Command timed out', () => new Error('Command timed out')],
      ['Connection is closed.', () => new Error('Connection is closed.')],
    ])(
      '503 when a Redis-backed read fails with %s, with one warning line',
      async (label, makeError) => {
        event.inspect.mockRejectedValue(makeError());
        const response = await get(ADMIN_SNAPSHOT_PATH, TOKEN);
        expect(response.status).toBe(503);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual({ statusCode: 503, message: 'Service Unavailable' });
        expect(text).not.toContain(label);
        expect(text).not.toContain(TOKEN);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(label));
        expect(error).not.toHaveBeenCalled();
      },
    );

    // ioredis types ReplyError as any; this is the real class from redis-errors.
    const RedisReplyError = ReplyError as new (message: string) => Error;

    it.each([
      [
        'a bug (TypeError)',
        new TypeError("Cannot read properties of undefined (reading 'secret-detail')"),
        expect.stringContaining('TypeError'),
      ],
      [
        'a Redis error reply (ReplyError)',
        new RedisReplyError('WRONGTYPE secret-detail'),
        expect.stringContaining('ReplyError'),
      ],
      ['a non-Error value', 'secret-detail', undefined],
    ])(
      '500 for %s, logged as an error, with no internal message',
      async (_label, thrown, stack) => {
        radio.listListeners.mockRejectedValue(thrown);
        const response = await get(ADMIN_SNAPSHOT_PATH, TOKEN);
        expect(response.status).toBe(500);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual({ statusCode: 500, message: 'Internal Server Error' });
        expect(text).not.toContain('secret-detail');
        expect(error).toHaveBeenCalledTimes(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining('secret-detail'), stack);
        expect(warn).not.toHaveBeenCalled();
      },
    );
  });

  describe('without ADMIN_TOKEN', () => {
    it.each([
      ['an empty token', ''],
      ['no token', undefined],
    ])('404 for every request with %s configured', async (_label, token) => {
      const saved = process.env.ADMIN_TOKEN;
      delete process.env.ADMIN_TOKEN;
      try {
        await start(token === undefined ? {} : { token });
      } finally {
        if (saved !== undefined) process.env.ADMIN_TOKEN = saved;
      }

      for (const given of [undefined, '', 'anything']) {
        const response = await get(ADMIN_SNAPSHOT_PATH, given);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ statusCode: 404, message: 'Not Found' });
      }
      expect(radio.listListeners).not.toHaveBeenCalled();
    });
  });
});

describe('AdminTokenGuard', () => {
  it('reads ADMIN_TOKEN once, at construction', () => {
    const saved = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'from-env';
    try {
      const guard = new AdminTokenGuard();
      process.env.ADMIN_TOKEN = 'changed';
      const contextWith = (token: string) =>
        ({
          switchToHttp: () => ({
            getRequest: () => ({ headers: { [ADMIN_TOKEN_HEADER]: token } }),
          }),
        }) as never;
      expect(guard.canActivate(contextWith('from-env'))).toBe(true);
      expect(() => guard.canActivate(contextWith('changed'))).toThrow('Unauthorized');
    } finally {
      if (saved === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = saved;
    }
  });

  it('prefers an injected token over the environment', () => {
    const guard = new AdminTokenGuard({ token: '' });
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    } as never;
    expect(() => guard.canActivate(context)).toThrow('Not Found');
  });
});
