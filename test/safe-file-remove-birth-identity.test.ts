import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { removeRegularFileIfContent, sameFile, type FileIdentity } from '../src/core/security/safe-file.js';
import { cleanup, workspace } from './helpers.js';

// Regression: removeRegularFileIfContent() used to capture { dev, ino } only. sameFile() compares the creation time ONLY when the identity it is
// given carries one (and only in strict mode, which is the default on Windows), so on Windows every identity check of a removal silently degraded
// to (dev, ino). The identity must now carry birthtimeNs.
//
// WHAT THIS PROVES, AND WHAT IT DOES NOT. These tests run on whatever platform runs them (Linux in CI here). Strict creation-time comparison is the
// Windows default; here it is forced by overriding process.platform for the duration of a call, which exercises the CODE PATH, not NTFS. Nothing in
// this file is Windows evidence, and the creation-time check never closes the NTFS tunneling case (a file re-created under the same name within
// seconds inherits the old creation time); see docs/WINDOWS-IDENTITY-AUDIT.md.

after(cleanup);

const EXPECTED = '{"hooks":{"x":1}}\n';

function fixture(): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, EXPECTED);
  return { dir, file };
}

function asWindows<T>(fn: () => T): T {
  const real = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
}

describe('removeRegularFileIfContent: the captured identity carries the creation time', () => {
  test('the identity handed to every later check includes birthtimeNs of the inspected file', () => {
    const { file } = fixture();
    const inspected = fs.lstatSync(file, { bigint: true });
    let captured: FileIdentity | null = null;
    const result = removeRegularFileIfContent(file, EXPECTED, 1024, { identity: (id) => (captured = id) });
    assert.equal(result.status, 'removed');
    assert.ok(captured, 'the identity seam must fire');
    const id = captured as FileIdentity;
    assert.equal(id.dev, inspected.dev);
    assert.equal(id.ino, inspected.ino);
    assert.equal(id.birth, inspected.birthtimeNs, 'birth must be propagated, not dropped');
    assert.notEqual(id.birth, undefined);
  });

  test('a captured identity rejects the same (dev, ino) with a different creation time in strict mode; an identity WITHOUT birth would not', () => {
    const { file } = fixture();
    const st = fs.lstatSync(file, { bigint: true });
    let captured: FileIdentity | null = null;
    removeRegularFileIfContent(file, EXPECTED, 1024, { identity: (id) => (captured = id) });
    const id = captured as unknown as FileIdentity;
    const recycled = { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs + 1_000_000_000n }; // same id, created a second later
    assert.equal(sameFile(recycled, id, true), false, 'strict mode: a recycled id with another creation time is not the same file');
    assert.equal(sameFile(recycled, { dev: id.dev, ino: id.ino }, true), true, 'documents the old behaviour: without birth the check cannot tell');
    assert.equal(sameFile(recycled, id, false), true, 'POSIX (non-strict) mode ignores the creation time by design; the pinned descriptor is the guard there');
    assert.equal(sameFile({ dev: st.dev, ino: st.ino, birthtimeNs: 0n }, id, true), true, 'a volume that reports no creation time (0) is not compared');
  });

  test('with strict creation-time comparison forced on (Windows default), a normal removal still succeeds and the file is gone', () => {
    const { file } = fixture();
    const result = asWindows(() => removeRegularFileIfContent(file, EXPECTED, 1024));
    assert.equal(result.status, 'removed');
    assert.equal(fs.existsSync(file), false);
  });

  test('with strict comparison forced on, a replacement file is still reported foreign and kept', () => {
    const { dir, file } = fixture();
    const result = asWindows(() =>
      removeRegularFileIfContent(file, EXPECTED, 1024, {
        afterInspect: () => {
          fs.rmSync(file);
          fs.writeFileSync(file, 'foreign');
        },
      }),
    );
    assert.ok(result.status === 'foreign' || result.status === 'absent', `unexpected ${result.status}`);
    assert.equal(fs.readFileSync(file, 'utf8'), 'foreign');
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-')), []);
  });
});
