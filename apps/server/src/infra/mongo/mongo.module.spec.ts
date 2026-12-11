import { createServer, type AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';
import {
  MONGO_SERVER_SELECTION_TIMEOUT_MS_DEFAULT,
  MongoModule,
  mongoServerSelectionTimeoutMs,
} from './mongo.module';

describe('mongoServerSelectionTimeoutMs', () => {
  it('defaults to 3000 ms, below the 5 s client ack timeout', () => {
    expect(MONGO_SERVER_SELECTION_TIMEOUT_MS_DEFAULT).toBe(3000);
    expect(mongoServerSelectionTimeoutMs({})).toBe(3000);
  });

  it('reads MONGO_SERVER_SELECTION_TIMEOUT_MS', () => {
    expect(mongoServerSelectionTimeoutMs({ MONGO_SERVER_SELECTION_TIMEOUT_MS: '1500' })).toBe(1500);
  });

  it.each([['0'], ['-1'], ['abc'], ['']])('ignores an invalid value %p', (raw) => {
    expect(mongoServerSelectionTimeoutMs({ MONGO_SERVER_SELECTION_TIMEOUT_MS: raw })).toBe(3000);
  });
});

// Compiling MongoModule starts a connection attempt, so MONGO_URI points at a
// port nothing listens on: no real MongoDB is contacted.
describe('MongoModule connection', () => {
  const saved = {
    uri: process.env.MONGO_URI,
    timeout: process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS,
  };

  afterEach(() => {
    restore('MONGO_URI', saved.uri);
    restore('MONGO_SERVER_SELECTION_TIMEOUT_MS', saved.timeout);
    jest.restoreAllMocks();
  });

  function restore(key: string, value: string | undefined) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  it.each([
    [undefined, 3000],
    ['1234', 1234],
  ])('passes serverSelectionTimeoutMS to the driver (env %p -> %p)', async (raw, expected) => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    process.env.MONGO_URI = `mongodb://127.0.0.1:${await closedPort()}/frequency_unit`;
    restore('MONGO_SERVER_SELECTION_TIMEOUT_MS', raw);

    const moduleRef = await Test.createTestingModule({ imports: [MongoModule] }).compile();
    try {
      const connection = moduleRef.get<Connection>(getConnectionToken());
      expect(connection.getClient().options.serverSelectionTimeoutMS).toBe(expected);
    } finally {
      await moduleRef.close();
    }
  });
});
