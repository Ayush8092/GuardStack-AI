import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { applySetup, previewSetup } from '../src/integrations/engine.js';
import { LOCK_DIR, lockDefaults } from '../src/integrations/lock.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';

// If .guardian/integrations.json cannot be saved after client files were written, the files are put back (only while they still hold what
// setup wrote) so the files and the record never disagree. The save failure here is a state lock held by another live process.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m6r-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const opts = (): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: true, instructions: true });

function env(): Env {
  const root = tmp();
  const home = tmp();
  const cli = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  return { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
}

test('a record that cannot be saved puts the written client files back and reports it', () => {
  const e = env();
  const adapter = ADAPTERS['claude-code'];
  const previews = previewSetup(adapter, opts(), e);
  const writes = previews.filter((p) => p.action !== 'refused' && p.action !== 'unchanged' && p.after !== null);
  assert.ok(writes.length >= 1);
  // Another live process holds the state lock.
  const lock = path.join(e.root, '.guardian', LOCK_DIR);
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.ppid, host: os.hostname(), token: 'other', createdAt: Date.now() }));
  const saved = lockDefaults.timeoutMs;
  lockDefaults.timeoutMs = 50;
  let result: ReturnType<typeof applySetup>;
  try {
    result = applySetup(adapter, opts(), e, previews);
  } finally {
    lockDefaults.timeoutMs = saved;
  }
  assert.match(result.stateProblem ?? '', /could not be saved/);
  assert.equal(result.failed, null);
  assert.equal(result.rolledBack?.length, writes.length);
  assert.equal(result.rollbackProblems, undefined);
  for (const p of writes) {
    if (p.before === null) assert.equal(fs.existsSync(p.edit.file), false, `created file removed: ${p.edit.file}`);
    else assert.equal(fs.readFileSync(p.edit.file, 'utf8'), p.before, `restored: ${p.edit.file}`);
  }
  assert.equal(result.applied.filter((p) => p.action !== 'unchanged').length, 0);
  assert.equal(fs.existsSync(path.join(e.root, '.guardian', 'integrations.json')), false, 'no record was written');
  assert.ok(fs.existsSync(lock), 'the other process\'s lock is untouched');
});
