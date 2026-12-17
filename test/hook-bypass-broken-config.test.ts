import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanup, write } from './helpers.js';
import { GIT_EXECUTABLE, HOOK_COMMAND, baseFiles, bodyOf, guardian, repo, stage } from './git-helpers.js';

after(cleanup);

// Regression: the bypass used to call createContext(), which loads .guardianrc. With an invalid configuration the hook stopped the commit,
// printed "To commit anyway: GUARDIAN_BYPASS=...", and that way out failed with the same configuration error (nothing was logged).

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const commit = (root: string, env: Record<string, string> = {}) =>
  spawnSync(GIT_EXECUTABLE, [...IDENTITY, 'commit', '-q', '-m', 'change'], { cwd: root, encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND), ...env } as NodeJS.ProcessEnv });
const said = (r: { stdout: string; stderr: string }): string => r.stdout + r.stderr;

test('with an invalid .guardianrc the commit is stopped, and the documented bypass still works, is logged, and creates no state directory', () => {
  const root = repo(baseFiles());
  assert.equal(guardian(root, ['hook', 'install']).status, 0);
  write(root, '.guardianrc', '{ this is not json');
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const head = (): string => spawnSync(GIT_EXECUTABLE, ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const before = head();

  const stopped = commit(root);
  assert.notEqual(stopped.status, 0, 'an unchecked commit is stopped');
  assert.match(said(stopped), /not valid JSON/);
  assert.match(said(stopped), /GUARDIAN_BYPASS/, 'the way out is stated');
  assert.equal(head(), before);

  const bypassed = commit(root, { GUARDIAN_BYPASS: 'config is broken, fixing next' });
  assert.equal(bypassed.status, 0, said(bypassed));
  assert.match(said(bypassed), /BYPASSED/);
  assert.notEqual(head(), before, 'the commit was made');
  const log = fs.readFileSync(path.join(root, '.git', 'guardian-bypass.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1);
  assert.equal((JSON.parse(log[0]) as { reason: string }).reason, 'config is broken, fixing next');
  assert.equal(fs.existsSync(path.join(root, '.guardian')), false, 'the bypass opened no state database');
});

test('a bypass reason that is not a reason still does not skip the guard when the configuration is invalid', () => {
  const root = repo(baseFiles());
  guardian(root, ['hook', 'install']);
  write(root, '.guardianrc', '{ nope');
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const r = commit(root, { GUARDIAN_BYPASS: '0' });
  assert.notEqual(r.status, 0, said(r));
  assert.equal(fs.existsSync(path.join(root, '.git', 'guardian-bypass.log')), false);
});
