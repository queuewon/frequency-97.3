import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Test } from '@nestjs/testing';
import { MaxRetriesPerRequestError, Redis } from 'ioredis';
import { isRedisUnavailableError } from './redis-errors';
import { REDIS_CLIENT } from './redis.constants';
import {
  REDIS_COMMAND_TIMEOUT_MS_DEFAULT,
  REDIS_CONNECT_TIMEOUT_MS,
  REDIS_MAX_RETRIES_PER_REQUEST,
  redisClientOptions,
  RedisModule,
} from './redis.module';

// No real Redis here: a minimal RESP server on an ephemeral port, a closed
// port and a server that never answers stand in for "up", "down" and "hung".

interface FakeRedis {
  port: number;
  commands: string[];
  close: () => Promise<void>;
}

// Enough of the protocol for ioredis to become ready: HELLO refused (falls back
// to RESP2), CLIENT -> OK, INFO -> loading:0 (ready check), PING -> PONG.
// GET answers with a WRONGTYPE error reply.
// Records the name of every command it receives.
async function startFakeRedis(): Promise<FakeRedis> {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) break;
        buffer = buffer.slice(parsed.consumed);
        const name = parsed.args[0].toLowerCase();
        commands.push(name);
        if (name === 'hello') socket.write("-ERR unknown command 'hello'\r\n");
        else if (name === 'info') socket.write(bulk('# Persistence\r\nloading:0\r\n'));
        else if (name === 'ping') socket.write('+PONG\r\n');
        else if (name === 'get') {
          socket.write('-WRONGTYPE Operation against a key holding the wrong kind of value\r\n');
        } else socket.write('+OK\r\n');
      }
    });
  });
  return listen(server, sockets, commands);
}

// Accepts TCP connections and never answers (a hung Redis).
async function startSilentServer(): Promise<FakeRedis> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return listen(server, sockets, []);
}

async function listen(server: Server, sockets: Set<Socket>, commands: string[]) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    commands,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

// A port nothing listens on: bind an ephemeral port, then release it.
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function bulk(text: string): string {
  return `$${Buffer.byteLength(text, 'latin1')}\r\n${text}\r\n`;
}

// Parses one RESP array of bulk strings from the head of buffer.
function parseCommand(buffer: string): { args: string[]; consumed: number } | null {
  if (!buffer.startsWith('*')) return null;
  let pos = buffer.indexOf('\r\n');
  if (pos === -1) return null;
  const count = Number(buffer.slice(1, pos));
  pos += 2;
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    const end = buffer.indexOf('\r\n', pos);
    if (end === -1) return null;
    const length = Number(buffer.slice(pos + 1, end));
    const start = end + 2;
    if (buffer.length < start + length + 2) return null;
    args.push(buffer.slice(start, start + length));
    pos = start + length + 2;
  }
  return { args, consumed: pos };
}

function client(port: number, env: NodeJS.ProcessEnv = {}): Redis {
  const redis = new Redis({ host: '127.0.0.1', port, ...redisClientOptions(env) });
  redis.on('error', () => undefined);
  return redis;
}

async function timed<T>(promise: Promise<T>): Promise<{ error: unknown; ms: number }> {
  const start = Date.now();
  try {
    await promise;
    return { error: null, ms: Date.now() - start };
  } catch (error) {
    return { error, ms: Date.now() - start };
  }
}

describe('redisClientOptions', () => {
  it('fails fast by default and keeps lazyConnect', () => {
    expect(redisClientOptions({})).toEqual({
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      commandTimeout: 2000,
      connectTimeout: 2000,
    });
    expect(REDIS_COMMAND_TIMEOUT_MS_DEFAULT).toBe(2000);
    expect(REDIS_CONNECT_TIMEOUT_MS).toBe(2000);
    expect(REDIS_MAX_RETRIES_PER_REQUEST).toBe(1);
  });

  it('reads the command timeout from REDIS_COMMAND_TIMEOUT_MS', () => {
    expect(redisClientOptions({ REDIS_COMMAND_TIMEOUT_MS: '1500' }).commandTimeout).toBe(1500);
  });

  it.each([['0'], ['-1'], ['abc'], ['']])(
    'ignores an invalid REDIS_COMMAND_TIMEOUT_MS %p',
    (raw) => {
      expect(redisClientOptions({ REDIS_COMMAND_TIMEOUT_MS: raw }).commandTimeout).toBe(2000);
    },
  );

  it('leaves retryStrategy at the ioredis default (reconnect forever)', () => {
    expect(redisClientOptions({})).not.toHaveProperty('retryStrategy');
  });
});

describe('RedisModule client', () => {
  const saved = process.env.REDIS_COMMAND_TIMEOUT_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.REDIS_COMMAND_TIMEOUT_MS;
    else process.env.REDIS_COMMAND_TIMEOUT_MS = saved;
  });

  async function compileClient(): Promise<Redis> {
    const moduleRef = await Test.createTestingModule({ imports: [RedisModule] }).compile();
    return moduleRef.get<Redis>(REDIS_CLIENT);
  }

  it('is created with the fail-fast options and does not connect at compile time', async () => {
    delete process.env.REDIS_COMMAND_TIMEOUT_MS;
    const redis = await compileClient();
    try {
      expect(redis.status).toBe('wait');
      expect(redis.options).toMatchObject({
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        commandTimeout: 2000,
        connectTimeout: 2000,
        enableOfflineQueue: true,
      });
      expect(typeof redis.options.retryStrategy).toBe('function');
    } finally {
      redis.disconnect();
    }
  });

  it('takes REDIS_COMMAND_TIMEOUT_MS from the environment', async () => {
    process.env.REDIS_COMMAND_TIMEOUT_MS = '1234';
    const redis = await compileClient();
    try {
      expect(redis.options.commandTimeout).toBe(1234);
    } finally {
      redis.disconnect();
    }
  });
});

describe('ioredis behaviour with these options', () => {
  it('lazyConnect: the first command connects, waits in the offline queue, then is sent', async () => {
    const fake = await startFakeRedis();
    const redis = client(fake.port);
    try {
      expect(redis.status).toBe('wait');
      const reply = redis.ping();
      expect(redis.status).toBe('connecting');
      expect((redis as unknown as { offlineQueue: { length: number } }).offlineQueue.length).toBe(
        1,
      );
      await expect(reply).resolves.toBe('PONG');
      expect(redis.status).toBe('ready');
      // Ready check (INFO) first, then the queued PING.
      expect(fake.commands).toContain('info');
      expect(fake.commands.at(-1)).toBe('ping');
    } finally {
      redis.disconnect();
      await fake.close();
    }
  });

  it('refused connection: commands fail with MaxRetriesPerRequestError well under the timeout', async () => {
    const redis = client(await closedPort());
    try {
      const first = await timed(redis.get('k'));
      expect(first.error).toBeInstanceOf(MaxRetriesPerRequestError);
      expect(isRedisUnavailableError(first.error)).toBe(true);
      expect(first.ms).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS_DEFAULT);
      // Still reconnecting (retryStrategy unchanged), and the next command fails too.
      expect(redis.status).not.toBe('end');
      const second = await timed(redis.get('k'));
      expect(second.error).toBeInstanceOf(MaxRetriesPerRequestError);
      expect(second.ms).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS_DEFAULT);
    } finally {
      redis.disconnect();
    }
  });

  it('hung server: commands fail with "Command timed out" after commandTimeout', async () => {
    const silent = await startSilentServer();
    const redis = client(silent.port, { REDIS_COMMAND_TIMEOUT_MS: '300' });
    try {
      const { error, ms } = await timed(redis.get('k'));
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('Command timed out');
      expect(isRedisUnavailableError(error)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(290);
      expect(ms).toBeLessThan(1500);
    } finally {
      redis.disconnect();
      await silent.close();
    }
  });

  it('closed client: commands fail with "Connection is closed."', async () => {
    const redis = client(await closedPort());
    redis.disconnect();
    const { error } = await timed(redis.get('k'));
    expect((error as Error).message).toBe('Connection is closed.');
    expect(isRedisUnavailableError(error)).toBe(true);
  });

  it('error reply: a ReplyError is not an outage', async () => {
    const fake = await startFakeRedis();
    const redis = client(fake.port);
    try {
      const { error } = await timed(redis.get('k'));
      expect((error as Error).name).toBe('ReplyError');
      expect((error as Error).message).toMatch(/^WRONGTYPE/);
      expect(isRedisUnavailableError(error)).toBe(false);
    } finally {
      redis.disconnect();
      await fake.close();
    }
  });
});
