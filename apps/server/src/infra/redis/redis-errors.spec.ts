import { MaxRetriesPerRequestError } from 'ioredis';
import { isRedisUnavailableError } from './redis-errors';

// The real ioredis errors are produced in redis.options.spec.ts; this covers
// the classification of values that must not be taken for an outage.
describe('isRedisUnavailableError', () => {
  it.each([
    ['MaxRetriesPerRequestError', new MaxRetriesPerRequestError(1)],
    ['commandTimeout expiry', new Error('Command timed out')],
    ['closed client', new Error('Connection is closed.')],
  ])('true for %s', (_label, err) => {
    expect(isRedisUnavailableError(err)).toBe(true);
  });

  class OtherError extends Error {}

  it.each([
    ['a TypeError (bug)', new TypeError("Cannot read properties of undefined (reading 'x')")],
    ['a plain error with another message', new Error('boom')],
    ['a connection message ioredis only emits as an event', new Error('connect ECONNREFUSED')],
    ['another class with the same message', new OtherError('Command timed out')],
    ['a non-Error value', 'Command timed out'],
    ['undefined', undefined],
  ])('false for %s', (_label, err) => {
    expect(isRedisUnavailableError(err)).toBe(false);
  });
});
