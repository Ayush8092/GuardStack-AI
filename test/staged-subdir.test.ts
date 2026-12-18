import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { validateStaged } from '../src/core/validation/staged.js';
import { cleanup, context, write } from './helpers.js';
import { bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';

after(cleanup);

// The workspace is a subdirectory of the Git repository: `app/`. Git reports and accepts paths relative to the repository root in
// some commands and relative to the current directory in others, so every layer has to agree on one meaning.
const layout = (): string =>
  repo({
    'README.md': '# mono\n',
    'app/src/a.ts': bodyOf('totalA'),
    'app/src/main.ts': "import { totalA } from './a';\nconsole.log(totalA([1]));\n",
    'other/src/z.ts': bodyOf('totalZ'),
    'other/src/zmain.ts': "import { totalZ } from './z';\nconsole.log(totalZ([1]));\n",
  });

const rules = (list: { rule: string }[]): string[] => list.map((f) => f.rule);
const sub = (root: string): string => path.join(root, 'app');

test('subdirectory workspace: a staged duplicate inside the workspace is introduced, with workspace-relative paths', async () => {
  const root = layout();
  stage(root, 'app/src/b.ts', bodyOf('totalB'));
  const v = (await validateStaged(context(sub(root)))).validation;
  assert.deepEqual(v.changes.map((c) => c.path), ['src/b.ts']);
  const dup = v.introduced.find((f) => f.rule === 'duplicate-body');
  assert.ok(dup, `duplicate-body introduced: ${JSON.stringify(rules(v.introduced))}`);
  assert.ok(!dup.file.startsWith('app/'), `path is relative to the workspace: ${dup.file}`);
  assert.equal(v.partial, false, JSON.stringify(v.partialReasons));
});

test('subdirectory workspace: staged changes in a sibling directory are not part of the workspace', async () => {
  const root = layout();
  stage(root, 'other/src/y.ts', bodyOf('totalY'));
  const v = (await validateStaged(context(sub(root)))).validation;
  assert.deepEqual(v.changes, []);
  assert.deepEqual(v.introduced, []);
});

test('subdirectory workspace: the baseline is read from HEAD for the workspace files, so an existing finding stays existing', async () => {
  const root = repo({
    'app/src/a.ts': bodyOf('totalA'),
    'app/src/b.ts': bodyOf('totalB'),
    'app/src/main.ts': "import { totalA } from './a';\nimport { totalB } from './b';\nconsole.log(totalA([1]), totalB([2]));\n",
  });
  stage(root, 'app/src/c.ts', unrelated('shout'));
  const v = (await validateStaged(context(sub(root)))).validation;
  assert.ok(rules(v.existing).includes('duplicate-body'), `the historical duplicate is existing: ${JSON.stringify(rules(v.existing))}`);
  assert.deepEqual(rules(v.introduced).filter((r) => r === 'duplicate-body'), []);
  assert.deepEqual(rules(v.fixed), []);
});

test('subdirectory workspace: deleting the duplicate counts as fixed', async () => {
  const root = repo({
    'app/src/a.ts': bodyOf('totalA'),
    'app/src/b.ts': bodyOf('totalB'),
    'app/src/main.ts': "import { totalA } from './a';\nimport { totalB } from './b';\nconsole.log(totalA([1]), totalB([2]));\n",
  });
  git(root, 'rm', '-q', '--', 'app/src/b.ts');
  const v = (await validateStaged(context(sub(root)))).validation;
  assert.ok(rules(v.fixed).includes('duplicate-body'), JSON.stringify({ fixed: rules(v.fixed), existing: rules(v.existing), reasons: v.partialReasons }));
});

test('subdirectory workspace: an unstaged edit in the workspace and a staged config in the repository root are not mixed up', async () => {
  const root = layout();
  stage(root, 'app/src/b.ts', unrelated('shout'));
  write(root, 'app/src/b.ts', bodyOf('totalB')); // unstaged
  const v = (await validateStaged(context(sub(root)))).validation;
  assert.deepEqual(rules(v.introduced).filter((r) => r === 'duplicate-body'), []);
});

test('subdirectory workspace: guard --staged from the subdirectory blocks a new duplicate and exits 1', () => {
  const root = layout();
  stage(root, 'app/src/b.ts', bodyOf('totalB'));
  const r = guardian(sub(root), ['guard', '--staged']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /duplicate/i);
});

test('subdirectory workspace: guard --staged from the subdirectory passes when only a sibling directory has a new duplicate', () => {
  const root = layout();
  stage(root, 'other/src/y.ts', bodyOf('totalY'));
  const r = guardian(sub(root), ['guard', '--staged']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a relative GIT_INDEX_FILE (as git sets it for commit -a) is resolved against the directory git ran the hook in, not the workspace', async () => {
  const root = layout();
  // Build the alternate index the way `git commit -a` does: next to the real one, inside .git, named relative to the repository root.
  stage(root, 'app/src/b.ts', unrelated('shout'));
  fs.copyFileSync(path.join(root, '.git', 'index'), path.join(root, '.git', 'alt-index'));
  const altEnv = { ...process.env, GIT_INDEX_FILE: path.join(root, '.git', 'alt-index') };
  fs.writeFileSync(path.join(root, 'app', 'src', 'b.ts'), bodyOf('totalB'));
  const run = (cwd: string, indexFile: string): ReturnType<typeof guardian> => guardian(cwd, ['guard', '--staged', '--json'], { GIT_INDEX_FILE: indexFile });
  // Use `git add` against the alternate index only: the default index keeps the unrelated content.
  const add = fs.existsSync(path.join(root, '.git', 'alt-index'));
  assert.ok(add);
  // Stage the duplicate into the alternate index only.
  const { spawnSync } = await import('node:child_process');
  const added = spawnSync('git', ['add', '--', 'app/src/b.ts'], { cwd: root, env: altEnv, encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);
  // Absolute path from the subdirectory: sees the duplicate.
  const abs = run(sub(root), path.join(root, '.git', 'alt-index'));
  assert.equal(abs.status, 1, abs.stdout + abs.stderr);
  // Relative path, as git exports it while running a hook at the top of the work tree: .git/alt-index. The hook's working directory
  // is the repository root, and Guardian is started there.
  const rel = guardian(root, ['guard', '--staged', '--json'], { GIT_INDEX_FILE: '.git/alt-index' });
  assert.equal(rel.status, 1, `the duplicate staged only in the alternate index is blocked: ${rel.stdout}${rel.stderr}`);
});
