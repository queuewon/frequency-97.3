// Optional overrides for the admin module, mainly for tests. Nest registers no
// provider for ADMIN_OPTIONS, so production uses the defaults below.
export interface AdminOptions {
  // Expected x-admin-token value. Default: process.env.ADMIN_TOKEN, read once
  // when the guard is constructed (never per request). Missing or '' turns the
  // admin API off (404).
  token?: string;
  // Clock for remainingMs and generatedAt. Default: () => new Date().
  now?: () => Date;
  // How long the history (Mongo) read may take before it is reported as
  // TIMEOUT. Default: ADMIN_HISTORY_TIMEOUT_MS.
  historyTimeoutMs?: number;
}
export const ADMIN_OPTIONS = Symbol('ADMIN_OPTIONS');

// Mongo stalls for ~30 s (server selection) when it is down; the admin screen
// must stay responsive, so the history read is cut off well before the
// 2 s poll interval.
export const ADMIN_HISTORY_TIMEOUT_MS = 1_500;
