import type { Redis } from 'ioredis';
import {
  PURGE_SCAN_COUNT,
  PURGE_TIMEOUT_MS,
  RadioStartupCleanup,
  purgeRadioKeys,
} from './radio.cleanup';

// Minimal SCAN/UNLINK fake over an in-memory keyspace. Like real Redis, it
// walks the keyspace in fixed-size slots (ignoring COUNT), applies MATCH after
// slicing (so a page can be empty while the cursor is not '0'), and returns
// cursor '0' when the walk is complete.
function fakeRedis(keys: string[], pageSize = 2) {
  const keyspace = new Set(keys);
  const order = [...keys];
  const scan = jest.fn((cursor: string, _match: 'MATCH', pattern: string) => {
    const start = Number(cursor);
    const slice = order.slice(start, start + pageSize).filter((k) => keyspace.has(k));
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
    const matched = slice.filter((k) => k.startsWith(prefix));
    const end = start + pageSize;
    return Promise.resolve<[string, string[]]>([end >= order.length ? '0' : String(end), matched]);
  });
  const unlink = jest.fn((...toRemove: string[]) =>
    Promise.resolve(toRemove.filter((k) => keyspace.delete(k)).length),
  );
  const redis = { scan, unlink } as unknown as Redis;
  return { redis, keyspace, scan, unlink };
}

const KEYS = [
  'radio:socket:a',
  'story:queue:97.3',
  'radio:listeners:97.3',
  'radio:socket:b',
  'other:radio:socket:x',
  'radio:socket:c',
  'radio:listeners:108.0',
];

describe('purgeRadioKeys', () => {
  it('removes every radio:socket:* and radio:listeners:* key and nothing else', async () => {
    const { redis, keyspace } = fakeRedis(KEYS);

    await expect(purgeRadioKeys(redis)).resolves.toBe(5);

    expect([...keyspace]).toEqual(['story:queue:97.3', 'other:radio:socket:x']);
  });

  it('follows the SCAN cursor until it returns 0, once per pattern', async () => {
    const { redis, scan } = fakeRedis(KEYS, 2);

    await purgeRadioKeys(redis);

    // 7 keys in slots of 2 -> cursors 0, 2, 4, 6 for each of the two patterns.
    const calls = scan.mock.calls.map(([cursor, , pattern]) => [pattern, cursor]);
    expect(calls).toEqual([
      ['radio:socket:*', '0'],
      ['radio:socket:*', '2'],
      ['radio:socket:*', '4'],
      ['radio:socket:*', '6'],
      ['radio:listeners:*', '0'],
      ['radio:listeners:*', '2'],
      ['radio:listeners:*', '4'],
      ['radio:listeners:*', '6'],
    ]);
    for (const call of scan.mock.calls) {
      expect(call).toEqual([
        expect.any(String),
        'MATCH',
        expect.any(String),
        'COUNT',
        PURGE_SCAN_COUNT,
      ]);
    }
  });

  it('UNLINKs each non-empty page in one call and skips empty pages', async () => {
    const { redis, unlink } = fakeRedis(KEYS, 2);

    await purgeRadioKeys(redis);

    expect(unlink.mock.calls).toEqual([
      ['radio:socket:a'],
      ['radio:socket:b'],
      ['radio:socket:c'],
      ['radio:listeners:97.3'],
      ['radio:listeners:108.0'],
    ]);
  });

  it('batches several keys of one page into a single UNLINK', async () => {
    const { redis, unlink } = fakeRedis(['radio:socket:1', 'radio:socket:2', 'radio:socket:3'], 10);

    await expect(purgeRadioKeys(redis)).resolves.toBe(3);

    expect(unlink).toHaveBeenCalledTimes(1);
    expect(unlink).toHaveBeenCalledWith('radio:socket:1', 'radio:socket:2', 'radio:socket:3');
  });

  it('never calls UNLINK when there are no radio keys', async () => {
    const { redis, unlink, keyspace } = fakeRedis(['story:queue:97.3']);

    await expect(purgeRadioKeys(redis)).resolves.toBe(0);

    expect(unlink).not.toHaveBeenCalled();
    expect(keyspace.has('story:queue:97.3')).toBe(true);
  });

  it('propagates Redis errors', async () => {
    const { redis, scan } = fakeRedis(KEYS);
    scan.mockRejectedValueOnce(new Error('down'));

    await expect(purgeRadioKeys(redis)).rejects.toThrow('down');
  });
});

describe('RadioStartupCleanup', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('purges stale radio keys on bootstrap', async () => {
    const { redis, keyspace } = fakeRedis(KEYS);

    await new RadioStartupCleanup(redis).onApplicationBootstrap();

    expect([...keyspace]).toEqual(['story:queue:97.3', 'other:radio:socket:x']);
  });

  it('fails the bootstrap when Redis errors', async () => {
    const { redis, scan } = fakeRedis(KEYS);
    scan.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await expect(new RadioStartupCleanup(redis).onApplicationBootstrap()).rejects.toThrow(
      'ECONNREFUSED',
    );
  });

  it('fails the bootstrap when Redis does not answer in time', async () => {
    jest.useFakeTimers();
    const { redis, scan } = fakeRedis(KEYS);
    scan.mockReturnValue(new Promise<[string, string[]]>(() => {}));

    const boot = new RadioStartupCleanup(redis).onApplicationBootstrap();
    const assertion = expect(boot).rejects.toThrow(/did not finish within/);
    await jest.advanceTimersByTimeAsync(PURGE_TIMEOUT_MS);

    await assertion;
  });
});
