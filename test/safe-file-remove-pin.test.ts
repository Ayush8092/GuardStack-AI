import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { UnsafeFileError, removeRegularFileIfContent, type SafeFileDiagnostic } from '../src/core/security/safe-file.js';
import { ConfigChangedError, MAX_CONFIG_BYTES, deleteConfig } from '../src/integrations/config-files.js';
import { cleanup, fileSymlinksWork, workspace } from './helpers.js';

// removeRegularFileIfContent() pins the inspected inode with an open descriptor for the whole removal, so that no other file can be given its
// number while identities are compared. On POSIX that pin is REQUIRED: when it cannot be taken (the open fails, the path now names something else,
// a link or an extra hard link appeared) nothing is deleted and the removal says why. The descriptor-less behaviour is for Windows only, where
// pin() deliberately keeps no handle (documented in safe-file.ts; not run on Windows).
//
// The second group pins down the content comparison: it is made on BYTES, so text that merely decodes to the same string is not "the same file".

after(cleanup);

const posix = process.platform === 'win32' ? { skip: 'POSIX only: Windows keeps no pin descriptor (documented limitation, not run on Windows)' } : {};
const EXPECTED = '{"hooks":{"x":1}}\n';
const FOREIGN = '{"foreign":"file that GuardStack did not write"}\n';
const GRAVE = /^\.guardian-/;

function fixture(content: string | Buffer = EXPECTED): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, content);
  return { dir, file };
}
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => GRAVE.test(n));
const openFds = (): number => fs.readdirSync('/proc/self/fd').length;
const hasProc = fs.existsSync('/proc/self/fd');
const failOpen = (code: string) => (): number => {
  throw Object.assign(new Error(`simulated ${code}`), { code });
};

describe('removeRegularFileIfContent (POSIX): a pin that cannot be taken stops the removal', () => {
  for (const code of ['EMFILE', 'ENFILE', 'EACCES', 'EIO']) {
    test(`the pin open fails with ${code}: nothing is deleted, nothing is moved, the failure is an UnsafeFileError that names the file`, posix, () => {
      const { dir, file } = fixture();
      let moved = false;
      assert.throws(
        () => removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { open: failOpen(code), beforeMove: () => void (moved = true) }),
        (e: unknown) => e instanceof UnsafeFileError && /settings\.json/.test(e.message) && /not removed/.test(e.message) && !/simulated/.test(e.message),
      );
      assert.equal(moved, false, 'the file was never renamed');
      assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
      assert.deepEqual(leftovers(dir), []);
    });
  }

  test('deleteConfig surfaces the same refusal (the rollback of a file setup created reports it instead of deleting unpinned)', posix, () => {
    const { dir, file } = fixture();
    assert.throws(() => deleteConfig(file, EXPECTED, { open: failOpen('EMFILE') }), (e: unknown) => e instanceof UnsafeFileError);
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a different file takes the name between the inspection and the pin: refused as foreign, the replacement is untouched', posix, () => {
    const { dir, file } = fixture();
    let ino = 0n;
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, {
      afterInspect: () => {
        fs.writeFileSync(`${file}.next`, FOREIGN);
        fs.renameSync(`${file}.next`, file);
        ino = fs.statSync(file, { bigint: true }).ino;
      },
    });
    assert.equal(result.status, 'foreign');
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.equal(fs.statSync(file, { bigint: true }).ino, ino);
    assert.deepEqual(leftovers(dir), []);
  });

  test('deleteConfig reports that same swap as a ConfigChangedError (nothing deleted)', posix, () => {
    const { file } = fixture();
    assert.throws(
      () => deleteConfig(file, EXPECTED, { afterInspect: () => (fs.writeFileSync(`${file}.next`, FOREIGN), fs.renameSync(`${file}.next`, file)) }),
      (e: unknown) => e instanceof ConfigChangedError,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
  });

  test('the file disappears between the inspection and the pin: reported as already gone, nothing else is touched', posix, () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => fs.rmSync(file) });
    assert.equal(result.status, 'absent');
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('a symbolic link takes the name between the inspection and the pin: refused, neither the link nor its target is touched', { skip: ('skip' in posix ? posix.skip : false) || fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.txt');
    fs.writeFileSync(target, EXPECTED);
    assert.throws(
      () => removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => (fs.rmSync(file), fs.symlinkSync(target, file)) }),
      (e: unknown) => e instanceof UnsafeFileError && /symbolic link/.test(e.message),
    );
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('the file gains a second hard link between the inspection and the pin: refused, both names keep the content', posix, () => {
    const { dir, file } = fixture();
    const other = path.join(dir, 'other-name.json');
    assert.throws(
      () => removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => fs.linkSync(file, other) }),
      (e: unknown) => e instanceof UnsafeFileError && /hard link/i.test(e.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(fs.readFileSync(other, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a successful removal, a refused one and a failed pin all release the pin descriptor', posix, (t) => {
    if (!hasProc) return void t.skip('/proc/self/fd is not available here');
    const baseline = openFds();
    for (let i = 0; i < 25; i++) {
      const { file } = fixture();
      removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES);
      const kept = fixture(FOREIGN);
      removeRegularFileIfContent(kept.file, EXPECTED, MAX_CONFIG_BYTES);
      const swapped = fixture();
      removeRegularFileIfContent(swapped.file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => (fs.writeFileSync(`${swapped.file}.n`, FOREIGN), fs.renameSync(`${swapped.file}.n`, swapped.file)) });
    }
    assert.ok(openFds() - baseline <= 2, `descriptors leaked: ${openFds() - baseline}`);
  });

  test('a pin failure is an error to the caller even when a diagnostic sink is attached (never a silent, unpinned delete)', posix, () => {
    const { file } = fixture();
    const diagnostics: SafeFileDiagnostic[] = [];
    assert.throws(() => removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { open: failOpen('EMFILE'), diagnostic: (d) => diagnostics.push(d) }), UnsafeFileError);
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
  });
});

describe('removeRegularFileIfContent: the content is compared byte for byte', () => {
  test('invalid UTF-8 that merely DECODES to the expected text is not the expected file: kept', () => {
    const expected = 'a\uFFFDb'; // the text contains a replacement character
    const { dir, file } = fixture(Buffer.from([0x61, 0xff, 0x62])); // 0xFF is invalid UTF-8 and decodes to U+FFFD
    assert.equal(fs.readFileSync(file, 'utf8'), expected, 'the premise: both decode to the same string');
    const result = removeRegularFileIfContent(file, expected, MAX_CONFIG_BYTES);
    assert.equal(result.status, 'content-changed');
    assert.deepEqual([...fs.readFileSync(file)], [0x61, 0xff, 0x62]);
    assert.deepEqual(leftovers(dir), []);
  });

  test('the same text written as the same bytes is still removed', () => {
    const { dir, file } = fixture('a\uFFFDb');
    assert.equal(removeRegularFileIfContent(file, 'a\uFFFDb', MAX_CONFIG_BYTES).status, 'removed');
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('a byte-order mark is part of the content: a file that has one is not the file without one', () => {
    const { file } = fixture(`\uFEFF${EXPECTED}`);
    assert.equal(removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES).status, 'content-changed');
    assert.equal(fs.readFileSync(file, 'utf8'), `\uFEFF${EXPECTED}`);
  });
});
