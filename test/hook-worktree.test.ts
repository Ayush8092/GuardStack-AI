import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanup, write } from './helpers.js';
import { HOOK_COMMAND, baseFiles, bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';

after(cleanup);

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const commit = (cwd: string, extra: string[] = []) =>
  spawnSync('git', [...ID, 'commit', '-q', '-m', 'change', ...extra], { cwd, encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND) } as NodeJS.ProcessEnv });

function withWorktree(): { root: string; tree: string } {
  const root = repo(baseFiles());
  const tree = `${root}-wt`;
  git(root, 'worktree', 'add', '-q', '-b', 'feature', tree);
  return { root, tree };
}

test('a hook installed from the main checkout guards commits made in a linked worktree', () => {
  const { root, tree } = withWorktree();
  const r = guardian(root, ['hook', 'install']);
  assert.equal(r.status, 0, r.stderr);
  stage(tree, 'src/b.ts', bodyOf('totalB'));
  const blocked = commit(tree);
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout + blocked.stderr, /BLOCKED/);
  git(tree, 'reset', '-q', 'src/b.ts');
  stage(tree, 'src/c.ts', unrelated('shout'));
  stage(tree, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  const ok = commit(tree);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

test('the worktree analyses its own index, not the main checkout\'s', () => {
  const { root, tree } = withWorktree();
  guardian(root, ['hook', 'install']);
  stage(root, 'src/b.ts', bodyOf('totalB')); // staged in the MAIN checkout only
  stage(tree, 'src/c.ts', unrelated('shout'));
  stage(tree, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  const ok = commit(tree);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const blocked = commit(root);
  assert.notEqual(blocked.status, 0, 'the main checkout still has its own duplicate staged');
});

test('hook status from a linked worktree reports the shared hook, and uninstall from it removes the shared hook', () => {
  const { root, tree } = withWorktree();
  guardian(root, ['hook', 'install']);
  const status = guardian(tree, ['hook', 'status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /State:\s+INSTALLED\./);
  const un = guardian(tree, ['hook', 'uninstall']);
  assert.equal(un.status, 0, un.stderr);
  assert.equal(fs.existsSync(path.join(root, '.git', 'hooks', 'pre-commit')), false);
});

test('a hook installed from a workspace subdirectory guards the whole repository, including commit -a made from that subdirectory', () => {
  const root = repo({ 'app/src/a.ts': bodyOf('totalA'), 'app/src/b.ts': unrelated('shout'), 'app/src/main.ts': "import { totalA } from './a';\nimport { shout } from './b';\nconsole.log(totalA([1]), shout('x'));\n" });
  const r = guardian(path.join(root, 'app'), ['hook', 'install']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(root, '.git', 'hooks', 'pre-commit')), 'installed in the repository hooks directory');
  write(root, 'app/src/b.ts', bodyOf('totalB')); // unstaged, picked up only by commit -a
  const blocked = commit(path.join(root, 'app'), ['-a']);
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout + blocked.stderr, /BLOCKED/);
});

test('a bypass is recorded in the repository and the next commit is checked again (worktree)', () => {
  const { root, tree } = withWorktree();
  guardian(root, ['hook', 'install']);
  stage(tree, 'src/b.ts', bodyOf('totalB'));
  const bypass = spawnSync('git', [...ID, 'commit', '-q', '-m', 'x'], { cwd: tree, encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND), GUARDIAN_BYPASS: 'worktree bypass test' } as NodeJS.ProcessEnv });
  assert.equal(bypass.status, 0, bypass.stdout + bypass.stderr);
  const logs = [path.join(root, '.git', 'guardian-bypass.log'), path.join(root, '.git', 'worktrees', path.basename(tree), 'guardian-bypass.log')].filter((p) => fs.existsSync(p));
  assert.ok(logs.length > 0, 'a bypass log exists in the git directory');
  assert.match(fs.readFileSync(logs[0], 'utf8'), /worktree bypass test/);
  stage(tree, 'src/d.ts', bodyOf('totalD'));
  const next = commit(tree);
  assert.notEqual(next.status, 0, 'the next commit is checked again');
});
