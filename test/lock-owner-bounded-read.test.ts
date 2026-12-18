import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { cleanup, fileSymlinksWork, hardLinksWork, workspace } from './helpers.js';

// readLockOwner() used to open the record with O_NOFOLLOW | O_NONBLOCK. Neither flag exists on Windows, so there a symlink at owner.json WAS followed
// (reproduced: an outside canary file returned a valid owner), a hard-linked record was accepted everywhere, and the size check was made after the open.
// It now reads through readRegularFileBounded: the path is lstat'ed first (links, FIFOs, devices and directories are refused without being opened), the
// opened descriptor must be the inspected single-link regular file, at most 4 KiB is read, the bytes must be strict UTF-8, and for a lock DIRECTORY the
// directory itself must not be a link. Each probe runs in a child process with a hard timeout, so a regression is a failed test and not a hung test run.
//
// The link tests use REAL links created on the machine running the tests: never forcePlatform('win32') or a mocked platform. If the machine cannot create
// the link (a Windows account without the symlink privilege, say) the test is SKIPPED, and a skip is an environment limitation, NOT security evidence.
// On Windows CI the evidence gate (scripts/assert-windows-evidence.mjs) requires the Windows link tests below to have RUN and passed.

after(cleanup);

const LOCK = pathToFileURL(path.resolve('src/integrations/lock.ts')).href;
const RECORD = { pid: 4242, host: 'example-host', token: 'abc123', createdAt: 1_700_000_000_000 };

function probe(target: string): { status: number | null; timedOut: boolean; owner: unknown } {
  const script = `import { readLockOwner } from ${JSON.stringify(LOCK)}; process.stdout.write(JSON.stringify(readLockOwner(process.argv[1]) ?? null));`;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, target], { encoding: 'utf8', timeout: 15_000 });
  const timedOut = run.error !== undefined && (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  return { status: run.status, timedOut, owner: timedOut || run.status !== 0 ? undefined : (JSON.parse(run.stdout) as unknown) };
}

const fifoWorks = process.platform !== 'win32' && (() => {
  try {
    const d = workspace();
    require_mkfifo(path.join(d, 'f'));
    return true;
  } catch {
    return false;
  }
})();
function require_mkfifo(file: string): void {
  const r = spawnSync('mkfifo', [file]);
  if (r.status !== 0) throw new Error('mkfifo unavailable');
}

// A directory link can be created by a Windows account without the symlink privilege only as a junction; the test uses the kind the platform allows.
const dirLinkSkip: string | false = (() => {
  const base = workspace();
  try {
    fs.mkdirSync(path.join(base, 't'));
    fs.symlinkSync(path.join(base, 't'), path.join(base, 'l'), process.platform === 'win32' ? 'junction' : 'dir');
    return false;
  } catch {
    return 'this platform cannot create a directory link here (environment limitation, NOT evidence)';
  }
})();

describe('readLockOwner reads only a small regular file', () => {
  test('a valid record in a lock directory is read', () => {
    const dir = path.join(workspace(), 'lock');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(RECORD));
    assert.deepEqual((probe(dir).owner as { pid: number }).pid, 4242);
  });

  test('a valid record in a lock FILE is read', () => {
    const file = path.join(workspace(), 'lock');
    fs.writeFileSync(file, JSON.stringify(RECORD));
    assert.equal((probe(file).owner as { token: string }).token, 'abc123');
  });

  test('an oversized record is "owner unknown", not read', () => {
    const file = path.join(workspace(), 'lock');
    fs.writeFileSync(file, JSON.stringify({ ...RECORD, padding: 'x'.repeat(10_000) }));
    assert.equal(probe(file).owner, null);
  });

  test('a FIFO planted as owner.json does not block: the owner is unknown, and the answer comes at once', { skip: fifoWorks ? false : 'mkfifo is not available here' }, () => {
    const dir = path.join(workspace(), 'lock');
    fs.mkdirSync(dir);
    require_mkfifo(path.join(dir, 'owner.json'));
    const r = probe(dir);
    assert.equal(r.timedOut, false, 'the read must not block on a FIFO');
    assert.equal(r.owner, null);
  });

  test('a symbolic link as owner.json is not followed, on every platform including Windows', { skip: fileSymlinksWork }, () => {
    const base = workspace();
    const outside = path.join(base, 'outside-canary.json');
    fs.writeFileSync(outside, JSON.stringify(RECORD)); // a perfectly valid owner record, outside the lock
    const dir = path.join(base, 'lock');
    fs.mkdirSync(dir);
    fs.symlinkSync(outside, path.join(dir, 'owner.json'), 'file');
    assert.equal(fs.lstatSync(path.join(dir, 'owner.json')).isSymbolicLink(), true, 'the fixture really is a symbolic link');
    assert.equal(probe(outside).owner !== null, true, 'control: the canary itself is a readable record, so null below is the link being refused');
    const r = probe(dir);
    assert.equal(r.timedOut, false);
    assert.equal(r.owner, null);
  });

  test('a symbolic link as the lock FILE itself is not followed', { skip: fileSymlinksWork }, () => {
    const base = workspace();
    const outside = path.join(base, 'outside-canary.json');
    fs.writeFileSync(outside, JSON.stringify(RECORD));
    const lock = path.join(base, 'lock');
    fs.symlinkSync(outside, lock, 'file');
    assert.equal(probe(lock).owner, null);
  });

  test('a lock DIRECTORY that is itself a link (junction on Windows) to a directory holding a valid record is not followed', { skip: dirLinkSkip }, () => {
    const base = workspace();
    const outsideDir = path.join(base, 'outside-dir');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'owner.json'), JSON.stringify(RECORD));
    const lock = path.join(base, 'lock');
    fs.symlinkSync(outsideDir, lock, process.platform === 'win32' ? 'junction' : 'dir'); // a junction needs no privilege on Windows
    assert.equal(fs.lstatSync(lock).isSymbolicLink(), true, 'Node reports the link (junction included) as a symbolic link');
    assert.equal(probe(lock).owner, null);
  });

  test('a hard-linked owner record in a lock directory is "owner unknown"', { skip: hardLinksWork }, () => {
    const base = workspace();
    const dir = path.join(base, 'lock');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(RECORD));
    assert.equal((probe(dir).owner as { pid: number }).pid, 4242, 'control: with one link the record is read');
    fs.linkSync(path.join(dir, 'owner.json'), path.join(base, 'second-name.json'));
    assert.equal(fs.statSync(path.join(dir, 'owner.json')).nlink, 2);
    assert.equal(probe(dir).owner, null);
  });

  test('a hard-linked lock FILE is "owner unknown"', { skip: hardLinksWork }, () => {
    const base = workspace();
    const lock = path.join(base, 'lock');
    fs.writeFileSync(lock, JSON.stringify(RECORD));
    fs.linkSync(lock, path.join(base, 'second-name.json'));
    assert.equal(probe(lock).owner, null);
  });

  test('a record of exactly 4096 bytes is read; one byte more is not', () => {
    const base = workspace();
    const body = JSON.stringify({ ...RECORD, padding: '' });
    const exact = path.join(base, 'exact');
    fs.writeFileSync(exact, JSON.stringify({ ...RECORD, padding: 'x'.repeat(4096 - body.length) }));
    assert.equal(fs.statSync(exact).size, 4096);
    assert.equal((probe(exact).owner as { token: string }).token, 'abc123');
    const over = path.join(base, 'over');
    fs.writeFileSync(over, JSON.stringify({ ...RECORD, padding: 'x'.repeat(4097 - body.length) }));
    assert.equal(fs.statSync(over).size, 4097);
    assert.equal(probe(over).owner, null);
  });

  test('a very large record is refused without being read into memory (the answer is null, quickly)', () => {
    const file = path.join(workspace(), 'lock');
    const fd = fs.openSync(file, 'w');
    fs.ftruncateSync(fd, 512 * 1024 * 1024); // a 512 MiB sparse file: reading it would be slow and large
    fs.closeSync(fd);
    const r = probe(file);
    assert.equal(r.timedOut, false);
    assert.equal(r.owner, null);
  });

  test('a record that is not valid UTF-8 is "owner unknown", never decoded with replacement characters', () => {
    const file = path.join(workspace(), 'lock');
    const json = JSON.stringify({ ...RECORD, host: 'example-hXst' });
    const at = json.indexOf('X');
    // the same JSON, but one byte of the host name is 0xFF, which is not valid UTF-8 (a lossy decoder would turn it into U+FFFD and accept the record)
    fs.writeFileSync(file, Buffer.concat([Buffer.from(json.slice(0, at)), Buffer.from([0xff]), Buffer.from(json.slice(at + 1))]));
    assert.equal(probe(file).owner, null);
    const control = path.join(path.dirname(file), 'control');
    fs.writeFileSync(control, json.replace('X', 'ü'));
    assert.equal((probe(control).owner as { token: string }).token, 'abc123', 'control: valid UTF-8 outside ASCII is read');
  });

  test('unsafe or malformed records (empty, not JSON, wrong shape, a directory named owner.json) are "owner unknown" and return at once', () => {
    const base = workspace();
    for (const [i, body] of ['', 'not json', '[]', '{"pid":1}'].entries()) {
      const file = path.join(base, `lock-${i}`);
      fs.writeFileSync(file, body);
      const r = probe(file);
      assert.equal(r.timedOut, false, `record ${i}`);
      assert.equal(r.owner, null, `record ${i}`);
    }
    const dir = path.join(base, 'lock-dir');
    fs.mkdirSync(path.join(dir, 'owner.json'), { recursive: true });
    assert.equal(probe(dir).owner, null);
    const missing = path.join(base, 'lock-empty-dir');
    fs.mkdirSync(missing);
    assert.equal(probe(missing).owner, null);
    assert.equal(probe(path.join(base, 'does-not-exist')).owner, null);
  });
});
