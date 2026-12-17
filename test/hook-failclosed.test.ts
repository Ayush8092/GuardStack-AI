import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanup, write } from './helpers.js';
import { GIT_EXECUTABLE, HOOK_COMMAND, baseFiles, bodyOf, git, guardian, repo, stage } from './git-helpers.js';
after(cleanup);

// M2 re-audit gaps found after test/hook-e2e-guard.test.ts: (1) the guard process dying or crashing must stop the commit, not let it through;
// (2) an UNSTAGED edit of .guardianrc must not loosen the policy applied to the staged commit; (3) `git commit --no-verify` is Git's own
// bypass and is the documented limit of a client-side hook. Every test uses a real `git commit` through the installed hook.

const GIT_IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
function commit(root: string, extra: string[] = [], env: Record<string, string | undefined> = {}) {
  return spawnSync(GIT_EXECUTABLE, [...GIT_IDENTITY, 'commit', '-q', '-m', 'change', ...extra], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND), ...env } as NodeJS.ProcessEnv,
  });
}
const head = (root: string): string => git(root, 'rev-parse', 'HEAD').trim();
const said = (r: { stdout: string; stderr: string }): string => r.stdout + r.stderr;

const BIG = `export const big = "${'x'.repeat(3000)}";\n`;
const limited = (guard: Record<string, unknown> = {}): Record<string, string> => ({ ...baseFiles(), '.guardianrc': JSON.stringify({ maxFileKb: 1, guard }) });

function installWith(root: string, command: string[]): void {
  const r = guardian(root, ['hook', 'install'], { GUARDIAN_HOOK_COMMAND: JSON.stringify(command) });
  assert.equal(r.status, 0, said(r));
}

for (const [name, source] of [
  ['exits with a signal-style status (137, as after an out-of-memory kill)', 'process.exit(137);'],
  ['throws an uncaught exception', "throw new Error('guard exploded');"],
  ['exits with status 2 and prints nothing', 'process.exit(2);'],
] as const) {
  test(`fail closed: when the guard process ${name}, the commit is refused and nothing is committed`, () => {
    const root = repo(baseFiles());
    const stub = path.join(root, '..', `guard-stub-${Math.random().toString(36).slice(2)}.cjs`);
    fs.writeFileSync(stub, source);
    installWith(root, [process.execPath, stub]);
    stage(root, 'src/c.ts', 'export const c = 1;\n');
    const before = head(root);
    const r = commit(root);
    fs.rmSync(stub, { force: true });
    assert.notEqual(r.status, 0, said(r));
    assert.equal(head(root), before, 'no commit was created');
  });
}

test('fail closed: a guard command that was deleted after installation falls back to PATH, and with GUARDIAN_HOOK_REQUIRED the commit is refused', () => {
  const root = repo(baseFiles());
  const stub = path.join(root, '..', `guard-missing-${Math.random().toString(36).slice(2)}.cjs`);
  fs.writeFileSync(stub, 'process.exit(0);');
  installWith(root, [process.execPath, stub]);
  fs.rmSync(stub);
  stage(root, 'src/c.ts', 'export const c = 1;\n');
  const before = head(root);
  // The empty PATH leaves no `guardian` to fall back to, so the hook reports that nothing was checked.
  const required = commit(root, [], { GUARDIAN_HOOK_REQUIRED: '1', PATH: path.dirname(process.execPath) + path.delimiter + '/usr/bin' + path.delimiter + '/bin' });
  assert.notEqual(required.status, 0, said(required));
  assert.match(said(required), /NOT checked/);
  assert.equal(head(root), before);
});

test('staged-only policy: an UNSTAGED .guardianrc that sets guard.partial to "ignore" does not loosen the policy for the staged commit', () => {
  const root = repo(limited());
  guardian(root, ['hook', 'install']);
  stage(root, 'src/big.ts', BIG);
  // The working-tree configuration is loosened after staging, but never staged: the committed (HEAD) configuration decides.
  write(root, '.guardianrc', JSON.stringify({ maxFileKb: 1, guard: { partial: 'ignore' } }));
  const before = head(root);
  const r = commit(root);
  assert.notEqual(r.status, 0, said(r));
  assert.match(said(r), /BLOCKED/);
  assert.equal(head(root), before);
});

test('staged-only policy: an UNSTAGED .guardianrc that raises maxFileKb cannot turn a partial staged analysis into a complete one', () => {
  const root = repo(limited());
  guardian(root, ['hook', 'install']);
  stage(root, 'src/big.ts', BIG);
  write(root, '.guardianrc', JSON.stringify({ maxFileKb: 2048 }));
  const before = head(root);
  const r = commit(root);
  assert.notEqual(r.status, 0, said(r));
  assert.equal(head(root), before);
});

test('documented limit: `git commit --no-verify` skips every client-side hook, including this one; the next normal commit is checked again', () => {
  const root = repo(limited());
  guardian(root, ['hook', 'install']);
  stage(root, 'src/big.ts', BIG);
  const skipped = commit(root, ['--no-verify']);
  assert.equal(skipped.status, 0, said(skipped));
  stage(root, 'src/big2.ts', BIG.replace('big', 'big2'));
  const checked = commit(root);
  assert.notEqual(checked.status, 0, said(checked));
});

test('a duplicate that is in the staged commit is still blocked when it is the only change and bodyOf-style code is large enough', () => {
  const root = repo(baseFiles());
  guardian(root, ['hook', 'install']);
  stage(root, 'src/dup.ts', bodyOf('totalDup'));
  const r = commit(root);
  assert.notEqual(r.status, 0, said(r));
});
