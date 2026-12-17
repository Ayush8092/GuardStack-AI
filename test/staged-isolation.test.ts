import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { listIndex } from '../src/core/git/git.js';
import { MAX_EXTERNAL_FILES, materializeIndex, validateStaged } from '../src/core/validation/staged.js';
import { cleanup, context, directoryLinksWork, createDirectoryLink, write } from './helpers.js';
import { bodyOf, git, guardian, repo, stage } from './git-helpers.js';

after(cleanup);

const snapshotOf = async (root: string, caseInsensitive?: boolean) => {
  const { entries } = await listIndex(root);
  return materializeIndex(context(root), entries, caseInsensitive === undefined ? undefined : { caseInsensitive });
};

test('the workspace node_modules is never linked into the staged snapshot', async () => {
  const root = repo({ 'src/a.ts': bodyOf('totalA'), 'tsconfig.json': '{ "compilerOptions": {} }\n' });
  write(root, 'node_modules/leftpad/index.ts', 'export const x = 1;\n');
  write(root, 'node_modules/leftpad/package.json', '{"name":"leftpad"}\n');
  const snap = await snapshotOf(root);
  try {
    assert.equal(fs.existsSync(path.join(snap.root, 'node_modules')), false, 'no node_modules in the snapshot');
  } finally {
    snap.cleanup();
  }
});

test('an installed tsconfig package that a staged tsconfig extends is copied, reported as installed, and nothing else from node_modules comes along', async () => {
  const root = repo({ 'src/a.ts': bodyOf('totalA'), 'tsconfig.json': '{ "extends": "@tsconfig/base/tsconfig.json" }\n' });
  write(root, 'node_modules/@tsconfig/base/tsconfig.json', '{ "compilerOptions": { "strict": true } }\n');
  write(root, 'node_modules/@tsconfig/base/secret.txt', 'not config\n');
  write(root, 'node_modules/other/tsconfig.json', '{}\n');
  const snap = await snapshotOf(root);
  try {
    assert.deepEqual(snap.external, [{ path: 'node_modules/@tsconfig/base/tsconfig.json', origin: 'installed' }]);
    assert.ok(fs.existsSync(path.join(snap.root, 'node_modules/@tsconfig/base/tsconfig.json')));
    assert.equal(fs.existsSync(path.join(snap.root, 'node_modules/@tsconfig/base/secret.txt')), false);
    assert.equal(fs.existsSync(path.join(snap.root, 'node_modules/other')), false);
  } finally {
    snap.cleanup();
  }
  const result = await validateStaged(context(root));
  assert.deepEqual(result.externalConfig.map((e) => e.origin), ['installed']);
  assert.ok(result.validation.baselineNotes.some((n) => /installed node_modules, not from the index/.test(n)), JSON.stringify(result.validation.baselineNotes));
});

test('a workspace package linked into node_modules is read from the INDEX, not from the working tree', { skip: directoryLinksWork }, async () => {
  const root = repo({
    'packages/cfg/package.json': '{ "name": "@acme/cfg", "tsconfig": "tsconfig.json" }\n',
    'packages/cfg/tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
    'tsconfig.json': '{ "extends": "@acme/cfg" }\n',
    'src/a.ts': bodyOf('totalA'),
  });
  fs.mkdirSync(path.join(root, 'node_modules/@acme'), { recursive: true });
  createDirectoryLink(path.join(root, 'packages/cfg'), path.join(root, 'node_modules/@acme/cfg'));
  write(root, 'packages/cfg/tsconfig.json', '{ "compilerOptions": { "strict": false, "UNSTAGED": true } }\n'); // working tree only
  const snap = await snapshotOf(root);
  try {
    const copied = fs.readFileSync(path.join(snap.root, 'node_modules/@acme/cfg/tsconfig.json'), 'utf8');
    assert.match(copied, /"strict": true/);
    assert.doesNotMatch(copied, /UNSTAGED/);
    assert.ok(snap.external.every((e) => e.origin === 'staged-link'), JSON.stringify(snap.external));
  } finally {
    snap.cleanup();
  }
});

test('a node_modules link that leaves both the workspace and any node_modules is refused', { skip: directoryLinksWork }, async () => {
  const outside = path.join(path.dirname(repo({ 'x.ts': 'export {};\n' })), 'outside-cfg');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'tsconfig.json'), '{ "compilerOptions": { "OUTSIDE": true } }\n');
  const root = repo({ 'tsconfig.json': '{ "extends": "evil/tsconfig.json" }\n', 'src/a.ts': bodyOf('totalA') });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  createDirectoryLink(outside, path.join(root, 'node_modules/evil'));
  const snap = await snapshotOf(root);
  try {
    assert.equal(fs.existsSync(path.join(snap.root, 'node_modules/evil/tsconfig.json')), false);
    assert.ok(snap.external.some((e) => e.origin === 'rejected'));
  } finally {
    snap.cleanup();
  }
});

test('case-colliding staged paths are both left out on a case-insensitive filesystem, and the result is partial', async () => {
  const root = repo({ 'src/keep.ts': bodyOf('keep') });
  stage(root, 'src/Util.ts', 'export const upper = 1;\n');
  // Plant the second name directly in the index: a case-sensitive filesystem could not hold both files in the working tree anyway.


  const sha = (await import('node:child_process')).execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: 'export const lower = 2;\n', encoding: 'utf8' }).trim();
  git(root, 'update-index', '--add', '--cacheinfo', `100644,${sha},src/util.ts`);
  const result = await validateStaged(context(root), { caseInsensitive: true });
  assert.equal(result.validation.partial, true);
  assert.ok(result.validation.partialReasons.some((r) => /differs only by case/.test(r) && r.includes('src/Util.ts')), JSON.stringify(result.validation.partialReasons));
  assert.ok(result.validation.partialReasons.some((r) => r.includes('src/util.ts')));
  assert.ok(!result.project.files.some((f) => /util\.ts$/i.test(f.path)), 'neither colliding file is analysed');
});

test('case-colliding staged paths are analysed normally on a case-sensitive filesystem', async (t) => {
  const root = repo({ 'src/keep.ts': bodyOf('keep') });

  // Check the actual workspace filesystem, not just the operating system.
  const probe = path.join(root, 'src', 'CaseSensitivityProbe');
  fs.writeFileSync(probe, 'probe');
  const caseInsensitiveFilesystem = fs.existsSync(
    path.join(root, 'src', 'casesensitivityprobe'),
  );
  fs.rmSync(probe);

  if (caseInsensitiveFilesystem) {
    t.skip('requires a case-sensitive filesystem to materialize both paths');
    return;
  }

  stage(root, 'src/Util.ts', 'export const upper = 1;\n');
  const sha = (await import('node:child_process')).execFileSync(
    'git',
    ['hash-object', '-w', '--stdin'],
    { cwd: root, input: 'export const lower = 2;\n', encoding: 'utf8' },
  ).trim();

  git(root, 'update-index', '--add', '--cacheinfo', `100644,${sha},src/util.ts`);
  const result = await validateStaged(context(root), { caseInsensitive: false });

  assert.ok(
    result.project.files.some((f) => f.path === 'src/Util.ts') &&
    result.project.files.some((f) => f.path === 'src/util.ts'),
  );
  assert.ok(!result.validation.partialReasons.some((r) => /differs only by case/.test(r)));
});

test('behaviour check: a relative GIT_INDEX_FILE (as set for commit -a) is honoured for a workspace subdirectory (passes with and without the defensive resolve on git 2.43)', async () => {
  const root = repo({ 'app/src/a.ts': bodyOf('totalA'), 'app/src/main.ts': "import { totalA } from './a';\nconsole.log(totalA([1]));\n" });
  stage(root, 'app/src/plain.ts', 'export const plain = 1;\n');
  fs.copyFileSync(path.join(root, '.git', 'index'), path.join(root, '.git', 'alt-index'));
  const { execFileSync } = await import('node:child_process');

  fs.writeFileSync(path.join(root, 'app/src/b.ts'), bodyOf('totalB'));
  execFileSync('git', ['add', '--', 'app/src/b.ts'], { cwd: root, env: { ...process.env, GIT_INDEX_FILE: path.join(root, '.git', 'alt-index') } });
  const saved = process.env.GIT_INDEX_FILE;
  const cwd = process.cwd();
  try {
    process.chdir(root);
    process.env.GIT_INDEX_FILE = '.git/alt-index';
    const result = await validateStaged(context(path.join(root, 'app')));
    assert.deepEqual(result.validation.changes.map((c) => c.path).sort(), ['src/b.ts', 'src/plain.ts']);
    assert.ok(result.validation.introduced.some((f) => f.rule === 'duplicate-body'), JSON.stringify(result.validation.introduced.map((f) => f.rule)));
  } finally {
    process.chdir(cwd);
    if (saved === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = saved;
  }
});

// MAX_EXTERNAL_FILES: installed configuration files a staged analysis may read from node_modules. Reads past it are refused, not consumed.
const externalChain = (count: number): string => {
  const files: Record<string, string> = { 'src/a.ts': bodyOf('totalA') };
  for (let i = 0; i < count; i++) files[`pkgs/p${String(i).padStart(3, '0')}/tsconfig.json`] = `{ "extends": "cfg${String(i).padStart(3, '0')}/tsconfig.json" }\n`;
  const root = repo(files);
  for (let i = 0; i < count; i++) write(root, `node_modules/cfg${String(i).padStart(3, '0')}/tsconfig.json`, `{ "compilerOptions": { "noUnusedLocals": ${i % 2 === 0} } }\n`);
  return root;
};

for (const [count, refusedCount] of [[63, 0], [64, 0], [65, 1], [70, 6]] as const) {
  test(`external configuration limit: ${count} installed files -> ${Math.min(count, MAX_EXTERNAL_FILES)} read, ${refusedCount} refused`, async () => {
    const root = externalChain(count);
    const snap = await snapshotOf(root);
    try {
      assert.equal(snap.external.length, Math.min(count, MAX_EXTERNAL_FILES));
      assert.equal(snap.refusedExternal.length, refusedCount);
      for (const rel of snap.refusedExternal) {
        assert.equal(fs.existsSync(path.join(snap.root, ...rel.split('/'))), false, `${rel} must not be copied into the snapshot`);
        assert.equal(snap.externalContent.has(rel), false, `${rel} must not be recorded as read content`);
        assert.ok(!snap.external.some((e) => e.path === rel), `${rel} must not be listed as an external read`);
      }
      assert.equal(fs.existsSync(path.join(snap.root, 'node_modules', 'cfg000', 'package.json')), false);
    } finally {
      snap.cleanup();
    }
    const result = await validateStaged(context(root));
    assert.equal(result.refusedExternalConfig.length, refusedCount);
    assert.equal(result.validation.partial, refusedCount > 0, JSON.stringify(result.validation.partialReasons));
    const reason = result.validation.partialReasons.find((r) => /beyond the limit/.test(r));
    if (refusedCount > 0) assert.ok(reason && reason.includes(`${refusedCount} external configuration file(s)`) && reason.includes('refused'), JSON.stringify(result.validation.partialReasons));
    else assert.equal(reason, undefined);
  });
}

test('refused external paths do not influence the analysis: the same chain gives the same result as one with those files absent', async () => {
  const over = externalChain(70);
  const snapOver = await snapshotOf(over);
  const refused = [...snapOver.refusedExternal];
  snapOver.cleanup();
  assert.equal(refused.length, 6);
  const trimmed = externalChain(70);
  for (const rel of refused) fs.rmSync(path.join(trimmed, ...rel.split('/')), { force: true });
  const a = await snapshotOf(over);
  const b = await snapshotOf(trimmed);
  try {
    assert.deepEqual([...a.externalContent.keys()].sort(), [...b.externalContent.keys()].sort());
    assert.deepEqual(a.external, b.external);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('a refused external configuration blocks the guard by default (fail closed) and the report names it', () => {
  const root = externalChain(70);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const out = guardian(root, ['guard', '--staged']);
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /guard\.partial is "block"/);
  assert.match(out.stdout, /beyond the limit of 64 were refused/);
});

test('node_modules is not a link in the shipped workspace snapshot code (regression: the symlink was removed)', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'core', 'validation', 'staged.ts'), 'utf8');
  assert.doesNotMatch(source, /symlinkSync\s*\(/);
});
