import { EventEmitter } from 'node:events';
import type { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { attachRedisErrorLogging } from './redis.module';

describe('attachRedisErrorLogging', () => {
  function setup() {
    const client = new EventEmitter();
    const logger = { error: jest.fn(), log: jest.fn() };
    attachRedisErrorLogging(client as unknown as Redis, logger as unknown as Logger);
    return { client, logger };
  }

  it('logs the first error once and suppresses repeats while retrying', () => {
    const { client, logger } = setup();

    client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:6379'));
    client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:6379'));
    client.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:6379'));

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('connect ECONNREFUSED 127.0.0.1:6379'),
    );
  });

  it('logs the message only, without a stack trace', () => {
    const { client, logger } = setup();

    client.emit('error', new Error('boom'));

    expect(logger.error.mock.calls[0]).toHaveLength(1);
  });

  it('falls back to the error code when the message is empty', () => {
    const { client, logger } = setup();
    const err = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });

    client.emit('error', err);

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('logs recovery on ready and re-arms for the next outage', () => {
    const { client, logger } = setup();

    client.emit('ready');
    expect(logger.log).not.toHaveBeenCalled();

    client.emit('error', new Error('first outage'));
    client.emit('ready');
    client.emit('error', new Error('second outage'));

    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenLastCalledWith(expect.stringContaining('second outage'));
  });
});
