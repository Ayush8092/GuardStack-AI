import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, describe, mock, test } from 'node:test';
import { FileChangedWhileReadingError, createFileExclusive, fileIdentityOf, readRegularFileBounded, regularFileIdentity, removeRegularFileIfContent, sameFile } from '../src/core/security/safe-file.js';
import { ConfigChangedError, MAX_CONFIG_BYTES, deleteConfig, writeConfig } from '../src/integrations/config-files.js';
import { cleanup, workspace } from './helpers.js';

// Does the creation time (birthtimeNs) reach the FileIdentity objects, so that the Windows identity check (sameFile in strict mode) really uses it?
//
// The defect this file guards: removeRegularFileIfContent() built its identity as { dev, ino } and regularFileIdentity() did the same, so on Windows
// the "additional creation-time comparison" was never made for them: sameFile() reads a missing creation time as "unknown" and compares nothing.
//
// HOW THIS RUNS ON LINUX. sameFile() decides whether to be strict from process.platform, read at call time. The tests below set process.platform to
// 'win32' only around the call under test (and put it back in afterEach), which switches sameFile into the Windows-strict mode and changes nothing else
// in the code paths used here (CAN_PIN is fixed when the module loads, so POSIX pinning stays in force). The creation times are faked by wrapping
// fs.lstatSync / fs.fstatSync, because a real Linux file system cannot be made to hand out a chosen creation time.
//
// WHAT THIS IS NOT. It is the mechanics of the comparison exercised on Linux. It is NOT a test on Windows, says nothing about NTFS behaviour, and
// does not show that the creation time prevents any race there (NTFS file tunneling can even repeat an old creation time; see safe-file.ts).

after(cleanup);

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const forcePlatform = (value: NodeJS.Platform): void => void Object.defineProperty(process, 'platform', { ...realPlatform, value });
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  mock.restoreAll();
});

const EXPECTED = '{"hooks":{"x":1}}\n';
const BIRTH_ORIGINAL = 1_700_000_000_000_000_000n;
const BIRTH_OTHER = 1_800_000_000_000_000_000n;
const GRAVE = /^\.guardian-rm-/;

type AnyFn = (...args: unknown[]) => unknown;
const withBirth = (st: unknown, birthtimeNs: bigint): unknown => Object.assign(Object.create(Object.getPrototypeOf(st) as object) as object, st as object, { birthtimeNs });
const isBigStats = (value: unknown): boolean => typeof value === 'object' && value !== null && typeof (value as { ino?: unknown }).ino === 'bigint';

// Replaces the creation time in every bigint stat result. `lstat` decides by path (and by how many times that path was looked at), `fstat` by the
// path the descriptor was opened with.
function fakeBirthTimes(decide: { lstat: (file: string, nth: number) => bigint; fstat: (file: string, nth: number) => bigint }): void {
  const lstat = fs.lstatSync as unknown as AnyFn;
  const fstat = fs.fstatSync as unknown as AnyFn;
  const open = fs.openSync as unknown as AnyFn;
  const opened = new Map<number, string>();
  const seenLstat = new Map<string, number>();
  const seenFstat = new Map<string, number>();
  const nth = (counter: Map<string, number>, key: string): number => {
    const n = (counter.get(key) ?? 0) + 1;
    counter.set(key, n);
    return n;
  };
  mock.method(fs, 'openSync', (...args: unknown[]) => {
    const fd = open(...args) as number;
    opened.set(fd, String(args[0]));
    return fd;
  });
  mock.method(fs, 'lstatSync', (...args: unknown[]) => {
    const st = lstat(...args);
    return isBigStats(st) ? withBirth(st, decide.lstat(String(args[0]), nth(seenLstat, String(args[0])))) : st;
  });
  mock.method(fs, 'fstatSync', (...args: unknown[]) => {
    const st = fstat(...args);
    const file = opened.get(args[0] as number);
    return isBigStats(st) && file !== undefined ? withBirth(st, decide.fstat(file, nth(seenFstat, file))) : st;
  });
}

function fixture(content = EXPECTED): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, content);
  return { dir, file };
}
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-'));

// ---- the identity objects themselves -------------------------------------------------------------------------------------------------------------

describe('FileIdentity carries the creation time', () => {
  test('fileIdentityOf keeps dev, ino and birthtimeNs (as `birth`), and leaves `birth` out when the stat has none', () => {
    assert.deepEqual(fileIdentityOf({ dev: 1n, ino: 2n, birthtimeNs: 3n }), { dev: 1n, ino: 2n, birth: 3n });
    assert.deepEqual(fileIdentityOf({ dev: 1n, ino: 2n }), { dev: 1n, ino: 2n });
  });

  test('regularFileIdentity returns the creation time the file system reports, and sameFile (strict) can use it', () => {
    const { file } = fixture();
    const st = fs.lstatSync(file, { bigint: true });
    const id = regularFileIdentity(file);
    assert.ok(id);
    assert.equal(id.birth, st.birthtimeNs, 'the identity is complete: dev, ino AND creation time');
    assert.equal(sameFile(st, id, true), true);
    assert.equal(sameFile({ ...st, birthtimeNs: st.birthtimeNs + 1n }, id, true), st.birthtimeNs === 0n, 'a different creation time is a different file (unless the volume reports none)');
  });

  test('createFileExclusive hands its `created` hook an identity with the creation time of the descriptor it holds', () => {
    const dir = workspace();
    let seen: { dev: bigint; ino: bigint; birth?: bigint } | undefined;
    assert.equal(createFileExclusive(dir, 'new.txt', 'data', 0o644, { created: (id) => void (seen = id) }), true);
    const st = fs.lstatSync(path.join(dir, 'new.txt'), { bigint: true });
    assert.deepEqual(seen, { dev: st.dev, ino: st.ino, birth: st.birthtimeNs });
  });
});

// ---- removeRegularFileIfContent: the creation time takes part in every identity comparison --------------------------------------------------------

describe('removeRegularFileIfContent compares the creation time where sameFile is strict (Windows rules, exercised on Linux)', () => {
  // Control. If this one fails the faking is broken and the tests below prove nothing.
  test('control: the same creation time everywhere (strict): the file is removed', () => {
    const { dir, file } = fixture();
    fakeBirthTimes({ lstat: () => BIRTH_ORIGINAL, fstat: () => BIRTH_ORIGINAL });
    forcePlatform('win32');
    assert.equal(removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES).status, 'removed');
    forcePlatform(realPlatform.value as NodeJS.Platform);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(leftovers(dir), []);
  });

  test('the moved file has another creation time than the inspected one (same dev/ino): NOT deleted, put back under its own name', () => {
    const { dir, file } = fixture();
    // the inspected path reports one creation time, the private name it is moved to another: the identity check on the moved file must refuse
    fakeBirthTimes({ lstat: (f) => (GRAVE.test(path.basename(f)) ? BIRTH_OTHER : BIRTH_ORIGINAL), fstat: (f) => (GRAVE.test(path.basename(f)) ? BIRTH_OTHER : BIRTH_ORIGINAL) });
    forcePlatform('win32');
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES);
    forcePlatform(realPlatform.value as NodeJS.Platform);
    assert.equal(result.status, 'foreign');
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED, 'the file is where the user left it, with its content');
    assert.deepEqual(leftovers(dir), [], 'no private name was left behind');
  });

  test('the descriptor taken for the pin reports another creation time than the inspection: refused as foreign BEFORE anything is moved', (t) => {
    if (process.platform === 'win32') {
      return void t.skip('POSIX descriptor pinning is disabled on Windows');
    }

    const { dir, file } = fixture();
    let moved = false;
    // lstat (the inspection) sees one creation time, every descriptor opened on the path afterwards another
    fakeBirthTimes({ lstat: () => BIRTH_ORIGINAL, fstat: () => BIRTH_OTHER });
    forcePlatform('win32');
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { beforeMove: () => void (moved = true) });
    forcePlatform(realPlatform.value as NodeJS.Platform);
    assert.equal(result.status, 'foreign');
    assert.equal(moved, false, 'nothing was renamed');
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('deleteConfig reports the same mismatch as a ConfigChangedError and keeps the file', () => {
    const { file } = fixture();
    fakeBirthTimes({ lstat: (f) => (GRAVE.test(path.basename(f)) ? BIRTH_OTHER : BIRTH_ORIGINAL), fstat: (f) => (GRAVE.test(path.basename(f)) ? BIRTH_OTHER : BIRTH_ORIGINAL) });
    forcePlatform('win32');
    try {
      assert.throws(() => deleteConfig(file, EXPECTED), (e: unknown) => e instanceof ConfigChangedError);
    } finally {
      forcePlatform(realPlatform.value as NodeJS.Platform);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
  });

  test('a creation time of 0 on either side means "the volume reports none": it is not compared (documented limit), the removal goes ahead', () => {
    const { file } = fixture();
    fakeBirthTimes({ lstat: (f) => (GRAVE.test(path.basename(f)) ? 0n : BIRTH_ORIGINAL), fstat: (f) => (GRAVE.test(path.basename(f)) ? 0n : BIRTH_ORIGINAL) });
    forcePlatform('win32');
    const status = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES).status;
    forcePlatform(realPlatform.value as NodeJS.Platform);
    assert.equal(status, 'removed');
  });

  test('POSIX rules (not strict): a different creation time is deliberately NOT compared, because it is unreliable there; the pin is what protects the inode', (t) => {
    if (process.platform === 'win32') return void t.skip('POSIX rules only; on Windows sameFile is always strict');
    const { file } = fixture();
    fakeBirthTimes({ lstat: (f) => (GRAVE.test(path.basename(f)) ? BIRTH_OTHER : BIRTH_ORIGINAL), fstat: (f) => (GRAVE.test(path.basename(f)) ? BIRTH_OTHER : BIRTH_ORIGINAL) });
    assert.equal(removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES).status, 'removed');
  });
});

describe('readRegularFileBounded compares the creation time of the opened descriptor with the inspection (strict)', () => {
  test('a descriptor whose creation time differs from the inspected path: FileChangedWhileReadingError, no content returned', () => {
    const { file } = fixture();
    fakeBirthTimes({ lstat: () => BIRTH_ORIGINAL, fstat: () => BIRTH_OTHER });
    forcePlatform('win32');
    try {
      assert.throws(() => readRegularFileBounded(file, MAX_CONFIG_BYTES), (e: unknown) => e instanceof FileChangedWhileReadingError);
    } finally {
      forcePlatform(realPlatform.value as NodeJS.Platform);
    }
  });

  test('control: the same creation time returns the content', () => {
    const { file } = fixture();
    fakeBirthTimes({ lstat: () => BIRTH_ORIGINAL, fstat: () => BIRTH_ORIGINAL });
    forcePlatform('win32');
    try {
      assert.equal(readRegularFileBounded(file, MAX_CONFIG_BYTES), EXPECTED);
    } finally {
      forcePlatform(realPlatform.value as NodeJS.Platform);
    }
  });
});

// ---- writeConfig: the backup a failed write withdraws is removed by identity and content, never by path -------------------------------------------

describe('writeConfig withdraws the backup it just made without trusting the path', () => {
  const BACKUP = 'settings.json.guardian-backup';
  const NEW_TEXT = '{"hooks":{"x":1},"added":true}\n';
  const FOREIGN = 'something GuardStack did not write\n';

  // Runs the third read of the destination (the check made right after the backup exists) through `act`, which can change the file or the backup
  // at exactly that moment. The reads are told apart by counting opens of the destination: 1 = the read at the start, 2 = the check before the
  // backup, 3 = the check after it.
  function interleave(file: string, act: () => void): void {
    const open = fs.openSync as unknown as AnyFn;
    let reads = 0;
    mock.method(fs, 'openSync', (...args: unknown[]) => {
      if (String(args[0]) === file && ++reads === 3) act();
      return open(...args);
    });
  }

  test('the file changed after the backup was made: ConfigChangedError, the backup this call made is gone, the user\'s change is intact', () => {
    const { dir, file } = fixture();
    interleave(file, () => fs.writeFileSync(file, '{"edited":"by the user"}\n'));
    assert.throws(() => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED), (e: unknown) => e instanceof ConfigChangedError);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"edited":"by the user"}\n');
    assert.equal(fs.existsSync(path.join(dir, BACKUP)), false, 'the copy this call made was withdrawn');
    assert.deepEqual(leftovers(dir).filter((n) => n !== BACKUP), [], 'and nothing else was left behind');
  });

  test('a FOREIGN file takes the backup name before the withdrawal: it is kept with its content (the old unlink-by-path deleted it)', () => {
    const { dir, file } = fixture();
    const backup = path.join(dir, BACKUP);
    interleave(file, () => {
      fs.writeFileSync(file, '{"edited":"by the user"}\n');
      fs.writeFileSync(path.join(dir, 'foreign.tmp'), FOREIGN);
      fs.renameSync(path.join(dir, 'foreign.tmp'), backup); // replaces the backup this call just made
    });
    assert.throws(() => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED), (e: unknown) => e instanceof ConfigChangedError);
    assert.equal(fs.readFileSync(backup, 'utf8'), FOREIGN, 'the foreign file was not deleted');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"edited":"by the user"}\n');
    assert.deepEqual(fs.readdirSync(dir).filter((n) => GRAVE.test(n)), [], 'no private name was left behind');
  });

  test('an existing backup is never overwritten and never withdrawn by a write that did not create it', () => {
    const { dir, file } = fixture();
    const backup = path.join(dir, BACKUP);
    fs.writeFileSync(backup, 'the oldest copy\n');
    interleave(file, () => fs.writeFileSync(file, '{"edited":"by the user"}\n'));
    assert.throws(() => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED), (e: unknown) => e instanceof ConfigChangedError);
    assert.equal(fs.readFileSync(backup, 'utf8'), 'the oldest copy\n');
  });
});
