import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { validateStaged } from '../src/core/validation/staged.js';
import { cleanup, context, workspace, write } from './helpers.js';
import { baseFiles, bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';

after(cleanup);

async function staged(root: string, overrides: Record<string, unknown> = {}) {
  return (await validateStaged(context(root, overrides))).validation;
}
const rules = (list: { rule: string }[]): string[] => list.map((f) => f.rule);

test('only the index is analysed: a staged duplicate is found even when the working tree no longer has it', async () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  write(root, 'src/b.ts', unrelated('totalB')); // unstaged edit that removes the duplicate from the working tree
  const v = await staged(root);
  assert.ok(rules(v.introduced).includes('duplicate-body'), 'the staged content decides');
});

test('unstaged edits cannot create findings', async () => {
  const root = repo(baseFiles());
  write(root, 'src/b.ts', bodyOf('totalB')); // untracked: not part of the index
  write(root, 'src/a.ts', bodyOf('totalA') + bodyOf('totalC')); // unstaged modification of a tracked file
  const v = await staged(root);
  assert.deepEqual(v.introduced, []);
  assert.deepEqual(v.changes, []);
});

test('untracked files are excluded', async () => {
  const root = repo(baseFiles());
  write(root, 'src/untracked.ts', bodyOf('totalU'));
  stage(root, 'src/c.ts', unrelated('shout'));
  const v = await staged(root);
  assert.deepEqual(v.changes.map((c) => c.path), ['src/c.ts']);
  assert.ok(!v.introduced.some((f) => f.file.includes('untracked') || f.message.includes('totalU')));
});

test('partial staging: the staged version is judged, in both directions', async () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', unrelated('totalB'));
  write(root, 'src/b.ts', bodyOf('totalB')); // the duplicate is only in the working tree
  assert.deepEqual(rules((await staged(root)).introduced).filter((r) => r === 'duplicate-body'), []);

  stage(root, 'src/b.ts', bodyOf('totalB'));
  write(root, 'src/b.ts', unrelated('totalB')); // now only the index has it
  assert.ok(rules((await staged(root)).introduced).includes('duplicate-body'));
});

test('staged deletions are changes, and deleting a duplicate fixes it instead of introducing anything', async () => {
  const root = repo({ ...baseFiles(), 'src/b.ts': bodyOf('totalB'), 'src/main2.ts': "import { totalB } from './b';\nconsole.log(totalB([2]));\n" });
  git(root, 'rm', '-q', '--', 'src/b.ts', 'src/main2.ts');
  const v = await staged(root);
  assert.deepEqual(v.changes.map((c) => `${c.status}:${c.path}`).sort(), ['deleted:src/b.ts', 'deleted:src/main2.ts']);
  assert.ok(rules(v.fixed).includes('duplicate-body'), 'the duplicate is reported as fixed');
  assert.ok(!rules(v.introduced).includes('duplicate-body'));
});

test('a rename of a file with an existing finding does not make the finding new', async () => {
  const root = repo({ ...baseFiles(), 'src/b.ts': bodyOf('totalB'), 'src/main2.ts': "import { totalB } from './b';\nconsole.log(totalB([2]));\n" });
  git(root, 'mv', 'src/b.ts', 'src/renamed.ts');
  stage(root, 'src/main2.ts', "import { totalB } from './renamed';\nconsole.log(totalB([2]));\n");
  const v = await staged(root);
  assert.ok(v.changes.some((c) => c.status === 'renamed' && c.oldPath === 'src/b.ts' && c.path === 'src/renamed.ts'));
  assert.deepEqual(rules(v.introduced).filter((r) => r === 'duplicate-body'), []);
  assert.ok(rules(v.existing).includes('duplicate-body'));
});

test('files with spaces, parentheses and non-ASCII names are analysed under their real names', async () => {
  const root = repo(baseFiles());
  const names = ['src/my file (1).ts', 'src/ünï cödé.ts', "src/it's here.ts"];
  names.forEach((n, i) => stage(root, n, bodyOf(`copy${i}`)));
  const v = await staged(root);
  assert.deepEqual(v.changes.map((c) => c.path).sort(), [...names].sort());
  const found = v.introduced.filter((f) => f.rule === 'duplicate-body');
  assert.ok(found.length >= 1 && found.some((f) => names.some((n) => f.message.includes(n))), JSON.stringify(found.map((f) => f.message)));
});

test('binary and unsupported staged files are skipped without failing the analysis', async () => {
  const root = repo(baseFiles());
  stage(root, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0, 255]));
  stage(root, 'data/blob.bin', Buffer.alloc(2048, 7));
  stage(root, 'README.md', '# hello\n');
  const v = await staged(root);
  assert.deepEqual(v.introduced, []);
  assert.equal(v.partial, false);
});

test('existing findings are not new, and an unrelated staged change does not surface them', async () => {
  const root = repo({ ...baseFiles(), 'src/b.ts': bodyOf('totalB') });
  stage(root, 'src/c.ts', unrelated('shout'));
  const v = await staged(root);
  assert.ok(rules(v.existing).includes('duplicate-body'));
  assert.ok(!rules(v.introduced).includes('duplicate-body'));
});

test('staged config is the current configuration; an unstaged config edit is ignored', async () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  write(root, '.guardianrc', JSON.stringify({ rules: { 'duplicate-body': 'off' } })); // unstaged and untracked
  const v = await staged(root);
  assert.ok(rules(v.introduced).includes('duplicate-body'), 'the unstaged config did not hide it');
  assert.deepEqual(v.configDowngrades, []);

  stage(root, '.guardianrc', JSON.stringify({ rules: { 'duplicate-body': 'off' } }));
  const weakened = await staged(root);
  assert.ok(!rules(weakened.introduced).includes('duplicate-body'));
  assert.ok(weakened.configDowngrades.length > 0, 'turning the rule off in the staged config is reported');
});

test('a repository without commits compares everything staged against nothing', async () => {
  const fresh = workspace(baseFiles());
  git(fresh, 'init', '-q', '-b', 'main');
  git(fresh, 'add', '-A');
  const v = await staged(fresh);
  assert.equal(v.baseLabel, 'no commits yet');
  assert.deepEqual(v.changes.map((c) => c.status), ['added', 'added']);
});

test('an oversize staged file is reported as not analysed, which makes the validation partial', async () => {
  const root = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ maxFileKb: 1 }) });
  stage(root, 'src/big.ts', `export const big = "${'x'.repeat(3000)}";\n`);
  const v = await staged(root);
  assert.equal(v.partial, true);
  assert.ok(v.partialReasons.some((r) => /larger than maxFileKb/.test(r)), JSON.stringify(v.partialReasons));
});

test('unresolved merge conflicts and non-repositories are refused with a clear error', async () => {
  const root = repo(baseFiles());
  git(root, 'checkout', '-q', '-b', 'side');
  stage(root, 'src/a.ts', 'export const side = 1;\n');
  git(root, 'commit', '-q', '-m', 'side');
  git(root, 'checkout', '-q', 'main');
  stage(root, 'src/a.ts', 'export const main = 2;\n');
  git(root, 'commit', '-q', '-m', 'main');
  assert.throws(() => git(root, 'merge', 'side'));
  await assert.rejects(() => validateStaged(context(root)), /unresolved merge conflicts/);

  const plain = workspace({ 'a.ts': 'export const a = 1;\n' });
  await assert.rejects(() => validateStaged(context(plain)), /needs a git repository/);
});

// ---- the command: exit codes and what the developer sees --------------------------------------------------------------------------

test('guard --staged blocks a new duplicate with every detail a developer needs, and exits 1', () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const r = guardian(root, ['guard', '--staged']);
  assert.equal(r.status, 1, r.stderr);
  for (const part of [/BLOCKED/, /duplicate-body/, /severity high/, /confidence high/, /NEW/, /src\/a\.ts:\d+/, /Why detected:/, /Policy: blocks because/, /Fix:/]) assert.match(r.stdout, part);
});

test('guard --staged passes, exit 0, when nothing new reaches the block tier, and counts existing findings separately', () => {
  const root = repo({ ...baseFiles(), 'src/b.ts': bodyOf('totalB') });
  stage(root, 'src/c.ts', unrelated('shout'));
  const r = guardian(root, ['guard', '--staged']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASSED/);
  assert.match(r.stdout, /existing finding.*not counted/);
});

test('guard --staged --json is machine readable and marks findings as newly introduced with their tier', () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const r = guardian(root, ['guard', '--staged', '--json']);
  const data = JSON.parse(r.stdout) as { blocked: boolean; mode: string; findings: { rule: string; tier: string; newlyIntroduced: boolean }[] };
  assert.equal(data.blocked, true);
  assert.equal(data.mode, 'staged');
  assert.ok(data.findings.some((f) => f.rule === 'duplicate-body' && f.tier === 'block' && f.newlyIntroduced));
});

test('check --staged reports on the index and shares the staged-only behaviour', () => {
  const root = repo(baseFiles());
  write(root, 'src/b.ts', bodyOf('totalB'));
  const unstagedOnly = guardian(root, ['check', '--staged']);
  assert.equal(unstagedOnly.status, 0, unstagedOnly.stderr);
  assert.doesNotMatch(unstagedOnly.stdout, /Textually identical/);
  git(root, 'add', 'src/b.ts');
  assert.match(guardian(root, ['check', '--staged']).stdout, /Textually identical/);
  assert.notEqual(guardian(root, ['check', '--staged', '--base', 'HEAD']).status, 0);
});

test('failed git operations exit 2 with a reason: not a repository, git missing, damaged index', () => {
  const plain = (fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'guardian-nogit-')));
  try {
    fs.writeFileSync(path.join(plain, 'a.ts'), 'export const a = 1;\n');
    const notRepo = guardian(plain, ['guard', '--staged']);
    assert.equal(notRepo.status, 2);
    assert.match(notRepo.stderr, /git repository/);

    const root = repo(baseFiles());
    const empty = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'guardian-nopath-'));
    const missing = guardian(root, ['guard', '--staged'], { PATH: empty });
    fs.rmSync(empty, { recursive: true, force: true });
    assert.equal(missing.status, 2, missing.stdout);
    assert.match(missing.stderr, /git/i);

    fs.writeFileSync(path.join(root, '.git', 'index'), 'this is not an index');
    const damaged = guardian(root, ['guard', '--staged']);
    assert.equal(damaged.status, 2);
    assert.match(damaged.stderr, /Error:/);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});
