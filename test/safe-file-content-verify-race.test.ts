import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, describe, mock, test } from 'node:test';
import { removeRegularFileIfContent } from '../src/core/security/safe-file.js';
import { cleanup, workspace } from './helpers.js';

// removeRegularFileIfContent() judges the content of the MOVED file with movedFileHolds(). These tests force a concurrent in-place write at the exact instant
// the bytes are being verified (the afterContentRead seam runs right after the read and before the descriptor is looked at again), and show that:
//   - a same-size rewrite during the verification is never taken for the verified original content, in the first check or in the last one before the unlink;
//   - the file is then put back and kept with the bytes the other writer left ('content-changed'), as for every other failed check;
//   - a rewrite that leaves the timestamps untouched is still seen by the second read;
//   - an undisturbed file is still removed.
// NOT claimed: atomic deletion. A write after the last read is not seen (test/cleanup-content-race.test.ts pins that as a KNOWN LIMITATION).

after(cleanup);
afterEach(() => mock.restoreAll());

const EXPECTED = '{"hooks":{"x":1}}\n';
const SAME_SIZE = '{"hooks":{"x":2}}\n'; // same length, one byte different
assert.equal(Buffer.byteLength(SAME_SIZE), Buffer.byteLength(EXPECTED));
const GRAVE = /^\.guardian-rm-/;

function fixture(): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, EXPECTED);
  return { dir, file };
}
const graves = (dir: string): string[] => fs.readdirSync(dir).filter((n) => GRAVE.test(n));
const ino = (p: string): bigint => fs.statSync(p, { bigint: true }).ino;
// A writer that has the file open: same inode, same length, other bytes, and a modification time that has moved (a coarse file-system clock could
// otherwise leave it unchanged within the same tick and make the test depend on timing).
const rewriteInPlace = (p: string, text: string): void => {
  const fd = fs.openSync(p, 'r+');
  try {
    fs.writeSync(fd, text, 0);
    const later = new Date(Date.now() + 60_000);
    fs.futimesSync(fd, later, later);
  } finally {
    fs.closeSync(fd);
  }
};

describe('removeRegularFileIfContent: a same-size in-place write while the content is being verified', () => {
  test('during the first check: the file is kept with the other writer\'s bytes, nothing is deleted, no private name is left', () => {
    const { dir, file } = fixture();
    const id = ino(file);
    let reads = 0;
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, {
      afterContentRead: (grave) => {
        if (++reads === 1) rewriteInPlace(grave, SAME_SIZE);
      },
    });
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(fs.readFileSync(file, 'utf8'), SAME_SIZE);
    assert.equal(ino(file), id);
    assert.deepEqual(graves(dir), []);
  });

  test('during the LAST check before the unlink (the read that used to be trusted as it finished): the file is kept', () => {
    const { dir, file } = fixture();
    let reads = 0;
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, {
      afterContentRead: (grave) => {
        if (++reads === 2) rewriteInPlace(grave, SAME_SIZE);
      },
    });
    assert.equal(reads, 2, 'both content checks ran');
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(fs.readFileSync(file, 'utf8'), SAME_SIZE, 'the bytes written during the last verification were not deleted');
    assert.deepEqual(graves(dir), []);
  });

  test('before a retried unlink (transient sharing error), during that check: the file is kept', () => {
    const { dir, file } = fixture();
    let reads = 0;
    let unlinks = 0;
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, {
      unlink: () => {
        unlinks++;
        throw Object.assign(new Error('in use'), { code: 'EBUSY' });
      },
      pause: () => undefined,
      afterContentRead: (grave) => {
        if (++reads === 3) rewriteInPlace(grave, SAME_SIZE); // checks 1 and 2 passed, the unlink failed once, this is the check before the retry
      },
    });
    assert.equal(unlinks, 1, 'no second unlink on changed content');
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(fs.readFileSync(file, 'utf8'), SAME_SIZE);
    assert.deepEqual(graves(dir), []);
  });

  test('a rewrite that leaves the descriptor\'s metadata looking unchanged is still caught by the second read', () => {
    const { dir, file } = fixture();
    const target = ino(file);
    const realFstat = fs.fstatSync;
    let changed = false;
    let reads = 0;
    let stale: fs.BigIntStats | undefined;
    // From the moment of the rewrite on, fstat of that inode keeps returning what it returned before it: the case of a write inside the same timestamp tick.
    mock.method(fs, 'fstatSync', ((fd: number, options?: unknown) => {
      const st = (realFstat as (fd: number, options?: unknown) => fs.BigIntStats)(fd, options);
      if (st.ino !== target) return st;
      if (changed) return stale;
      stale = st;
      return st;
    }) as never);
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, {
      afterContentRead: (grave) => {
        if (++reads !== 2) return; // the LAST check: nothing after it would catch the change
        changed = true;
        rewriteInPlace(grave, SAME_SIZE);
      },
    });
    assert.deepEqual(result, { status: 'content-changed' });
    mock.restoreAll();
    assert.equal(fs.readFileSync(file, 'utf8'), SAME_SIZE);
    assert.deepEqual(graves(dir), []);
  });

  test('a file that gained a hard link during the read is kept', () => {
    const { dir, file } = fixture();
    const extra = path.join(dir, 'extra-name.json');
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, {
      afterContentRead: (grave) => {
        if (!fs.existsSync(extra)) fs.linkSync(grave, extra);
      },
    });
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(fs.readFileSync(extra, 'utf8'), EXPECTED);
    assert.deepEqual(graves(dir), []);
  });

  test('an undisturbed file is still removed, and both checks (two reads each) ran', () => {
    const { dir, file } = fixture();
    let reads = 0;
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, { afterContentRead: () => void reads++ });
    assert.deepEqual(result, { status: 'removed' });
    assert.equal(reads, 2);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(graves(dir), []);
  });

  test('a file of another length is kept without being read', () => {
    const { dir, file } = fixture();
    fs.writeFileSync(file, `${EXPECTED}x`);
    let reads = 0;
    const result = removeRegularFileIfContent(file, EXPECTED, 4096, { afterContentRead: () => void reads++ });
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(reads, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), `${EXPECTED}x`);
    assert.deepEqual(graves(dir), []);
  });
});
