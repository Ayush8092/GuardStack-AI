import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { MARKER, hookScript, shellQuote } from '../src/core/hooks/hooks.js';
import { cleanup, workspace, write } from './helpers.js';
import { GIT_EXECUTABLE, HOOK_COMMAND, baseFiles, bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';

after(cleanup);

const posix = process.platform !== 'win32';
const hooksDir = (root: string): string => path.join(root, '.git', 'hooks');
const hookFile = (root: string): string => path.join(hooksDir(root), 'pre-commit');
const sha = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const GIT_IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];

function commit(root: string, extra: string[] = [], env: Record<string, string | undefined> = {}) {
  return spawnSync(GIT_EXECUTABLE, [...GIT_IDENTITY, 'commit', '-q', '-m', 'change', ...extra], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GUARDIAN_LLM: 'off',
      GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND),
      ...env,
    } as NodeJS.ProcessEnv,
  });
}
const head = (root: string): string => git(root, 'rev-parse', 'HEAD').trim();
const install = (root: string, ...args: string[]) => guardian(root, ['hook', 'install', ...args]);

test('fresh install writes a managed, executable hook and status reports it', () => {
  const root = repo(baseFiles());
  const r = install(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Guardian hook: installed/);
  const text = fs.readFileSync(hookFile(root), 'utf8');
  assert.ok(text.startsWith('#!/bin/sh\n'));
  assert.ok(text.includes(MARKER));
  assert.match(text, /guard' '--staged' '--hook'/);
  assert.ok(!text.includes('\r'), 'LF line endings, so Git for Windows sh can run it');
  if (posix) assert.ok((fs.statSync(hookFile(root)).mode & 0o111) !== 0, 'executable');
  const status = guardian(root, ['hook', 'status']);
  assert.equal(status.status, 0);
  assert.match(status.stdout, /State:\s+INSTALLED\./);
  assert.match(status.stdout, /Hooks dir:/);
});

test('the installed hook inspects the staged content: it blocks a new duplicate and lets a clean commit through', () => {
  const root = repo(baseFiles());
  install(root);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const before = head(root);
  const blocked = commit(root);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stdout + blocked.stderr, /BLOCKED/);
  assert.match(blocked.stdout + blocked.stderr, /GUARDIAN_BYPASS/);
  assert.equal(head(root), before, 'nothing was committed');

  git(root, 'reset', '-q', 'src/b.ts');
  stage(root, 'src/c.ts', unrelated('shout'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  const ok = commit(root);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.notEqual(head(root), before);
});

test('repeated installation changes nothing and never duplicates the hook', () => {
  const root = repo(baseFiles());
  install(root);
  const first = sha(hookFile(root));
  const again = install(root);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /unchanged/);
  install(root);
  assert.equal(sha(hookFile(root)), first);
  assert.equal(fs.readdirSync(hooksDir(root)).filter((f) => f.startsWith('pre-commit') && !f.endsWith('.sample')).length, 1, 'no extra files');
});

test('an existing hook is kept, chained and run first; it is never overwritten', () => {
  const root = repo(baseFiles());
  const original = '#!/bin/sh\necho "original ran" >> "$(git rev-parse --absolute-git-dir)/original-ran"\nexit 0\n';
  fs.writeFileSync(hookFile(root), original, { mode: 0o755 });
  const r = install(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /chained/);
  assert.equal(fs.readFileSync(`${hookFile(root)}.guardian-original`, 'utf8'), original, 'byte-identical copy of the user hook');

  stage(root, 'src/c.ts', unrelated('shout'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  const ok = commit(root);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(fs.existsSync(path.join(root, '.git', 'original-ran')), 'the original hook still ran');

  // Installing again keeps the chain.
  assert.match(install(root).stdout, /unchanged/);
  assert.equal(fs.readFileSync(`${hookFile(root)}.guardian-original`, 'utf8'), original);
});

test('a failing original hook stops the commit before the guard runs, with its own output', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), '#!/bin/sh\necho "lint failed" >&2\nexit 1\n', { mode: 0o755 });
  install(root);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const r = commit(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /lint failed/);
  assert.doesNotMatch(r.stderr + r.stdout, /GuardStack guard/);
});

test('install refuses to overwrite when the original cannot be kept, and leaves everything as it was', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(`${hookFile(root)}.guardian-original`, 'something else\n');
  const before = [sha(hookFile(root)), sha(`${hookFile(root)}.guardian-original`)];
  const r = install(root);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /taken too/);
  assert.deepEqual([sha(hookFile(root)), sha(`${hookFile(root)}.guardian-original`)], before);
});

test('uninstall restores the original hook exactly and touches nothing else', () => {
  const root = repo(baseFiles());
  const original = '#!/bin/sh\n# my hook\nexit 0\n';
  fs.writeFileSync(hookFile(root), original, { mode: 0o755 });
  fs.writeFileSync(path.join(hooksDir(root), 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const prePush = sha(path.join(hooksDir(root), 'pre-push'));
  install(root);
  const r = guardian(root, ['hook', 'uninstall']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /restored/);
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), original);
  if (posix) assert.ok((fs.statSync(hookFile(root)).mode & 0o111) !== 0, 'still executable');
  assert.ok(!fs.existsSync(`${hookFile(root)}.guardian-original`));
  assert.equal(sha(path.join(hooksDir(root), 'pre-push')), prePush, 'unrelated hooks untouched');
  assert.match(guardian(root, ['hook', 'uninstall']).stdout, /not a Guardian hook/, 'the restored hook is the user\'s again and is left alone');
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), original);
});

test('uninstall removes a hook that replaced nothing, and leaves a hook that is not Guardian\'s alone', () => {
  const root = repo(baseFiles());
  install(root);
  assert.match(guardian(root, ['hook', 'uninstall']).stdout, /removed/);
  assert.ok(!fs.existsSync(hookFile(root)));

  const foreign = '#!/bin/sh\necho mine\n';
  fs.writeFileSync(hookFile(root), foreign, { mode: 0o755 });
  const r = guardian(root, ['hook', 'uninstall']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /not a Guardian hook/);
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), foreign);
  assert.match(guardian(root, ['hook', 'status']).stdout, /different pre-commit hook exists/);
});

test('a Guardian hook that was edited by hand is not overwritten or deleted without --force', () => {
  const root = repo(baseFiles());
  fs.writeFileSync(hookFile(root), '#!/bin/sh\necho original\n', { mode: 0o755 });
  install(root);
  fs.appendFileSync(hookFile(root), 'echo "my own line"\n');
  const edited = fs.readFileSync(hookFile(root), 'utf8');

  assert.match(guardian(root, ['hook', 'status']).stdout, /MODIFIED/);
  const reinstall = install(root);
  assert.equal(reinstall.status, 2);
  assert.match(reinstall.stderr, /edited by hand/);
  const refused = guardian(root, ['hook', 'uninstall']);
  assert.equal(refused.status, 1);
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), edited);

  const forced = guardian(root, ['hook', 'uninstall', '--force']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(fs.readFileSync(hookFile(root), 'utf8'), '#!/bin/sh\necho original\n');
});

test('core.hooksPath is respected, relative or absolute, and an existing hook there is preserved', () => {
  const rel = repo(baseFiles());
  git(rel, 'config', 'core.hooksPath', '.githooks');
  fs.mkdirSync(path.join(rel, '.githooks'));
  const mine = '#!/bin/sh\nexit 0\n';
  fs.writeFileSync(path.join(rel, '.githooks', 'pre-commit'), mine, { mode: 0o755 });
  const r = install(rel);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /chained/);
  assert.ok(!fs.existsSync(hookFile(rel)), 'the default hooks directory is not used');
  assert.equal(fs.readFileSync(path.join(rel, '.githooks', 'pre-commit.guardian-original'), 'utf8'), mine);
  assert.match(guardian(rel, ['hook', 'status']).stdout, /core\.hooksPath = \.githooks/);
  stage(rel, 'src/b.ts', bodyOf('totalB'));
  assert.notEqual(commit(rel).status, 0, 'the hook in .githooks runs');

  const abs = repo(baseFiles());
  const elsewhere = workspace({}, 'guardian-hooks-');
  git(abs, 'config', 'core.hooksPath', elsewhere);
  assert.equal(install(abs).status, 0);
  assert.ok(fs.existsSync(path.join(elsewhere, 'pre-commit')));
  stage(abs, 'src/b.ts', bodyOf('totalB'));
  assert.notEqual(commit(abs).status, 0);
});

test('a hooks directory shared through the global git configuration is refused unless --shared is given', () => {
  const root = repo(baseFiles());
  const home = workspace({}, 'guardian-home-');
  const shared = path.join(home, 'shared-hooks');
  fs.writeFileSync(path.join(home, '.gitconfig'), `[core]\n\thooksPath = ${shared.replace(/\\/g, '/')}\n`);
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, 'xdg') };
  const refused = guardian(root, ['hook', 'install'], env);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /shared by every repository/);
  assert.ok(!fs.existsSync(path.join(shared, 'pre-commit')));
  const allowed = guardian(root, ['hook', 'install', '--shared'], env);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(fs.existsSync(path.join(shared, 'pre-commit')));
});

test('a repository path with spaces works end to end', () => {
  const root = repo(baseFiles(), 'guardian hook spaced dir ');
  assert.ok(root.includes(' '));
  assert.equal(install(root).status, 0);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const r = commit(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /BLOCKED/);
});

test('non-repositories and a missing git are reported clearly by every hook command', () => {
  const plain = workspace({ 'a.ts': 'export const a = 1;\n' });
  for (const sub of ['install', 'status', 'uninstall']) {
    const r = guardian(plain, ['hook', sub]);
    assert.equal(r.status, 2, sub);
    assert.match(r.stderr, /not inside a git repository/);
  }
  const root = repo(baseFiles());
  const emptyPath = workspace({}, 'guardian-nopath-');
  const noGit = guardian(root, ['hook', 'status'], { PATH: emptyPath });
  assert.equal(noGit.status, 2);
  assert.match(noGit.stderr, /git is not installed|not on PATH|not inside a git repository/);
});

test('bypass: intentional, per commit, recorded, and the next commit is checked again', () => {
  const root = repo(baseFiles());
  install(root);
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const notAReason = commit(root, [], { GUARDIAN_BYPASS: '0' });
  assert.notEqual(notAReason.status, 0, 'GUARDIAN_BYPASS=0 does not bypass');

  const bypassed = commit(root, [], { GUARDIAN_BYPASS: 'hotfix, reviewed by hand' });
  assert.equal(bypassed.status, 0, bypassed.stdout + bypassed.stderr);
  assert.match(bypassed.stderr + bypassed.stdout, /BYPASSED/);
  const log = fs.readFileSync(path.join(root, '.git', 'guardian-bypass.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1);
  assert.equal((JSON.parse(log[0]) as { reason: string }).reason, 'hotfix, reviewed by hand');
  assert.match(guardian(root, ['hook', 'status']).stdout, /Bypasses:\s+1 recorded/);

  // The hook is still installed and the next commit is validated normally.
  stage(root, 'src/c.ts', bodyOf('totalC'));
  const next = commit(root);
  assert.notEqual(next.status, 0);
  assert.match(next.stdout + next.stderr, /BLOCKED/);
});

test('commit -a and commit <path> are judged by the content git will commit, not by the default index', () => {
  const root = repo({ ...baseFiles(), 'src/b.ts': unrelated('shout') });
  install(root);
  write(root, 'src/b.ts', bodyOf('totalB')); // modified, NOT staged
  const all = commit(root, ['-a']);
  assert.notEqual(all.status, 0, all.stdout + all.stderr);
  assert.match(all.stdout + all.stderr, /BLOCKED/);

  const only = commit(root, ['--', 'src/b.ts']);
  assert.notEqual(only.status, 0, only.stdout + only.stderr);
  assert.match(only.stdout + only.stderr, /BLOCKED/);

  // A plain commit of something else ignores the unstaged duplicate.
  stage(root, 'src/c.ts', unrelated('other'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { other } from './c';\nconsole.log(totalA([1]), other('x'));\n");
  const plain = commit(root);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
});

test('when the guard itself cannot run, the commit is stopped with the reason and the bypass instructions', () => {
  const root = repo(baseFiles());
  install(root);
  stage(root, '.guardianrc', '{ this is not json');
  const r = commit(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /could not finish checking/);
  assert.match(r.stdout + r.stderr, /GUARDIAN_BYPASS/);
});

test('if the Guardian command has disappeared the hook says so loudly and, unless required, lets the commit through', () => {
  const root = repo(baseFiles());
  const missing = path.join(os.tmpdir(), 'guardian-definitely-missing', 'cli.js');
  assert.equal(guardian(root, ['hook', 'install'], { GUARDIAN_HOOK_COMMAND: JSON.stringify([process.execPath, missing]) }).status, 0);
  stage(root, 'src/c.ts', unrelated('shout'));
  const emptyPath = workspace({}, 'guardian-nopath-');
  const env = { GUARDIAN_HOOK_COMMAND: JSON.stringify([process.execPath, missing]), PATH: `${emptyPath}${path.delimiter}${path.dirname(process.execPath)}` };
  // The PATH keeps node's directory only so that git can find its sh; guardian is not on it.
  const loose = commit(root, [], env);
  assert.equal(loose.status, 0, loose.stdout + loose.stderr);
  assert.match(loose.stderr + loose.stdout, /NOT checked/);
  const strict = commit(root, [], { ...env, GUARDIAN_HOOK_REQUIRED: '1' });
  assert.notEqual(strict.status, 0);
});

test('the script is portable: LF only, quoted paths, Windows backslashes become forward slashes, quotes are escaped', () => {
  assert.equal(shellQuote('C:\\Program Files\\nodejs\\node.exe'), "'C:/Program Files/nodejs/node.exe'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  const script = hookScript(['C:\\Program Files\\nodejs\\node.exe', 'C:\\tools\\guardian\\cli.js']);
  assert.ok(script.startsWith('#!/bin/sh\n'));
  assert.ok(!script.includes('\r') && !script.includes('\\Program'));
  assert.match(script, /\[ -e 'C:\/Program Files\/nodejs\/node\.exe' \] && \[ -e 'C:\/tools\/guardian\/cli\.js' \]/);
  assert.match(script, /command -v guardian/);
  assert.match(hookScript(undefined), /command -v guardian/);
  assert.equal(hookScript(['/a b/node', '/c/cli.js']), hookScript(['/a b/node', '/c/cli.js']), 'deterministic, so a repeated install is a no-op');
});
