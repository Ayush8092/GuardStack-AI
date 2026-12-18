import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanup, workspace } from './helpers.js';
import { git, guardian, repo } from './git-helpers.js';

after(cleanup);

// Found while auditing Milestone 7: "integrations setup" made a backup of an existing file without saying so, and a local file it created
// (.claude/settings.local.json) was not ignored by git, because a client only sets that up for files it creates itself. These run the real
// CLI. HOME is a throwaway directory so no real client configuration is read or written.

const home = (): string => workspace({}, 'guardian-home-');
const setup = (cwd: string) => guardian(cwd, ['integrations', 'setup', 'claude-code', '--yes', '--instructions'], { HOME: home(), USERPROFILE: home() });
const FILES = { 'src/a.ts': 'export const a = 1;\n', 'CLAUDE.md': '# mine\n' };

test('setup says when it keeps an unmodified copy of a file it changed', () => {
  const root = repo(FILES);
  const run = setup(root);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /kept an unmodified copy: CLAUDE\.md\.guardian-backup/);
  assert.ok(fs.existsSync(path.join(root, 'CLAUDE.md.guardian-backup')));
  assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md.guardian-backup'), 'utf8'), '# mine\n', 'the copy is the original');
});

test('setup warns, without changing git settings, when the local file it wrote is not ignored', () => {
  const root = repo(FILES);
  const run = setup(root);
  assert.match(run.stdout, /note: \.claude[\\/]settings\.local\.json .*git does not ignore it/);
  assert.equal(fs.existsSync(path.join(root, '.git', 'info', 'exclude')) && /settings\.local/.test(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8')), false, 'git settings are not edited');
  assert.equal(run.status, 0, 'the warning never fails setup');
});

test('there is no warning when git already ignores the file, and none outside a git repository', () => {
  const ignored = repo(FILES);
  fs.appendFileSync(path.join(ignored, '.git', 'info', 'exclude'), '.claude/settings.local.json\n');
  assert.doesNotMatch(setup(ignored).stdout, /note: /);
  assert.equal(git(ignored, 'check-ignore', '.claude/settings.local.json').trim(), '.claude/settings.local.json');

  const plain = workspace(FILES);
  const run = setup(plain);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /note: /);
});

test('a repeated setup does not repeat the notices', () => {
  const root = repo(FILES);
  setup(root);
  const again = setup(root);
  assert.match(again.stdout, /already in place/);
  assert.doesNotMatch(again.stdout, /kept an unmodified copy|note: /);
});

// Found while auditing Milestone 7: Cursor listed the shared AGENTS.md block twice (once per scope). With Cursor as the only user, removal
// planned the same edit twice, so "remove cursor" reported success for three entries and then failed on the duplicate.
test('removing Cursor when it is the only client using AGENTS.md removes the block once and succeeds', () => {
  const root = repo({ 'src/a.ts': 'export const a = 1;\n', 'AGENTS.md': '# Agents\nkeep this\n' });
  const env = { HOME: home(), USERPROFILE: home() };
  assert.equal(guardian(root, ['integrations', 'setup', 'cursor', '--yes', '--instructions'], env).status, 0);
  const status = guardian(root, ['integrations', 'status', 'cursor'], env).stdout;
  assert.equal((status.match(/instructions \(project\) in AGENTS\.md/g) ?? []).length, 1, 'listed once');

  const removed = guardian(root, ['integrations', 'remove', 'cursor', '--yes'], env);
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.doesNotMatch(removed.stdout + removed.stderr, /changed after the preview/);
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), '# Agents\nkeep this\n', 'the file is back to its content before setup');
});
