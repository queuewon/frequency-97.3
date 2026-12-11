// Admin page entry (admin.html). Wiring only: token (sessionStorage) → poller (REST
// GET /api/admin/snapshot every 2 s) → view model → renderer. It opens no socket and does not
// use the radio store (src/store).
import '../ui/style.css';
import './admin.css';
import type { AdminSnapshot } from '@frequency/contracts';
import { fetchSnapshot, type SnapshotResult } from './api';
import { createPoller, type PollStatus } from './poller';
import { createAdminScreen } from './render';
import { buildAdminView, DISABLED_TEXT, failureBanner, UNAUTHORIZED_TEXT } from './view-model';

// One key; the token lives only for this tab.
const TOKEN_STORAGE_KEY = 'frequency.adminToken';
// Countdowns are redrawn locally at this rate, without a new request.
const REDRAW_INTERVAL_MS = 1_000;

function readToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeToken(token: string | null): void {
  try {
    if (token === null) sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    else sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Storage unavailable (e.g. disabled): the token just is not remembered.
  }
}

const root = document.getElementById('admin');
if (!root) throw new Error('#admin not found');

let token = '';
let last: { snapshot: AdminSnapshot; receivedAt: number } | null = null;
let failures = 0;

const adminScreen = createAdminScreen({
  onSubmitToken: (value) => connect(value),
  onClearToken: () => {
    writeToken(null);
    reset();
    adminScreen.showTokenForm(null, '');
  },
});
root.replaceChildren(adminScreen.element);

const poller = createPoller({
  load: () => fetchSnapshot(token),
  onResult: handleResult,
});

function draw(): void {
  adminScreen.update(
    last ? buildAdminView(last.snapshot, last.receivedAt, Date.now(), failures) : null,
  );
}

function reset(): void {
  poller.stop();
  last = null;
  failures = 0;
  adminScreen.setNotice(null);
  draw();
}

function connect(value: string): void {
  reset();
  token = value;
  writeToken(value);
  adminScreen.showDashboard();
  poller.start();
}

function handleResult(result: SnapshotResult, status: PollStatus): void {
  failures = status.consecutiveFailures;
  switch (result.kind) {
    case 'ok':
      last = { snapshot: result.snapshot, receivedAt: result.receivedAt };
      adminScreen.setNotice(null);
      break;
    case 'unauthorized':
      // A wrong token is not kept, so a reload does not retry it.
      writeToken(null);
      reset();
      adminScreen.showTokenForm(UNAUTHORIZED_TEXT, '');
      return;
    case 'disabled':
      // The token may be right; the server just has the admin API turned off.
      reset();
      adminScreen.showTokenForm(DISABLED_TEXT, token);
      return;
    default:
      // 503 / network: keep the last data on adminScreen, warn above it, keep polling.
      adminScreen.setNotice(failureBanner(result));
  }
  draw();
}

setInterval(draw, REDRAW_INTERVAL_MS);

const stored = readToken();
if (stored) connect(stored);
else adminScreen.showTokenForm(null);
