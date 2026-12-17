import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MARKER, MAX_HOOK_BYTES, hookScript, inspectHook, installHook, uninstallHook, type HookLocation } from '../src/core/hooks/hooks.js';
import { cleanup, fileSymlinksWork, hardLinksWork, workspace } from './helpers.js';

// inspectHook() used to read the hook with an unbounded fs.readFileSync BEFORE looking at what the path was: a symbolic link was followed to its target
// (any size, any file), a FIFO blocked the read for ever, and a very large hook was read whole. The path is now inspected first (lstat): a link or a
// non-regular file is classified "foreign" without being opened, and a regular file is read through readRegularFileBounded with a MAX_HOOK_BYTES limit.
// The directory that holds the hook is NOT required to be link-free (core.hooksPath may be reached through a link).
// Link tests use REAL links on the machine running them; if it cannot make one the test is skipped, and a skip is an environment limitation, not evidence.

after(cleanup);

const HOOKS = pathToFileURL(path.resolve('src/core/hooks/hooks.ts')).href;
const command = undefined;

function location(hooksDirOverride?: string): { loc: HookLocation; dir: string } {
  const repoRoot = workspace();
  const gitDir = path.join(repoRoot, '.git');
  const hooksDir = hooksDirOverride ?? path.join(gitDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const loc = { repoRoot, gitDir, hooksDir, hookFile: path.join(hooksDir, 'pre-commit'), originalFile: path.join(hooksDir, 'pre-commit.guardian-original') } as unknown as HookLocation;
  return { loc, dir: hooksDir };
}

// Runs inspectHook in a child process with a hard timeout, so a regression that blocks on a FIFO is a failed test, not a hung run.
function probe(loc: HookLocation): { timedOut: boolean; kind?: string } {
  const script = `import { inspectHook } from ${JSON.stringify(HOOKS)}; process.stdout.write(inspectHook(JSON.parse(process.argv[1]), undefined).kind);`;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify(loc)], { encoding: 'utf8', timeout: 15_000 });
  const timedOut = run.error !== undefined && (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  return { timedOut, ...(timedOut || run.status !== 0 ? {} : { kind: run.stdout }) };
}

const fifoSkip: string | false = (() => {
  if (process.platform === 'win32') return 'FIFOs do not exist on Windows';
  const d = workspace();
  return spawnSync('mkfifo', [path.join(d, 'f')]).status === 0 ? false : 'mkfifo is not available here';
})();

describe('inspectHook: the states that must not change', () => {
  test('no hook: not-installed', () => {
    const { loc } = location();
    assert.deepEqual(inspectHook(loc, command), { kind: 'not-installed', orphanedOriginal: false });
  });

  test('Guardian\'s own hook: installed and current; hand-edited: modified; someone else\'s: foreign', () => {
    const { loc } = location();
    installHook(loc, command);
    const state = inspectHook(loc, command);
    assert.equal(state.kind, 'installed');
    assert.equal(state.kind === 'installed' && state.current, true);
    fs.appendFileSync(loc.hookFile, '# edited\n');
    assert.equal(inspectHook(loc, command).kind, 'modified');
    fs.writeFileSync(loc.hookFile, '#!/bin/sh\necho mine\n');
    assert.equal(inspectHook(loc, command).kind, 'foreign');
  });

  test('a hook of exactly MAX_HOOK_BYTES is still read (Guardian\'s marker is found)', () => {
    const { loc } = location();
    const head = `#!/bin/sh\n${MARKER}\n`;
    fs.writeFileSync(loc.hookFile, head + '#'.repeat(MAX_HOOK_BYTES - head.length));
    assert.equal(fs.statSync(loc.hookFile).size, MAX_HOOK_BYTES);
    assert.equal(inspectHook(loc, command).kind, 'modified', 'read, carries the marker, checksum does not match');
  });

  test('core.hooksPath reached through a link: the hook in it is still inspected, installed and uninstalled', { skip: fileSymlinksWork }, () => {
    const real = path.join(workspace(), 'shared-hooks');
    fs.mkdirSync(real);
    const via = path.join(workspace(), 'hooks-link');
    fs.symlinkSync(real, via, process.platform === 'win32' ? 'junction' : 'dir');
    const { loc } = location(via);
    assert.equal(installHook(loc, command).outcome, 'installed');
    assert.equal(inspectHook(loc, command).kind, 'installed');
    assert.ok(fs.existsSync(path.join(real, 'pre-commit')), 'the file is in the real directory');
    assert.equal(uninstallHook(loc, command).outcome, 'removed');
    assert.equal(fs.existsSync(path.join(real, 'pre-commit')), false);
  });
});

describe('inspectHook: a path that is not a small regular file is foreign and is never read through', () => {
  test('a symbolic link to a file that carries Guardian\'s hook is foreign; the target is not read, changed or deleted by inspect, uninstall or --force', { skip: fileSymlinksWork }, () => {
    const { loc } = location();
    const target = path.join(workspace(), 'real-hook');
    const body = hookScript(command);
    fs.writeFileSync(target, body);
    fs.symlinkSync(target, loc.hookFile, 'file');
    assert.equal(inspectHook(loc, command).kind, 'foreign');
    assert.equal(uninstallHook(loc, command).outcome, 'foreign');
    assert.equal(uninstallHook(loc, command, { force: true }).outcome, 'foreign');
    assert.equal(fs.lstatSync(loc.hookFile).isSymbolicLink(), true, 'the link itself is untouched');
    assert.equal(fs.readFileSync(target, 'utf8'), body, 'the target is byte for byte what it was');
  });

  test('a dangling symbolic link is foreign (as before) and uninstall leaves it', { skip: fileSymlinksWork }, () => {
    const { loc } = location();
    fs.symlinkSync(path.join(workspace(), 'nowhere'), loc.hookFile, 'file');
    assert.equal(inspectHook(loc, command).kind, 'foreign');
    assert.equal(uninstallHook(loc, command).outcome, 'foreign');
    assert.equal(fs.lstatSync(loc.hookFile).isSymbolicLink(), true);
  });

  test('installing over a linked hook moves the LINK aside and leaves its target alone', { skip: fileSymlinksWork }, () => {
    const { loc } = location();
    const target = path.join(workspace(), 'users-hook');
    fs.writeFileSync(target, '#!/bin/sh\necho users\n');
    fs.symlinkSync(target, loc.hookFile, 'file');
    assert.equal(installHook(loc, command).outcome, 'chained');
    assert.equal(fs.readFileSync(target, 'utf8'), '#!/bin/sh\necho users\n');
    assert.equal(fs.lstatSync(loc.originalFile).isSymbolicLink(), true, 'the link was moved, not followed');
    assert.equal(fs.lstatSync(loc.hookFile).isSymbolicLink(), false);
    assert.equal(uninstallHook(loc, command).outcome, 'restored');
    assert.equal(fs.readFileSync(target, 'utf8'), '#!/bin/sh\necho users\n');
  });

  test('a symbolic link to a FIFO does not block inspection', { skip: fileSymlinksWork || fifoSkip }, () => {
    const { loc } = location();
    const fifo = path.join(workspace(), 'fifo');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    fs.symlinkSync(fifo, loc.hookFile);
    const r = probe(loc);
    assert.equal(r.timedOut, false, 'inspection must not open the FIFO');
    assert.equal(r.kind, 'foreign');
  });

  test('a FIFO as the hook does not block inspection and is foreign', { skip: fifoSkip }, () => {
    const { loc } = location();
    assert.equal(spawnSync('mkfifo', [loc.hookFile]).status, 0);
    const r = probe(loc);
    assert.equal(r.timedOut, false, 'inspection must not open the FIFO');
    assert.equal(r.kind, 'foreign');
  });

  test('an oversized hook (a large binary or script, even one that starts with the marker) is foreign and is not read', () => {
    const { loc } = location();
    fs.writeFileSync(loc.hookFile, `#!/bin/sh\n${MARKER}\n` + '#'.repeat(MAX_HOOK_BYTES)); // one block over the limit
    assert.ok(fs.statSync(loc.hookFile).size > MAX_HOOK_BYTES);
    assert.equal(inspectHook(loc, command).kind, 'foreign');
    assert.equal(uninstallHook(loc, command, { force: true }).outcome, 'foreign');
    assert.ok(fs.statSync(loc.hookFile).size > MAX_HOOK_BYTES, 'left untouched');
    assert.equal(installHook(loc, command).outcome, 'chained', 'it is kept as the original, like any other foreign hook');
    assert.ok(fs.statSync(loc.originalFile).size > MAX_HOOK_BYTES);
  });

  test('a very large hook is classified without being read into memory', () => {
    const { loc } = location();
    const fd = fs.openSync(loc.hookFile, 'w');
    fs.ftruncateSync(fd, 512 * 1024 * 1024);
    fs.closeSync(fd);
    const r = probe(loc);
    assert.equal(r.timedOut, false);
    assert.equal(r.kind, 'foreign');
  });

  test('a directory at the hook path is foreign (it used to throw EISDIR)', () => {
    const { loc } = location();
    fs.mkdirSync(loc.hookFile);
    assert.equal(inspectHook(loc, command).kind, 'foreign');
    assert.equal(uninstallHook(loc, command).outcome, 'foreign');
    assert.equal(fs.statSync(loc.hookFile).isDirectory(), true);
  });

  test('a hard-linked hook is foreign: it is not read as Guardian\'s and uninstall leaves it', { skip: hardLinksWork }, () => {
    const { loc, dir } = location();
    const other = path.join(workspace(), 'other-name');
    fs.writeFileSync(other, hookScript(command));
    fs.linkSync(other, loc.hookFile);
    assert.equal(fs.statSync(loc.hookFile).nlink, 2);
    assert.equal(inspectHook(loc, command).kind, 'foreign');
    assert.equal(uninstallHook(loc, command, { force: true }).outcome, 'foreign');
    assert.equal(fs.readFileSync(other, 'utf8'), hookScript(command));
    assert.deepEqual(fs.readdirSync(dir), ['pre-commit']);
  });
});
