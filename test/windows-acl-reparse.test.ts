import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { loadMachineKey } from '../src/db/cache-key.js';
import { checkWindowsAcls, currentUserSid } from '../src/db/windows-acl.js';
import { cleanup, workspace } from './helpers.js';

// Gaps left by cache-key-windows.test.ts, which covers the ACL DECISION (aclProblem) thoroughly with SDDL strings and the real-Windows cases for
// Everyone: (1) a key directory that is a reparse point (a junction needs no privilege), (2) a principal other than Everyone on a REAL ACL
// (BUILTIN\Users, the group every local account belongs to), (3) an ACL inspection that fails on the real tools must be refused, not assumed safe.
// (1) runs everywhere (a junction is a plain symbolic link elsewhere, and the ACL reader is stubbed as in cache-key-windows.test.ts); (2) and (3)
// use the real ACL tools and run on Windows only. The Windows evidence gate requires all three to have run (REQUIRED_WINDOWS_ACL_REPARSE).
// Keep backslashes and '#' out of these test names: the TAP reporter escapes them (\\ and \#), and the gate matches names exactly.

const saved = process.env.GUARDIAN_STATE_HOME;
const home = workspace({}, 'guardian-winacl-');
let counter = 0;
let state = '';
beforeEach(() => {
  state = path.join(home, `state-${counter++}`);
  process.env.GUARDIAN_STATE_HOME = state;
});
afterEach(() => {
  fs.rmSync(state, { recursive: true, force: true });
});
after(() => {
  if (saved === undefined) delete process.env.GUARDIAN_STATE_HOME;
  else process.env.GUARDIAN_STATE_HOME = saved;
  cleanup();
});

const asWindows = { platform: 'win32' as const, acl: (): string | null => null };

test('Windows: a key directory that is a junction pointing into the workspace is refused, and no key is written through it', () => {
  const root = workspace({ 'inside/keep.txt': 'x' });
  try {
    fs.symlinkSync(path.join(root, 'inside'), state, 'junction'); // the path GUARDIAN_STATE_HOME names is a link into the workspace
  } catch (err) {
    return void assert.fail(`a junction could not be created here (${(err as NodeJS.ErrnoException).code}); this must be investigated, not skipped`);
  }
  assert.equal(loadMachineKey(root, asWindows), null, 'the key directory resolves into the workspace, so no key may be established');
  assert.deepEqual(fs.readdirSync(path.join(root, 'inside')), ['keep.txt'], 'no key file appeared inside the workspace');
});

const real = process.platform === 'win32' ? false : 'these tests use the real Windows ACL tools';

test('real Windows: a directory that the local Users group (S-1-5-32-545) can read is refused, not only Everyone', { skip: real }, () => {
  fs.mkdirSync(state, { recursive: true });
  execFileSync('icacls.exe', [state, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F', '/grant', '*S-1-5-32-545:(OI)(CI)R'], { stdio: 'ignore', windowsHide: true });
  const problem = checkWindowsAcls([{ path: state, what: 'the key directory' }]);
  assert.match(problem ?? '', /accessible to other users/);
  assert.equal(loadMachineKey(workspace()), null, 'no key is created in a directory other local accounts can read');
  assert.equal(fs.existsSync(path.join(state, 'cache-key')), false);
});

test('real Windows: an ACL that cannot be read (the path does not exist) is reported as not verified, never as private', { skip: real }, () => {
  const problem = checkWindowsAcls([{ path: path.join(home, 'does-not-exist'), what: 'the key directory' }]);
  assert.match(problem ?? '', /could not be verified/);
});
