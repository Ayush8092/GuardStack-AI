import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, mock, test } from 'node:test';
import { UnsafeFileError, appendToRegularFile, createFileExclusive } from '../src/core/security/safe-file.js';
import { loadMachineKey } from '../src/db/cache-key.js';
import { checkWindowsAcls, currentUserSid, readSddls } from '../src/db/windows-acl.js';

// Regression tests from the final integration audit. They import only the modules under test, so they run without the
// native and third-party dependencies.

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-audit-')));
const savedState = process.env.GUARDIAN_STATE_HOME;
const realWriteSync = fs.writeSync;
let counter = 0;
const fresh = (): string => {
  const dir = path.join(base, `case-${counter++}`);
  fs.mkdirSync(dir);
  return dir;
};

afterEach(() => {
  mock.restoreAll();
  if (savedState === undefined) delete process.env.GUARDIAN_STATE_HOME;
  else process.env.GUARDIAN_STATE_HOME = savedState;
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

// Wraps fs.writeSync so that each call writes at most `chunk` bytes (0 = writes nothing), which is what a full disk does.
function limitWrites(chunk: number): { calls: () => number } {
  const spy = mock.method(fs, 'writeSync', ((fd: number, data: NodeJS.ArrayBufferView | string, ...rest: unknown[]) => {
    if (chunk === 0) return 0;
    // A string is written as its UTF-8 bytes, so a short write can end in the middle of a character, as a real one can.
    const view = typeof data === 'string' ? Buffer.from(data, 'utf8') : (data as Uint8Array);
    const offset = typeof data === 'string' ? 0 : typeof rest[0] === 'number' ? rest[0] : 0;
    const length = typeof data === 'string' ? view.byteLength : typeof rest[1] === 'number' ? rest[1] : view.byteLength - offset;
    return realWriteSync(fd, view, offset, Math.min(length, chunk));
  }) as typeof fs.writeSync);
  return { calls: () => spy.mock.callCount() };
}

test('createFileExclusive writes the whole text when the system accepts only a few bytes per call', () => {
  const dir = fresh();
  const text = 'abcdefghij'.repeat(10);
  const writes = limitWrites(7);
  assert.equal(createFileExclusive(dir, 'out.txt', text, 0o600), true);
  assert.ok(writes.calls() > 1, 'the text needed several write calls');
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), text);
});

test('createFileExclusive counts bytes, not characters, when it writes text outside ASCII', () => {
  const dir = fresh();
  const text = 'é€😀'.repeat(20);
  limitWrites(5);
  assert.equal(createFileExclusive(dir, 'wide.txt', text, 0o600), true);
  assert.equal(fs.readFileSync(path.join(dir, 'wide.txt'), 'utf8'), text);
});

test('createFileExclusive fails, and removes what it created, when nothing can be written', () => {
  const dir = fresh();
  limitWrites(0);
  assert.throws(() => createFileExclusive(dir, 'out.txt', 'content', 0o600), (err: unknown) => err instanceof UnsafeFileError && /completely/.test(err.message));
  mock.restoreAll();
  assert.equal(fs.existsSync(path.join(dir, 'out.txt')), false, 'a file that could not be written is not left behind as if it were created');
});

test('appendToRegularFile writes the whole addition across short writes', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  limitWrites(3);
  assert.equal(appendToRegularFile(dir, '.gitignore', 1024, () => '.guardian/\n*.db\n'), true);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\n.guardian/\n*.db\n');
});

test('appendToRegularFile reports an incomplete write as an error, not as success', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  limitWrites(0);
  assert.throws(() => appendToRegularFile(dir, '.gitignore', 1024, () => '.guardian/\n'), UnsafeFileError);
});

test('a key directory whose name starts with two dots inside the workspace is still recognised as inside it', () => {
  const workspace = fresh();
  const state = path.join(workspace, '..state');
  process.env.GUARDIAN_STATE_HOME = state;
  assert.equal(loadMachineKey(workspace), null, 'no key may be established inside the workspace');
  assert.equal(fs.existsSync(path.join(state, 'cache-key')), false, 'and none may be written there');
});

test('a key directory next to the workspace is accepted (the check is not over-broad)', { skip: process.platform === 'win32' && 'Windows needs its ACL inspection' }, () => {
  const workspace = fresh();
  const state = path.join(base, `state-${counter++}`);
  process.env.GUARDIAN_STATE_HOME = state;
  const key = loadMachineKey(workspace);
  assert.ok(key && key.length === 32);
});

// The positive counterpart of the real-ACL rejection tests (cache-key-windows.test.ts, windows-acl-reparse.test.ts): on Windows the POSIX test above is
// skipped, so nothing else proves that a legitimate private key directory beside the workspace is ACCEPTED by the real ACL check (not stubbed). It uses
// the real icacls.exe and the production checkWindowsAcls(); if the ACL cannot be set or read, it FAILS with the tool's own message instead of skipping.
// REQUIRED by the Windows evidence gate (REQUIRED_WINDOWS_ACL_POSITIVE in scripts/assert-windows-evidence.mjs, 1 of the 45 tests; see docs/QUALITY-AND-VERIFICATION.md): a skip fails the gate. Keep backslashes and '#' out of the name: the TAP reporter escapes them.
const real = process.platform === 'win32' ? false : 'these tests use the Windows ACL tools';
const icacls = (...args: string[]): void => {
  try {
    execFileSync('icacls.exe', args, { stdio: 'pipe', windowsHide: true });
  } catch (err) {
    const e = err as { message?: string; stdout?: Buffer; stderr?: Buffer };
    const output = `${e.stdout?.toString('utf8') ?? ''} ${e.stderr?.toString('utf8') ?? ''}`.trim().replace(/\s+/g, ' ').slice(0, 500);
    assert.fail(`icacls.exe ${args.map((a) => (a === args[0] ? '<state directory>' : a)).join(' ')} failed: ${e.message?.split('\n')[0] ?? err}${output ? `; output: ${output}` : ''}`);
  }
};

test('real Windows: a private key directory next to the workspace is accepted and the key is written there, not in the workspace', { skip: real }, (t) => {
  const workspace = fresh();
  const state = path.join(base, `state-${counter++}`);
  const userSid = currentUserSid();
  const trusted = [userSid, 'S-1-5-18', 'S-1-5-32-544'];
  try {
    process.env.GUARDIAN_STATE_HOME = state;
    fs.mkdirSync(state);
    // Private to the current user, SYSTEM and Administrators only; nothing inherited from %TEMP%, nothing granted to Everyone, Users or Authenticated Users.
    icacls(state, '/inheritance:r', '/grant:r', `*${userSid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F', '/grant:r', '*S-1-5-32-544:(OI)(CI)F');

    // The ACL as it is now, read back from the real directory: protected (no inheritance) and no allow entry for anybody else.
    const [sddl] = readSddls([state]);
    t.diagnostic(`ACL of the sibling state directory (SDDL): ${sddl}`);
    assert.match(sddl, /D:[A-Z]*P/, `inheritance must be removed (a protected DACL); SDDL: ${sddl}`);
    const dacl = sddl.slice(sddl.indexOf('D:'));
    const trustees = [...dacl.matchAll(/\(([^()]*)\)/g)].map((m) => m[1].split(';')).filter((f) => ['A', 'OA', 'XA', 'ZA'].includes(f[0]) && !/IO/.test(f[1])).map((f) => f[5]);
    // SDDL writes the built-in Administrator account (RID 500) as LA, which production resolves the same way.
    const known = new Set([...trusted, 'SY', 'BA', ...(userSid.endsWith('-500') ? ['LA'] : [])]);
    assert.ok(trustees.length > 0, `the directory has no allow entry at all; SDDL: ${sddl}`);
    for (const trustee of trustees) assert.ok(known.has(trustee), `untrusted principal ${trustee} has an allow entry; SDDL: ${sddl}`);
    for (const wide of ['WD', 'BU', 'AU', 'IU', 'S-1-1-0', 'S-1-5-32-545', 'S-1-5-11']) assert.ok(!trustees.includes(wide), `${wide} must not have an allow entry; SDDL: ${sddl}`);

    // The production check, not a stub, accepts it.
    assert.equal(checkWindowsAcls([{ path: state, what: 'the key directory' }]), null, 'the real ACL check must accept this directory');

    const key = loadMachineKey(workspace);
    assert.ok(key && key.length === 32, 'a 32-byte key must be returned for a private directory next to the workspace');
    const keyFile = path.join(state, 'cache-key');
    assert.ok(fs.existsSync(keyFile), 'the key file must be in the sibling state directory');
    assert.equal(checkWindowsAcls([{ path: keyFile, what: 'cache-key' }]), null, 'and the key file that was created there must pass the real ACL check too');
    const inWorkspace = fs.readdirSync(workspace, { recursive: true }).map(String).filter((entry) => path.basename(entry) === 'cache-key');
    assert.deepEqual(inWorkspace, [], 'no key file may be written inside the workspace');
    t.diagnostic('key created outside the workspace: true');
  } finally {
    if (savedState === undefined) delete process.env.GUARDIAN_STATE_HOME;
    else process.env.GUARDIAN_STATE_HOME = savedState;
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
