import fs from 'node:fs';
import path from 'node:path';
import { ADAPTERS } from '../../src/integrations/adapters/index.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup } from '../../src/integrations/engine.js';
import { sleepSync } from '../../src/integrations/lock.js';
import type { ClientId, Env, SetupOptions } from '../../src/integrations/types.js';

// Child process for test/m6-client-file-concurrency.test.ts. It runs ONE setup or removal through the real engine. Options arrive as JSON in
// GUARDIAN_WORKER. Barrier files (all inside `sync`) let the parent hold this process at exact points, with no timing involved:
//   <sync>/<name>.started   written before the preview
//   <sync>/<name>.previewed written after the preview was made and before the operation asks for its locks
//   <sync>/<name>.locked    written when every client-file lock is held (the engine's afterLocked seam)
//   the process then waits (bounded) for <sync>/<name>.go before it goes on, if `hold` is true.
// The result is printed as one JSON line.

type Job = { name: string; op: 'setup' | 'remove'; client: ClientId; root: string; home: string; sync: string; hold?: boolean; lockTimeoutMs?: number; waitForPreviewGo?: boolean; scope?: 'user' | 'project' };
const job = JSON.parse(process.env.GUARDIAN_WORKER ?? '{}') as Job;
const mark = (suffix: string): void => fs.writeFileSync(path.join(job.sync, `${job.name}.${suffix}`), String(process.pid));
const waitFor = (suffix: string, maxMs = 30_000): void => {
  const file = path.join(job.sync, `${job.name}.${suffix}`);
  const end = Date.now() + maxMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw new Error(`worker ${job.name}: timed out waiting for ${suffix}`);
    sleepSync(5);
  }
};

const cli = path.join(job.root, 'bin', 'cli.js');
const env: Env = { platform: process.platform, home: job.home, root: job.root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
const adapter = ADAPTERS[job.client];
const options: SetupOptions = { scope: job.scope ?? 'project', mode: 'automatic', launcher: 'path', mcp: true, instructions: true };
const hooks = {
  fileLock: job.lockTimeoutMs ? { timeoutMs: job.lockTimeoutMs } : undefined,
  afterLocked: () => {
    mark('locked');
    if (job.hold) waitFor('go');
  },
};

mark('started');
if (job.op === 'setup') {
  const previews = previewSetup(adapter, options, env);
  mark('previewed');
  if (job.waitForPreviewGo) waitFor('previewgo');
  const result = applySetup(adapter, options, env, previews, hooks);
  console.log(JSON.stringify({ blocked: result.blocked ?? null, failed: result.failed?.problem ?? null, stateProblem: result.stateProblem ?? null, applied: result.applied.map((p) => `${p.edit.kind}:${p.action}`), rolledBack: (result.rolledBack ?? []).map((p) => p.edit.kind) }));
} else {
  const items = previewRemoval(adapter, env);
  mark('previewed');
  if (job.waitForPreviewGo) waitFor('previewgo');
  const result = applyRemoval(adapter, env, items, hooks);
  console.log(JSON.stringify({ blocked: result.blocked ?? null, failed: result.failed?.problem ?? null, stateProblem: result.stateProblem ?? null, done: result.done.map((i) => `${i.edit.kind}`), previewActions: items.map((i) => `${i.edit.kind}:${i.action}`) }));
}
