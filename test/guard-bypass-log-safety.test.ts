import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { BYPASS_LOG, readBypasses, recordBypass } from '../src/core/validation/guard.js';
import { cleanup, fileSymlinksWork, hardLinksWork, workspace, write } from './helpers.js';
import { GIT_EXECUTABLE, HOOK_COMMAND, baseFiles, bodyOf, guardian, repo, stage } from './git-helpers.js';

after(cleanup);

// recordBypass() appends to <git dir>/guardian-bypass.log. The git directory is not trusted to hold only what GuardStack put there: a
// symbolic link, a hard link or a directory at that name must never make the append land somewhere else (or fail the commit).

const VICTIM_TEXT = 'precious content that must stay exactly as it is\n';
const logPath = (root: string): string => path.join(root, '.git', BYPASS_LOG);
const victimIn = (): { dir: string; victim: string } => {
  const dir = workspace({ 'victim.txt': VICTIM_TEXT }, 'guardian-bypass-victim-');
  return { dir, victim: path.join(dir, 'victim.txt') };
};
const read = (file: string): string => fs.readFileSync(file, 'utf8');
const NOW = new Date('2026-11-28T10:00:00.000Z');
// Whether two paths name the SAME file. Comparing path strings is wrong on Windows, where one file has several spellings (8.3 short names such as RUNNER~1 against
// runneradmin, case differences) and fs.realpathSync() does not expand short names. The file's identity (volume and file index) does not depend on the spelling.
// Both files must exist: a missing file is an error, never "different". A file system that reports no file index falls back to the native real path.
const sameFile = (a: string, b: string): boolean => {
  const x = fs.statSync(a, { bigint: true });
  const y = fs.statSync(b, { bigint: true });
  if (x.ino !== 0n && y.ino !== 0n) return x.dev === y.dev && x.ino === y.ino;
  const [nx, ny] = [fs.realpathSync.native(a), fs.realpathSync.native(b)];
  return process.platform === 'win32' ? nx.toLowerCase() === ny.toLowerCase() : nx === ny;
};

test('a normal bypass creates the log (private mode where the platform has modes) and appends one JSON line per call', async () => {
  const root = repo(baseFiles());
  const first = await recordBypass(root, 'hotfix, reviewed by hand', NOW);
  assert.equal(first.problem, undefined);
  assert.ok(first.file, 'the log file that was written is reported');
  assert.equal(sameFile(first.file as string, logPath(root)), true, `the reported file must be the log in the git directory; reported ${first.file}, expected ${logPath(root)}`);
  const second = await recordBypass(root, 'second reason', NOW);
  assert.equal(second.problem, undefined);
  const lines = read(logPath(root)).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { at: string; head: string; reason: string });
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => l.reason), ['hotfix, reviewed by hand', 'second reason']);
  assert.equal(lines[0]!.at, NOW.toISOString());
  assert.match(lines[0]!.head, /^[0-9a-f]{7,}$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(logPath(root)).mode & 0o777, 0o600);
  assert.deepEqual(await readBypasses(root), { file: first.file, count: 2 });
});

test('a log that already exists as a regular file is appended to, not replaced', async () => {
  const root = repo(baseFiles());
  fs.writeFileSync(logPath(root), '{"at":"2026-01-01T00:00:00.000Z","head":"abc1234","reason":"earlier"}\n');
  const r = await recordBypass(root, 'later', NOW);
  assert.equal(r.problem, undefined);
  const lines = read(logPath(root)).split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /"earlier"/);
  assert.match(lines[1]!, /"later"/);
});

test('a symbolic link at the log name is refused and its target is not written', { skip: fileSymlinksWork }, async () => {
  const root = repo(baseFiles());
  const { victim } = victimIn();
  fs.symlinkSync(victim, logPath(root));
  const r = await recordBypass(root, 'should not be written through the link', NOW);
  assert.equal(r.file, undefined);
  assert.match(r.problem ?? '', /symbolic link/);
  assert.equal(read(victim), VICTIM_TEXT, 'the link target is untouched');
  assert.equal(fs.lstatSync(logPath(root)).isSymbolicLink(), true, 'the link itself is left as it was');
});

test('a dangling symbolic link at the log name is refused and its target is never created', { skip: fileSymlinksWork }, async () => {
  const root = repo(baseFiles());
  const { dir } = victimIn();
  const missing = path.join(dir, 'does-not-exist.txt');
  fs.symlinkSync(missing, logPath(root));
  const r = await recordBypass(root, 'dangling', NOW);
  assert.match(r.problem ?? '', /symbolic link/);
  assert.equal(fs.existsSync(missing), false, 'nothing was created at the far end of the link');
});

test('a symbolic link to a file inside the repository is refused too', { skip: fileSymlinksWork }, async () => {
  const root = repo(baseFiles());
  const inside = path.join(root, 'src', 'a.ts');
  const before = read(inside);
  fs.symlinkSync(inside, logPath(root));
  const r = await recordBypass(root, 'inside', NOW);
  assert.match(r.problem ?? '', /symbolic link/);
  assert.equal(read(inside), before);
});

test('a hard link at the log name is refused and the other name is not written', { skip: hardLinksWork }, async () => {
  const root = repo(baseFiles());
  const { victim } = victimIn();
  fs.linkSync(victim, logPath(root));
  const r = await recordBypass(root, 'hard link', NOW);
  assert.equal(r.file, undefined);
  assert.match(r.problem ?? '', /hard link/);
  assert.equal(read(victim), VICTIM_TEXT);
});

test('a directory at the log name is refused', async () => {
  const root = repo(baseFiles());
  fs.mkdirSync(logPath(root));
  const r = await recordBypass(root, 'directory', NOW);
  assert.equal(r.file, undefined);
  assert.match(r.problem ?? '', /not a regular file/);
  assert.equal(fs.statSync(logPath(root)).isDirectory(), true);
});

test('a log that has grown past the cap is refused instead of growing without limit', async () => {
  const root = repo(baseFiles());
  fs.writeFileSync(logPath(root), 'x'.repeat(1024 * 1024 + 1));
  const r = await recordBypass(root, 'too big', NOW);
  assert.match(r.problem ?? '', /too large/);
  assert.equal(fs.statSync(logPath(root)).size, 1024 * 1024 + 1, 'nothing was appended');
});

test('readBypasses does not read through a symbolic link and says why', { skip: fileSymlinksWork }, async () => {
  const root = repo(baseFiles());
  const { victim } = victimIn();
  fs.writeFileSync(victim, 'a\nb\nc\n');
  fs.symlinkSync(victim, logPath(root));
  const r = await readBypasses(root);
  assert.ok(r, 'the problem is reported, not hidden');
  assert.equal(r.count, 0, 'the lines behind the link were not counted');
  assert.match(r.problem ?? '', /symbolic link/);
});

test('readBypasses says nothing when there is no log', async () => {
  const root = repo(baseFiles());
  assert.equal(await readBypasses(root), undefined);
});

// ---- Through the installed hook -------------------------------------------------------------------------------------------------------

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const commit = (root: string, env: Record<string, string>) =>
  spawnSync(GIT_EXECUTABLE, [...IDENTITY, 'commit', '-q', '-m', 'change'], { cwd: root, encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND), ...env } as NodeJS.ProcessEnv });

test('hook: a symlinked log does not stop the documented bypass, warns that nothing was recorded, and writes nothing through the link', { skip: fileSymlinksWork }, () => {
  const root = repo(baseFiles());
  assert.equal(guardian(root, ['hook', 'install']).status, 0);
  write(root, '.guardianrc', '{ this is not json');
  stage(root, 'src/b.ts', bodyOf('totalB'));
  const { victim } = victimIn();
  fs.symlinkSync(victim, logPath(root));
  const head = (): string => spawnSync(GIT_EXECUTABLE, ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const before = head();

  const r = commit(root, { GUARDIAN_BYPASS: 'config is broken, fixing next' });
  const said = r.stdout + r.stderr;
  assert.equal(r.status, 0, said);
  assert.notEqual(head(), before, 'the bypass still lets the commit through');
  assert.match(said, /BYPASSED/);
  assert.match(said, /could not be recorded/);
  assert.match(said, /symbolic link/);
  assert.equal(read(victim), VICTIM_TEXT, 'nothing was appended through the link');
});

test('hook status reports an unreadable bypass log instead of ignoring it', { skip: fileSymlinksWork }, () => {
  const root = repo(baseFiles());
  assert.equal(guardian(root, ['hook', 'install']).status, 0);
  const { victim } = victimIn();
  fs.symlinkSync(victim, logPath(root));
  const r = guardian(root, ['hook', 'status']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Bypasses:\s+NOT READ/);
  assert.match(r.stdout, /symbolic link/);
});
