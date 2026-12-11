import { MaxRetriesPerRequestError } from 'ioredis';

// Messages of the plain Error objects ioredis 6.1.1 rejects commands with when
// Redis cannot be reached (these have no class of their own):
// - built/Command.js: 'Command timed out' (commandTimeout expired).
// - built/utils/index.js CONNECTION_CLOSED_ERROR_MSG: 'Connection is closed.'
//   (client ended, e.g. after quit() at shutdown or retryStrategy giving up).
// redis-errors.spec.ts produces them from a real ioredis client, so an ioredis
// upgrade that changes them fails the tests.
const UNAVAILABLE_MESSAGES = new Set(['Command timed out', 'Connection is closed.']);

// True when err means "Redis is unreachable or did not answer in time" (an
// outage: the right HTTP answer is 503). False for everything else, including
// ReplyError: Redis answered, so the connection works and the failure is in
// the command or the data (a bug: 500).
//
// - MaxRetriesPerRequestError: the offline/pending queue was flushed after
//   maxRetriesPerRequest failed reconnect attempts (Redis down, refused).
// - 'Command timed out': commandTimeout expired (Redis down late in an
//   outage, or hung).
// - 'Connection is closed.': the client is closed.
// Connection errors such as ECONNREFUSED are only emitted as 'error' events;
// commands never reject with them.
export function isRedisUnavailableError(err: unknown): boolean {
  if (err instanceof MaxRetriesPerRequestError) return true;
  return err instanceof Error && err.constructor === Error && UNAVAILABLE_MESSAGES.has(err.message);
}
