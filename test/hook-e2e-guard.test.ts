import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanup, write } from './helpers.js';
import { HOOK_COMMAND, baseFiles, bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';

after(cleanup);

// M2 hook-level verification. Every test here installs the real pre-commit hook and runs a real `git commit`; the guard is judged by
// what Git actually does (commit refused or created), not by calling the validation functions. The guard command is this checkout's CLI.

const GIT_IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
function commit(root: string, extra: string[] = [], env: Record<string, string | undefined> = {}) {
  return spawnSync('git', [...GIT_IDENTITY, 'commit', '-q', '-m', 'change', ...extra], { cwd: root, encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND), ...env } as NodeJS.ProcessEnv });
}
const head = (root: string): string => git(root, 'rev-parse', 'HEAD').trim();
const install = (root: string): void => {
  const r = guardian(root, ['hook', 'install']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
};
const said = (r: { stdout: string; stderr: string }): string => r.stdout + r.stderr;

const BIG = `export const big = "${'x'.repeat(3000)}";\n`;
// maxFileKb: 1 makes the 3 KB staged file "not analysed", which is what makes a staged analysis partial.
const limited = (guard: Record<string, unknown> = {}): Record<string, string> => ({ ...baseFiles(), '.guardianrc': JSON.stringify({ maxFileKb: 1, guard }) });

// ---- partial analysis ------------------------------------------------------------------------------------------------------------

test('installed hook, default policy: a commit whose staged analysis is partial is refused and nothing is committed', () => {
  const root = repo(limited());
  install(root);
  stage(root, 'src/big.ts', BIG);
  const before = head(root);
  const r = commit(root);
  assert.notEqual(r.status, 0, said(r));
  assert.match(said(r), /BLOCKED/);
  assert.match(said(r), /guard\.partial is "block"/);
  assert.match(said(r), /larger than maxFileKb/, 'the reason for the partial analysis is named');
  assert.match(said(r), /GUARDIAN_BYPASS/, 'the way out is stated');
  assert.equal(head(root), before, 'no commit was created');
  assert.match(git(root, 'status', '--porcelain'), /A\s+src\/big\.ts/, 'the staged file is still staged');
});

test('installed hook: the same repository commits normally when the analysis is complete (the partial block is caused by the partial analysis)', () => {
  const root = repo(limited());
  install(root);
  stage(root, 'src/c.ts', unrelated('shout'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  const before = head(root);
  const r = commit(root);
  assert.equal(r.status, 0, said(r));
  assert.notEqual(head(root), before);
});

test('installed hook: a commit that is partial AND adds a duplicate reports both reasons', () => {
  const root = repo(limited());
  install(root);
  stage(root, 'src/big.ts', BIG);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const r = commit(root);
  assert.notEqual(r.status, 0);
  assert.match(said(r), /guard\.partial is "block"/);
  assert.match(said(r), /duplicate/i);
});

test('installed hook, explicit opt-outs: guard.partial "warn" lets the commit through and says the result is provisional; "ignore" lets it through quietly', () => {
  const warnRepo = repo(limited({ partial: 'warn' }));
  install(warnRepo);
  stage(warnRepo, 'src/big.ts', BIG);
  const warned = commit(warnRepo);
  assert.equal(warned.status, 0, said(warned));
  assert.match(said(warned), /The analysis is partial/);
  assert.match(said(warned), /larger than maxFileKb/);

  const quietRepo = repo(limited({ partial: 'ignore' }));
  install(quietRepo);
  stage(quietRepo, 'src/big.ts', BIG);
  const before = head(quietRepo);
  const ignored = commit(quietRepo);
  assert.equal(ignored.status, 0, said(ignored));
  assert.notEqual(head(quietRepo), before);
  assert.doesNotMatch(said(ignored), /The analysis is partial/);
});

test('the opt-outs are the same through the CLI and through the installed hook (exit code and verdict agree)', () => {
  for (const [mode, exit] of [['block', 1], ['warn', 0], ['ignore', 0]] as const) {
    const cliRepo = repo(limited({ partial: mode }));
    stage(cliRepo, 'src/big.ts', BIG);
    const cli = guardian(cliRepo, ['guard', '--staged']);
    assert.equal(cli.status, exit, `${mode}: CLI ${said(cli)}`);

    const hookRepo = repo(limited({ partial: mode }));
    install(hookRepo);
    stage(hookRepo, 'src/big.ts', BIG);
    const viaHook = commit(hookRepo);
    assert.equal(viaHook.status === 0 ? 0 : 1, exit, `${mode}: hook ${said(viaHook)}`);
  }
});

test('a commit cannot loosen guard.partial for itself: the opt-out must already be in the committed configuration', () => {
  const root = repo(limited());
  install(root);
  stage(root, 'src/big.ts', BIG);
  stage(root, '.guardianrc', JSON.stringify({ maxFileKb: 1, guard: { partial: 'ignore' } }));
  const before = head(root);
  const r = commit(root);
  assert.notEqual(r.status, 0, said(r));
  assert.match(said(r), /BLOCKED/);
  assert.equal(head(root), before);
});

// ---- policy weakening ------------------------------------------------------------------------------------------------------------

const weakenings: [string, Record<string, unknown>][] = [
  ['an exception for the duplicate rule', { exceptions: [{ rule: 'duplicate-body', path: 'src/**' }] }],
  ['the duplicate rule turned off', { rules: { 'duplicate-body': 'off' } }],
  ['the blocking severity set to never', { guard: { block: { severity: 'never' } } }],
  ['a lower per-rule severity', { rules: { 'duplicate-body': 'low' } }],
];

for (const [label, loosened] of weakenings) {
  test(`installed hook: a staged duplicate cannot be committed together with ${label}`, () => {
    const root = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ guard: {} }) });
    install(root);
    stage(root, 'src/b.ts', bodyOf('totalB'));
    stage(root, '.guardianrc', JSON.stringify(loosened));
    const before = head(root);
    const r = commit(root);
    assert.notEqual(r.status, 0, said(r));
    assert.match(said(r), /BLOCKED/);
    assert.equal(head(root), before, 'the weakened configuration was not committed');
    assert.equal(git(root, 'show', 'HEAD:.guardianrc').trim(), JSON.stringify({ guard: {} }));
  });
}

test('installed hook: weakening the configuration alone (no new finding) is still refused, and commit -a cannot sneak it in', () => {
  const root = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ guard: {} }) });
  install(root);
  write(root, '.guardianrc', JSON.stringify({ rules: { 'duplicate-body': 'off' } }));
  const viaAll = commit(root, ['-a']);
  assert.notEqual(viaAll.status, 0, said(viaAll));
  assert.match(said(viaAll), /weakens the validation/);

  stage(root, '.guardianrc', JSON.stringify({ rules: { 'duplicate-body': 'off' } }));
  const staged = commit(root);
  assert.notEqual(staged.status, 0, said(staged));
  assert.match(said(staged), /weakens the validation/);
});

test('installed hook: configWeakening "warn" in the committed configuration is the explicit opt-out; the weakening is then reported but allowed', () => {
  const root = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ guard: { configWeakening: 'warn' } }) });
  install(root);
  stage(root, '.guardianrc', JSON.stringify({ guard: { configWeakening: 'warn' }, rules: { 'duplicate-body': 'off' } }));
  const r = commit(root);
  assert.equal(r.status, 0, said(r));
  assert.match(said(r), /weakens the validation/);
});

test('installed hook: tightening the policy in a commit is accepted', () => {
  const root = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ guard: {} }) });
  install(root);
  stage(root, '.guardianrc', JSON.stringify({ guard: { block: { severity: 'medium' } } }));
  const r = commit(root);
  assert.equal(r.status, 0, said(r));
});

// ---- the index, not the working tree ---------------------------------------------------------------------------------------------

test('installed hook: the staged content decides, even when the working tree was changed afterwards in either direction', () => {
  const root = repo(baseFiles());
  install(root);
  // Staged duplicate, then the working copy is "fixed": the index still holds the duplicate, so the commit is refused.
  stage(root, 'src/b.ts', bodyOf('totalB'));
  write(root, 'src/b.ts', unrelated('shout'));
  const before = head(root);
  const refused = commit(root);
  assert.notEqual(refused.status, 0, said(refused));
  assert.equal(head(root), before);

  // Staged clean, then the working copy gains a duplicate: the unstaged edit is not part of the commit and cannot block it.
  git(root, 'reset', '-q', '--', 'src/b.ts');
  fs.rmSync(path.join(root, 'src', 'b.ts'));
  stage(root, 'src/c.ts', unrelated('other'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { other } from './c';\nconsole.log(totalA([1]), other('x'));\n");
  write(root, 'src/d.ts', bodyOf('totalD'));
  write(root, 'src/c.ts', bodyOf('totalC'));
  const accepted = commit(root);
  assert.equal(accepted.status, 0, said(accepted));
  assert.equal(git(root, 'show', 'HEAD:src/c.ts'), unrelated('other'), 'the committed content is the staged content');
});

// ---- external configuration limit through the hook ------------------------------------------------------------------------------

const externalChain = (count: number): string => {
  const pad = (i: number): string => String(i).padStart(3, '0');
  const files: Record<string, string> = { 'src/a.ts': bodyOf('totalA') };
  for (let i = 0; i < count; i++) files[`pkgs/p${pad(i)}/tsconfig.json`] = `{ "extends": "cfg${pad(i)}/tsconfig.json" }\n`;
  const root = repo(files);
  for (let i = 0; i < count; i++) write(root, `node_modules/cfg${pad(i)}/tsconfig.json`, `{ "compilerOptions": { "noUnusedLocals": ${i % 2 === 0} } }\n`);
  return root;
};

for (const [count, refused] of [[63, 0], [64, 0], [65, 1], [70, 6]] as const) {
  test(`installed hook: ${count} installed configuration files -> ${refused === 0 ? 'the commit is allowed' : `${refused} refused, the commit is blocked and the refusal is named`}`, () => {
    const root = externalChain(count);
    install(root);
    stage(root, 'src/c.ts', unrelated('shout'));
    stage(root, 'src/main.ts', "import { shout } from './c';\nconsole.log(shout('x'));\n");
    const before = head(root);
    const r = commit(root);
    if (refused === 0) {
      assert.equal(r.status, 0, said(r));
      assert.notEqual(head(root), before);
    } else {
      assert.notEqual(r.status, 0, said(r));
      assert.match(said(r), /beyond the limit of 64 were refused/);
      assert.match(said(r), new RegExp(`${refused} external configuration file`));
      assert.equal(head(root), before);
    }
  });
}

test('external configuration limit: the refused files never influence the findings (70 files, refused ones removed, gives the same introduced findings)', () => {
  const findingKeys = (r: { stdout: string }): string[] => (JSON.parse(r.stdout) as { findings: { key: string }[] }).findings.map((f) => f.key).sort();
  const over = externalChain(70);
  stage(over, 'src/b.ts', bodyOf('totalB'));
  const withRefusals = guardian(over, ['guard', '--staged', '--json']);
  const overJson = JSON.parse(withRefusals.stdout) as { partial: boolean; blocked: boolean; partialReasons: string[] };
  assert.equal(overJson.partial, true);
  assert.ok(overJson.partialReasons.some((x) => /6 external configuration file\(s\)/.test(x)), JSON.stringify(overJson.partialReasons));

  // The same chain with exactly the six refused files (the ones past the 64th, in sorted order) missing from the installed tree.
  const trimmed = externalChain(70);
  for (let i = 64; i < 70; i++) fs.rmSync(path.join(trimmed, 'node_modules', `cfg${String(i).padStart(3, '0')}`), { recursive: true, force: true });
  stage(trimmed, 'src/b.ts', bodyOf('totalB'));
  const without = guardian(trimmed, ['guard', '--staged', '--json']);
  assert.ok(findingKeys(withRefusals).length > 0 && findingKeys(withRefusals).some((k) => k.startsWith('duplicate-body')), 'the new duplicate is found next to the refusals');
  assert.deepEqual(findingKeys(withRefusals), findingKeys(without), 'the findings are identical with and without the refused files');
});

// ---- failure recovery ------------------------------------------------------------------------------------------------------------

test('recovery: after a refused commit the repository is exactly as it was and the fixed commit goes through', () => {
  const root = repo(limited());
  install(root);
  stage(root, 'src/big.ts', BIG);
  const refused = commit(root);
  assert.notEqual(refused.status, 0);
  assert.equal(fs.readdirSync(path.join(root, '.git')).filter((f) => /index\.lock$/.test(f)).length, 0, 'no stale index lock is left behind');
  git(root, 'reset', '-q', '--', 'src/big.ts');
  fs.rmSync(path.join(root, 'src', 'big.ts'));
  stage(root, 'src/c.ts', unrelated('shout'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  const ok = commit(root);
  assert.equal(ok.status, 0, said(ok));
});

// ---- hook integrity re-audit (only the cases the existing hook.test.ts / hook-worktree.test.ts do not already cover) ----------------

const posix = process.platform !== 'win32';
const hookFile = (root: string): string => path.join(root, '.git', 'hooks', 'pre-commit');
const original = (root: string): string => `${hookFile(root)}.guardian-original`;
const ORIGINAL_HOOK = '#!/bin/sh\necho "original hook ran" >&2\nexit 0\n';

test('hook integrity: a chained wrapper edited by hand is reported as modified, is not overwritten by install, and uninstall leaves everything alone', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), ORIGINAL_HOOK, { mode: 0o755 });
  assert.equal(guardian(root, ['hook', 'install']).status, 0);
  const wrapper = fs.readFileSync(hookFile(root), 'utf8');
  fs.appendFileSync(hookFile(root), '\n# edited\n');
  const edited = fs.readFileSync(hookFile(root), 'utf8');

  assert.match(guardian(root, ['hook', 'status']).stdout, /State:\s+MODIFIED/);
  const again = guardian(root, ['hook', 'install']);
  assert.notEqual(again.status, 0);
  assert.match(said(again), /edited by hand/);
  const removed = guardian(root, ['hook', 'uninstall']);
  assert.notEqual(removed.status, 0);
  assert.match(said(removed), /Nothing was removed/);
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), edited, 'the edited wrapper is untouched');
  assert.equal(fs.readFileSync(original(root), 'utf8'), ORIGINAL_HOOK, 'the kept original is untouched');
  assert.notEqual(wrapper, edited);
});

test('hook integrity: uninstall --force removes the edited wrapper and puts the original back byte for byte (and still executable)', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), ORIGINAL_HOOK, { mode: 0o755 });
  guardian(root, ['hook', 'install']);
  fs.appendFileSync(hookFile(root), '\n# edited\n');
  const r = guardian(root, ['hook', 'uninstall', '--force']);
  assert.equal(r.status, 0, said(r));
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), ORIGINAL_HOOK);
  assert.equal(fs.existsSync(original(root)), false, 'no stray .guardian-original is left');
  if (posix) assert.ok((fs.statSync(hookFile(root)).mode & 0o111) !== 0, 'the restored hook is executable');
  assert.match(guardian(root, ['hook', 'status']).stdout, /NOT INSTALLED/);
});

test('hook integrity: an original hook edited after installation is restored as it is now, not as it was', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), ORIGINAL_HOOK, { mode: 0o755 });
  guardian(root, ['hook', 'install']);
  const changed = `${ORIGINAL_HOOK}# the team added a line\n`;
  fs.writeFileSync(original(root), changed, { mode: 0o755 });
  assert.equal(guardian(root, ['hook', 'uninstall']).status, 0);
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), changed);
});

test('hook integrity: an orphaned kept original (no hook in front of it) is never overwritten or silently dropped', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(original(root), ORIGINAL_HOOK, { mode: 0o755 });
  assert.match(guardian(root, ['hook', 'status']).stdout, /NOT INSTALLED/);
  const r = guardian(root, ['hook', 'install']);
  assert.notEqual(r.status, 0);
  assert.match(said(r), /guardian-original exists but there is no hook/);
  assert.equal(fs.readFileSync(original(root), 'utf8'), ORIGINAL_HOOK);
  assert.equal(fs.existsSync(hookFile(root)), false, 'nothing was installed');
});

test('hook chaining: the original hook runs first, its refusal stops the commit before the guard, and a passing original is followed by the guard', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), ORIGINAL_HOOK, { mode: 0o755 });
  guardian(root, ['hook', 'install']);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const both = commit(root);
  assert.notEqual(both.status, 0);
  assert.match(said(both), /original hook ran/, 'the original ran first');
  assert.match(said(both), /BLOCKED/, 'and then the guard judged the duplicate');

  fs.writeFileSync(original(root), '#!/bin/sh\necho "original says no" >&2\nexit 7\n', { mode: 0o755 });
  const refusedByOriginal = commit(root);
  assert.notEqual(refusedByOriginal.status, 0);
  assert.match(said(refusedByOriginal), /original says no/);
  assert.doesNotMatch(said(refusedByOriginal), /BLOCKED/, 'the guard was not reached');
});

test('hook failure recovery: a hook with a missing Guardian command still reports status, and reinstalling repairs it without duplicating', () => {
  const root = repo(baseFiles());
  guardian(root, ['hook', 'install'], { GUARDIAN_HOOK_COMMAND: JSON.stringify([process.execPath, path.join(root, 'gone', 'cli.js')]) });
  const first = fs.readFileSync(hookFile(root), 'utf8');
  assert.equal(guardian(root, ['hook', 'status']).status, 0);
  const repaired = guardian(root, ['hook', 'install']);
  assert.equal(repaired.status, 0, said(repaired));
  const second = fs.readFileSync(hookFile(root), 'utf8');
  assert.notEqual(first, second, 'the wrapper now points at a command that exists');
  assert.equal((second.match(/guardian-managed-hook v1/g) ?? []).length, 1);
  assert.equal(fs.existsSync(original(root)), false, 'the wrapper was not kept as an "original" of itself');
});
