import {
  ADMIN_HISTORY_LIMIT_DEFAULT,
  ADMIN_SNAPSHOT_PATH,
  ADMIN_TOKEN_HEADER,
  type AdminSnapshot,
} from '@frequency/contracts';

// REST access to the admin snapshot (GET ADMIN_SNAPSHOT_PATH). No DOM, no socket:
// fetch and the clock are injectable so tests run in Node with fakes.

// The part of fetch this module uses. Response satisfies it.
export interface FetchResponseLike {
  readonly status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<FetchResponseLike>;

export type SnapshotResult =
  // receivedAt: client clock (ms) when the response arrived. remainingMs values in the snapshot
  // count down from this moment.
  | { kind: 'ok'; snapshot: AdminSnapshot; receivedAt: number }
  // 404: ADMIN_TOKEN is not set on the server, so the admin API is off.
  | { kind: 'disabled' }
  // 401: token missing or wrong.
  | { kind: 'unauthorized' }
  // 503: the server could not build a snapshot (Redis unavailable).
  | { kind: 'unavailable' }
  // fetch threw, an unexpected status, or a 200 body that is not a snapshot.
  | { kind: 'network'; reason: string };

export interface AdminApiOptions {
  fetch?: FetchLike;
  now?: () => number;
  historyLimit?: number;
}

export function snapshotUrl(historyLimit: number = ADMIN_HISTORY_LIMIT_DEFAULT): string {
  // The server clamps the value; this only keeps the query well-formed.
  const limit = Number.isFinite(historyLimit)
    ? Math.trunc(historyLimit)
    : ADMIN_HISTORY_LIMIT_DEFAULT;
  return `${ADMIN_SNAPSHOT_PATH}?historyLimit=${limit}`;
}

// Minimal shape check: enough that the view model does not crash on an unrelated 200 body
// (for example an HTML page from a misconfigured proxy). Values are not validated further.
export function isAdminSnapshot(body: unknown): body is AdminSnapshot {
  if (typeof body !== 'object' || body === null) return false;
  const value = body as Record<string, unknown>;
  return (
    typeof value.generatedAt === 'string' &&
    typeof value.totals === 'object' &&
    value.totals !== null &&
    Array.isArray(value.frequencies) &&
    typeof value.events === 'object' &&
    value.events !== null &&
    typeof value.history === 'object' &&
    value.history !== null
  );
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

export async function fetchSnapshot(
  token: string,
  options: AdminApiOptions = {},
): Promise<SnapshotResult> {
  const doFetch = options.fetch ?? defaultFetch;
  const now = options.now ?? Date.now;
  let response: FetchResponseLike;
  try {
    response = await doFetch(snapshotUrl(options.historyLimit), {
      headers: { [ADMIN_TOKEN_HEADER]: token },
    });
  } catch (err) {
    return { kind: 'network', reason: err instanceof Error ? err.message : String(err) };
  }
  const receivedAt = now();
  switch (response.status) {
    case 200:
      break;
    case 401:
      return { kind: 'unauthorized' };
    case 404:
      return { kind: 'disabled' };
    case 503:
      return { kind: 'unavailable' };
    default:
      return { kind: 'network', reason: `HTTP ${response.status}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: 'network', reason: 'invalid JSON' };
  }
  if (!isAdminSnapshot(body)) return { kind: 'network', reason: 'unexpected response body' };
  return { kind: 'ok', snapshot: body, receivedAt };
}
