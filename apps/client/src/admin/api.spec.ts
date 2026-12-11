import { ADMIN_SNAPSHOT_PATH, ADMIN_TOKEN_HEADER } from '@frequency/contracts';
import { describe, expect, it, vi } from 'vitest';
import { type FetchLike, fetchSnapshot, isAdminSnapshot, snapshotUrl } from './api';
import { emptySnapshot } from './testing/fixtures';

function respond(status: number, body: unknown = {}): FetchLike {
  return vi.fn<FetchLike>(() => Promise.resolve({ status, json: () => Promise.resolve(body) }));
}

describe('snapshotUrl', () => {
  it('adds historyLimit, defaulting to the contract default', () => {
    expect(snapshotUrl()).toBe(`${ADMIN_SNAPSHOT_PATH}?historyLimit=20`);
    expect(snapshotUrl(50)).toBe(`${ADMIN_SNAPSHOT_PATH}?historyLimit=50`);
    expect(snapshotUrl(7.9)).toBe(`${ADMIN_SNAPSHOT_PATH}?historyLimit=7`);
    expect(snapshotUrl(Number.NaN)).toBe(`${ADMIN_SNAPSHOT_PATH}?historyLimit=20`);
  });
});

describe('fetchSnapshot', () => {
  it('sends the token header to the snapshot path', async () => {
    const fetch = respond(200, emptySnapshot());
    await fetchSnapshot('secret', { fetch, historyLimit: 30 });
    expect(fetch).toHaveBeenCalledWith(`${ADMIN_SNAPSHOT_PATH}?historyLimit=30`, {
      headers: { [ADMIN_TOKEN_HEADER]: 'secret' },
    });
  });

  it('returns the snapshot with the time the response arrived', async () => {
    const snapshot = emptySnapshot();
    const result = await fetchSnapshot('t', { fetch: respond(200, snapshot), now: () => 1234 });
    expect(result).toEqual({ kind: 'ok', snapshot, receivedAt: 1234 });
  });

  it.each([
    [401, 'unauthorized'],
    [404, 'disabled'],
    [503, 'unavailable'],
  ] as const)('maps %i to %s', async (status, kind) => {
    expect(await fetchSnapshot('t', { fetch: respond(status) })).toEqual({ kind });
  });

  it('maps other statuses to network', async () => {
    expect(await fetchSnapshot('t', { fetch: respond(500) })).toEqual({
      kind: 'network',
      reason: 'HTTP 500',
    });
  });

  it('maps a thrown fetch to network', async () => {
    const fetch: FetchLike = () => Promise.reject(new TypeError('Failed to fetch'));
    expect(await fetchSnapshot('t', { fetch })).toEqual({
      kind: 'network',
      reason: 'Failed to fetch',
    });
  });

  it('maps an unparsable 200 body to network', async () => {
    const fetch: FetchLike = () =>
      Promise.resolve({ status: 200, json: () => Promise.reject(new SyntaxError('bad')) });
    expect(await fetchSnapshot('t', { fetch })).toEqual({
      kind: 'network',
      reason: 'invalid JSON',
    });
  });

  it('maps a 200 body that is not a snapshot to network', async () => {
    expect(await fetchSnapshot('t', { fetch: respond(200, { hello: 1 }) })).toEqual({
      kind: 'network',
      reason: 'unexpected response body',
    });
  });
});

describe('isAdminSnapshot', () => {
  it('accepts a snapshot and an empty-server snapshot', () => {
    expect(isAdminSnapshot(emptySnapshot())).toBe(true);
  });

  it.each(['generatedAt', 'totals', 'frequencies', 'events', 'history'])(
    'rejects a body without %s',
    (field) => {
      const body: Record<string, unknown> = { ...emptySnapshot() };
      delete body[field];
      expect(isAdminSnapshot(body)).toBe(false);
    },
  );

  it('rejects non-objects', () => {
    expect(isAdminSnapshot(null)).toBe(false);
    expect(isAdminSnapshot('<html>')).toBe(false);
    expect(isAdminSnapshot({ ...emptySnapshot(), frequencies: {} })).toBe(false);
  });
});
