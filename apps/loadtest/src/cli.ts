// Chaos/load CLI. Usage (from the repo root, after `pnpm infra:up` and `pnpm build`):
//   pnpm --filter @frequency/loadtest start <scenario> [--n N] [--outage-ms MS]
// Scenarios: c1 kill-redis, c2 kill-mongo, c3 kill-server, c4 flaky-network,
//            l1 connect-n (--n 100,500,1000), l2 tune-storm, l3 story-burst,
//            l4 duplicate-story, l5 anomaly-fanout, l6 find-limit (--n start,step,max).
// Runs a server on PORT 3999 against Redis db 15 / Mongo frequency_itest only, prints a
// table and writes apps/loadtest/results/<scenario>-<time>.json.
import { c1KillRedis, c2KillMongo, c3KillServer, c4FlakyNetwork } from './scenarios/chaos.ts';
import {
  l1ConnectN,
  l2TuneStorm,
  l3StoryBurst,
  l4DuplicateStory,
  l5AnomalyFanout,
  l6FindLimit,
} from './scenarios/load.ts';
import { closeStores, compose, killServer, log, resetStores, waitStoresUp } from './harness.ts';
import type { Report } from './stats.ts';

const args = process.argv.slice(2);
const name = args[0] ?? '';
const flag = (key: string) => {
  const i = args.indexOf(key);
  return i === -1 ? undefined : args[i + 1];
};
const nums = (v: string | undefined) => v?.split(',').map(Number).filter(Number.isFinite);
const outageMs = Number(flag('--outage-ms') ?? 20_000);

const scenarios: Record<string, () => Promise<Report>> = {
  'kill-redis': () => c1KillRedis({ outageMs }),
  'kill-mongo': () => c2KillMongo({ outageMs }),
  'kill-server': () => c3KillServer(),
  'flaky-network': () => c4FlakyNetwork(Number(flag('--duration-ms') ?? 60_000)),
  'connect-n': () => l1ConnectN(nums(flag('--n')) ?? [100, 500, 1000]),
  'tune-storm': () => l2TuneStorm(nums(flag('--n'))?.[0] ?? 50),
  'story-burst': () => l3StoryBurst(nums(flag('--n'))?.[0] ?? 100),
  'duplicate-story': () => l4DuplicateStory(nums(flag('--n'))?.[0] ?? 20),
  'anomaly-fanout': () => l5AnomalyFanout(nums(flag('--n'))?.[0] ?? 100),
  'find-limit': () => {
    const [start, step, max] = nums(flag('--n')) ?? [];
    return l6FindLimit(start ?? 1000, step ?? 500, max ?? 3000);
  },
};
const aliases: Record<string, string> = {
  c1: 'kill-redis',
  c2: 'kill-mongo',
  c3: 'kill-server',
  c4: 'flaky-network',
  l1: 'connect-n',
  l2: 'tune-storm',
  l3: 'story-burst',
  l4: 'duplicate-story',
  l5: 'anomaly-fanout',
  l6: 'find-limit',
};

const run = scenarios[aliases[name] ?? name];
if (!run) {
  console.error(
    `unknown scenario "${name}". One of: ${Object.keys(scenarios).join(', ')} (or c1-c4, l1-l6)`,
  );
  process.exit(2);
}

let passed = false;
try {
  const report = await run();
  report.finish();
  passed = report.passed;
} catch (err) {
  console.error(
    `scenario failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
} finally {
  await killServer();
  // A scenario that stopped a container always started it again; make sure both answer.
  try {
    compose('start', 'redis', 'mongo');
    await waitStoresUp();
    await resetStores();
  } catch (err) {
    log(`cleanup: ${String(err)}`);
  }
  await closeStores();
}
process.exit(passed ? 0 : 1);
