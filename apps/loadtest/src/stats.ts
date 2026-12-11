// Percentiles, checks and result output (console table + results/<scenario>-<time>.json).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdminSnapshot } from '@frequency/contracts';
import { ADMIN_TOKEN, BASE_URL, now, RESULTS_DIR } from './harness.ts';

export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] ?? null;
}

export function summary(xs: number[]) {
  return {
    n: xs.length,
    p50: percentile(xs, 50),
    p95: percentile(xs, 95),
    p99: percentile(xs, 99),
    max: xs.length ? Math.max(...xs) : null,
  };
}

export interface Check {
  name: string;
  ok: boolean;
  // true = recorded only (not a pass/fail criterion).
  observed?: boolean;
  detail: unknown;
}

export class Report {
  readonly checks: Check[] = [];
  readonly metrics: Record<string, unknown> = {};
  readonly startedAt = new Date();

  readonly scenario: string;

  constructor(scenario: string) {
    this.scenario = scenario;
  }

  check(name: string, ok: boolean, detail: unknown = ''): void {
    this.checks.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${short(detail)}`);
  }

  observe(name: string, detail: unknown): void {
    this.checks.push({ name, ok: true, observed: true, detail });
    console.log(`OBS  ${name} ${short(detail)}`);
  }

  metric(key: string, value: unknown): void {
    this.metrics[key] = value;
  }

  get passed(): boolean {
    return this.checks.every((c) => c.ok);
  }

  finish(): string {
    const stamp = this.startedAt.toISOString().replace(/[:.]/g, '-');
    const file = join(RESULTS_DIR, `${this.scenario}-${stamp}.json`);
    writeFileSync(
      file,
      JSON.stringify(
        {
          scenario: this.scenario,
          startedAt: this.startedAt.toISOString(),
          finishedAt: new Date().toISOString(),
          passed: this.passed,
          checks: this.checks,
          metrics: this.metrics,
        },
        null,
        2,
      ),
    );
    console.log(`\n==== ${this.scenario}: ${this.passed ? 'PASS' : 'FAIL'} ====`);
    console.table(
      this.checks.map((c) => ({
        result: c.observed ? 'OBS' : c.ok ? 'PASS' : 'FAIL',
        check: c.name,
        detail: short(c.detail, 110),
      })),
    );
    if (Object.keys(this.metrics).length) {
      console.log('metrics:');
      for (const [k, v] of Object.entries(this.metrics)) console.log(`  ${k}: ${short(v, 300)}`);
    }
    console.log(`result file: ${file}`);
    return file;
  }
}

function short(detail: unknown, max = 400): string {
  const s = typeof detail === 'string' ? detail : JSON.stringify(detail);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export interface SnapshotResult {
  ms: number;
  status: number;
  body: AdminSnapshot | null;
  text: string;
}

// GET /api/admin/snapshot with the loadtest token; its response time is also the
// outside proxy for the server's event loop delay.
export async function adminSnapshot(timeoutMs = 15_000): Promise<SnapshotResult> {
  const t = now();
  try {
    const res = await fetch(`${BASE_URL}/api/admin/snapshot`, {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const body = res.status === 200 ? (JSON.parse(text) as AdminSnapshot) : null;
    return { ms: now() - t, status: res.status, body, text: text.slice(0, 300) };
  } catch (err) {
    return { ms: now() - t, status: 0, body: null, text: String(err) };
  }
}

// Load generator CPU use (this process) over a run: if it nears 100 % of one core,
// latency numbers measure the generator, not the server.
export function generatorCpu() {
  const start = process.cpuUsage();
  const t = now();
  return () => {
    const used = process.cpuUsage(start);
    const wall = Math.max(1, now() - t);
    return Math.round(((used.user + used.system) / 1000 / wall) * 100);
  };
}
