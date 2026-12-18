import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { UnsafeFileError, removeRegularFileIfContent } from '../src/core/security/safe-file.js';
import { ConfigChangedError, MAX_CONFIG_BYTES, deleteConfig } from '../src/integrations/config-files.js';
import { cleanup, fileSymlinksWork, hardLinksWork, replaceFile, workspace } from './helpers.js';

// WINDOWS-NATIVE counterpart of the "pin" tests in safe-file-remove-pin.test.ts.
//
// On POSIX removeRegularFileIfContent() pins the inspected inode with an open descriptor, and a change between the inspection and the pin is
// refused AT the pin. Windows keeps no descriptor (an open handle there blocks the rename that the removal is built on), so the same changes are
// caught LATER, by the identity checks of removeIfIdentity: the look before the move, the look after it and the check on the moved file. The
// outcome is not the same on the two platforms (POSIX throws, or answers 'foreign'; Windows answers 'foreign' or 'content-changed' after having
// moved the file aside and put it back), so the pin tests cannot simply be un-skipped. These tests assert what must hold on EVERY platform and
// is what matters for safety: nothing foreign is deleted, a link and its target are untouched, both names of a hard-linked file keep their
// content, and no private name (.guardian-rm-*) is left behind. They run everywhere (the seams are platform neutral), so Linux CI exercises the
// logic and Windows CI exercises it with the real NTFS file ids and creation times (strict sameFile). The creation-time and tunneling facts
// themselves are in safe-file-windows-identity.test.ts and safe-file-remove-birth-identity.test.ts.

after(cleanup);

const EXPECTED = '{"hooks":{"x":1}}\n';
const FOREIGN = '{"foreign":"file that GuardStack did not write"}\n';
const GRAVE = /^\.guardian-/;

function fixture(content = EXPECTED): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, content);
  return { dir, file };
}
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => GRAVE.test(n));
const refusal = (e: unknown): boolean => e instanceof UnsafeFileError;

// What every platform must answer when something other than the inspected file is (or becomes) the file: it was not removed.
const NOT_REMOVED = ['foreign', 'content-changed', 'absent'];

describe('removal: a change between the inspection and the removal is never turned into a deletion', () => {
  test('a DIFFERENT file with different content takes the name after the inspection: it survives, untouched, with no private name left', () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => replaceFile(file, FOREIGN) });
    assert.equal(result.status, 'foreign');
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a DIFFERENT file with IDENTICAL content takes the name (delete and re-create, the shape of NTFS tunneling): identity, not bytes, decides, so it survives', () => {
    const { dir, file } = fixture();
    const before = fs.statSync(file, { bigint: true });
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => replaceFile(file, EXPECTED) });
    assert.equal(result.status, 'foreign', 'a new file that merely looks the same is not the inspected file');
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED, 'it is still there');
    const after = fs.statSync(file, { bigint: true });
    assert.ok(after.ino !== before.ino || after.birthtimeNs !== before.birthtimeNs, 'the stand-in really is another file (a test that replaced nothing would prove nothing)');
    assert.deepEqual(leftovers(dir), []);
  });

  test('the same swap, made in the last instant before the move (beforeMove), is also refused and the file put back', () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { beforeMove: () => replaceFile(file, EXPECTED) });
    assert.ok(NOT_REMOVED.includes(result.status), `got ${result.status}`);
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED, 'the replacement is back under its name');
    assert.deepEqual(leftovers(dir), []);
  });

  test('deleteConfig reports a swap after the inspection as a ConfigChangedError and leaves the replacement alone', () => {
    const { file } = fixture();
    assert.throws(() => deleteConfig(file, EXPECTED, { afterInspect: () => replaceFile(file, FOREIGN) }), (e: unknown) => e instanceof ConfigChangedError);
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
  });

  test('the file disappears after the inspection: reported as already gone, nothing else in the directory is touched', () => {
    const { dir, file } = fixture();
    fs.writeFileSync(path.join(dir, 'sibling.txt'), 'keep');
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => fs.rmSync(file) });
    assert.equal(result.status, 'absent');
    assert.deepEqual(fs.readdirSync(dir), ['sibling.txt']);
  });

  test('a symbolic link takes the name after the inspection: never followed, never deleted through, the target keeps its content', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.txt');
    fs.writeFileSync(target, EXPECTED);
    let outcome: string;
    try {
      outcome = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => (fs.rmSync(file), fs.symlinkSync(target, file)) }).status;
    } catch (err) {
      assert.ok(refusal(err), `unexpected error: ${String(err)}`); // POSIX refuses at the pin
      outcome = 'refused';
    }
    assert.ok(['refused', ...NOT_REMOVED].includes(outcome), `got ${outcome}`);
    assert.equal(fs.readFileSync(target, 'utf8'), EXPECTED, 'the link target was not deleted or changed');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true, 'the link itself was not deleted');
    assert.deepEqual(leftovers(dir), []);
  });

  test('the file gains a second hard link after the inspection: not deleted, both names keep the content, no private name left', { skip: hardLinksWork }, () => {
    const { dir, file } = fixture();
    const other = path.join(dir, 'other-name.json');
    let outcome: string;
    try {
      outcome = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterInspect: () => fs.linkSync(file, other) }).status;
    } catch (err) {
      assert.ok(refusal(err) && /hard link/i.test((err as Error).message), `unexpected error: ${String(err)}`); // POSIX refuses at the pin
      outcome = 'refused';
    }
    assert.ok(['refused', ...NOT_REMOVED].includes(outcome), `got ${outcome}`);
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(fs.readFileSync(other, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a hard link added in the last instant before the move: the moved file fails verification and is put back, both names keep the content', { skip: hardLinksWork }, () => {
    const { dir, file } = fixture();
    const other = path.join(dir, 'late-name.json');
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { beforeMove: () => fs.linkSync(file, other) });
    assert.equal(result.status, 'content-changed');
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(fs.readFileSync(other, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a directory takes the name after the inspection: nothing is deleted, the directory and what it holds survive', () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, {
      afterInspect: () => {
        fs.rmSync(file);
        fs.mkdirSync(file);
        fs.writeFileSync(path.join(file, 'inner.txt'), 'keep');
      },
    });
    assert.ok(NOT_REMOVED.includes(result.status), `got ${result.status}`);
    assert.equal(fs.readFileSync(path.join(file, 'inner.txt'), 'utf8'), 'keep');
    assert.deepEqual(leftovers(dir), []);
  });

  test('an unchanged file is still removed, and nothing is left under a private name (the checks do not make a normal removal fail)', () => {
    const { dir, file } = fixture();
    assert.equal(removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES).status, 'removed');
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});
