import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { UnsafeFileError, type SafeFileDiagnostic } from '../src/core/security/safe-file.js';
import { ConfigChangedError, MAX_CONFIG_BYTES, deleteConfig } from '../src/integrations/config-files.js';
import { cleanup, fileSymlinksWork, workspace } from './helpers.js';

// deleteConfig() used to read the file, compare it, and unlink the PATH: a different file could take the name between the compare and the unlink
// and be deleted. It now renames the path to a private name, checks the MOVED file (same file as inspected, regular, one link, same bytes) and
// only then unlinks that private name; anything else is put back and kept. Every race below is forced at an exact step with a test seam.
//
// Limits (see safe-file.ts): a foreign object swapped in at the instant of the rename is, for that instant, under a private name; a foreign
// symlink or directory cannot be put back without a replacing rename, so it stays under the private name and is reported. No test here is skipped by platform (the
// symlink ones only where the account cannot create a link), so the file also runs on Windows; the removal races that Windows survives without a pin are in
// safe-file-remove-windows-native.test.ts, which the Windows evidence gate does require.

after(cleanup);

const EXPECTED = '{"hooks":{"x":1}}\n';
const FOREIGN = '{"foreign":"file that GuardStack did not write"}\n';
const RM_PREFIX = '.guardian-rm-';

function fixture(content = EXPECTED): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, content);
  return { dir, file };
}
// A DIFFERENT file at `file` (created first, then renamed over it: both inodes exist at once, so the numbers differ).
function replaceWith(file: string, content: string): void {
  fs.writeFileSync(`${file}.next`, content);
  fs.renameSync(`${file}.next`, file);
}
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith(RM_PREFIX) || n.startsWith('.guardian-'));
const ino = (p: string): bigint => fs.statSync(p, { bigint: true }).ino;
const changed = (e: unknown): boolean => e instanceof ConfigChangedError;
const unsafe = (re: RegExp) => (e: unknown): boolean => e instanceof UnsafeFileError && re.test(e.message);

describe('deleteConfig: a verified, unchanged file is removed', () => {
  test('the file is deleted and no private name is left behind', () => {
    const { dir, file } = fixture();
    deleteConfig(file, EXPECTED);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('a file that is already gone is not an error', () => {
    const { dir, file } = fixture();
    fs.rmSync(file);
    deleteConfig(file, EXPECTED);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('a transient sharing error on the unlink is retried and the delete still completes', () => {
    const { dir, file } = fixture();
    let failures = 2;
    deleteConfig(file, EXPECTED, {
      pause: () => undefined,
      unlink: (p) => {
        if (failures-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        fs.unlinkSync(p);
      },
    });
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('deleteConfig: nothing is deleted unless the file is the inspected one AND holds the expected text', () => {
  test('replacement after the preview (different content): refused, the replacement is untouched, same inode', () => {
    const { dir, file } = fixture();
    replaceWith(file, FOREIGN);
    const before = ino(file);
    assert.throws(() => deleteConfig(file, EXPECTED), changed);
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.equal(ino(file), before, 'the very file that was there is still there, not a copy');
    assert.deepEqual(leftovers(dir), []);
  });

  test('a file edited in place after the preview: refused and kept (the check is on content as well as identity)', () => {
    const { dir, file } = fixture();
    fs.appendFileSync(file, '{"user":"edit"}\n');
    assert.throws(() => deleteConfig(file, EXPECTED), changed);
    assert.equal(fs.readFileSync(file, 'utf8'), `${EXPECTED}{"user":"edit"}\n`);
    assert.deepEqual(leftovers(dir), []);
  });

  test('replacement immediately before removal, with IDENTICAL content but a different file: refused (identity, not just bytes)', () => {
    const { dir, file } = fixture();
    let swapped = 0n;
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          beforeRemove: () => {
            replaceWith(file, EXPECTED);
            swapped = ino(file);
          },
        }),
      changed,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(ino(file), swapped);
    assert.deepEqual(leftovers(dir), []);
  });

  test('replacement in the last instant before the rename: the foreign file is moved aside, verified as foreign, and put back', () => {
    const { dir, file } = fixture();
    let swapped = 0n;
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          beforeMove: () => {
            replaceWith(file, FOREIGN);
            swapped = ino(file);
          },
        }),
      changed,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN, 'the foreign file is back under its name, unchanged');
    assert.equal(ino(file), swapped);
    assert.deepEqual(leftovers(dir), [], 'no private name is left');
  });

  test('the same last-instant swap with a foreign file that has the expected text is refused as well', () => {
    const { dir, file } = fixture();
    assert.throws(() => deleteConfig(file, EXPECTED, { beforeMove: () => replaceWith(file, EXPECTED) }), changed);
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('content changed in place in the last instant (same inode): the MOVED file fails the content check and is put back', () => {
    const { dir, file } = fixture();
    const before = ino(file);
    assert.throws(() => deleteConfig(file, EXPECTED, { beforeMove: () => fs.writeFileSync(file, '{"edited":"just now"}\n') }), changed);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"edited":"just now"}\n');
    assert.equal(ino(file), before);
    assert.deepEqual(leftovers(dir), []);
  });

  test('the content is judged on the moved file: a change made after the move is caught and the file restored with it', () => {
    const { dir, file } = fixture();
    assert.throws(() => deleteConfig(file, EXPECTED, { afterMove: (grave) => fs.writeFileSync(grave, '{"changed":"after the move"}\n') }), changed);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"changed":"after the move"}\n');
    assert.deepEqual(leftovers(dir), []);
  });

  test('a file larger than the configuration limit is refused and kept', () => {
    const { dir, file } = fixture('x'.repeat(MAX_CONFIG_BYTES + 1));
    assert.throws(() => deleteConfig(file, EXPECTED), unsafe(/larger than/));
    assert.equal(fs.statSync(file).size, MAX_CONFIG_BYTES + 1);
    assert.deepEqual(leftovers(dir), []);
  });
});

describe('deleteConfig: symbolic links and hard links', () => {
  test('a symbolic link at the path is refused up front; the link and its target are untouched', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, EXPECTED);
    fs.rmSync(file);
    fs.symlinkSync(target, file);
    assert.throws(() => deleteConfig(file, EXPECTED), unsafe(/symbolic link/));
    assert.ok(fs.lstatSync(file).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), EXPECTED);
  });

  test('a symlink swapped in at the last instant (pointing at a file with the expected text): never followed, never deleted through', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, EXPECTED);
    const reports: SafeFileDiagnostic[] = [];
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          diagnostic: (d) => void reports.push(d),
          beforeMove: () => {
            fs.rmSync(file);
            fs.symlinkSync(target, file);
          },
        }),
      changed,
    );
    assert.equal(fs.readFileSync(target, 'utf8'), EXPECTED, 'the link target was not deleted');
    // A symlink cannot be put back without a replacing rename, so it is kept under the private name and reported (documented limit).
    const kept = leftovers(dir).filter((n) => n.startsWith(RM_PREFIX));
    assert.equal(kept.length, 1);
    assert.ok(fs.lstatSync(path.join(dir, kept[0] as string)).isSymbolicLink());
    assert.ok(reports.some((r) => /foreign non-file/.test(r.operation)), 'reported through the diagnostic seam');
  });

  test('a hard-linked file is refused up front and both names keep their content', () => {
    const { dir, file } = fixture();
    const other = path.join(dir, 'other-name.json');
    fs.linkSync(file, other);
    assert.throws(() => deleteConfig(file, EXPECTED), unsafe(/more than one hard link/));
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(fs.readFileSync(other, 'utf8'), EXPECTED);
  });

  test('a hard link added to the file after the last check: the moved file fails verification and is put back', () => {
    const { dir, file } = fixture();
    const other = path.join(dir, 'late-link.json');
    assert.throws(() => deleteConfig(file, EXPECTED, { beforeMove: () => fs.linkSync(file, other) }), changed);
    assert.equal(fs.readFileSync(file, 'utf8'), EXPECTED);
    assert.equal(fs.readFileSync(other, 'utf8'), EXPECTED);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a hard-linked foreign file swapped in at the last instant is put back; its other name is untouched', () => {
    const { dir, file } = fixture();
    const elsewhere = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(elsewhere, FOREIGN);
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          beforeMove: () => {
            fs.rmSync(file);
            fs.linkSync(elsewhere, file);
          },
        }),
      changed,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), FOREIGN);
    assert.deepEqual(leftovers(dir), []);
  });
});

describe('deleteConfig: a foreign file introduced during the removal race is never deleted', () => {
  test('a foreign file created at the vacated name after the move survives; only the verified file is removed', () => {
    const { dir, file } = fixture();
    deleteConfig(file, EXPECTED, { afterMove: () => fs.writeFileSync(file, FOREIGN) });
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN, 'the file that appeared meanwhile is not the one that was deleted');
    assert.deepEqual(leftovers(dir), []);
  });

  test('a foreign file swapped in under the private name is recognised by identity and put back, not deleted', () => {
    const { dir, file } = fixture();
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          afterMove: (grave) => {
            fs.writeFileSync(`${grave}.x`, FOREIGN);
            fs.renameSync(`${grave}.x`, grave);
          },
        }),
      changed,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.deepEqual(leftovers(dir), []);
  });

  test('a foreign file that takes the original name while a foreign one is being put back is not overwritten', () => {
    const { dir, file } = fixture();
    const reports: SafeFileDiagnostic[] = [];
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          diagnostic: (d) => void reports.push(d),
          beforeMove: () => replaceWith(file, FOREIGN),
          // restoring uses link(), which refuses to replace: a third file created at the name in the meantime must win
          link: (existing, target) => {
            fs.writeFileSync(target, '{"third":"file"}\n');
            fs.linkSync(existing, target);
          },
        }),
      changed,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), '{"third":"file"}\n', 'nothing was overwritten');
    const kept = leftovers(dir).filter((n) => n.startsWith(RM_PREFIX));
    assert.equal(kept.length, 1, 'the moved foreign file is kept under its private name');
    assert.equal(fs.readFileSync(path.join(dir, kept[0] as string), 'utf8'), FOREIGN);
    assert.ok(reports.length > 0, 'and reported');
  });
});

describe('deleteConfig: failing safely', () => {
  test('an unlink that fails for a non-transient reason keeps the file under its private name and says so', () => {
    const { dir, file } = fixture();
    const reports: SafeFileDiagnostic[] = [];
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          diagnostic: (d) => void reports.push(d),
          unlink: () => {
            throw Object.assign(new Error('disk error'), { code: 'EIO' });
          },
        }),
      unsafe(/could not be removed safely; it was kept as \.guardian-rm-/),
    );
    const kept = leftovers(dir).filter((n) => n.startsWith(RM_PREFIX));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, kept[0] as string), 'utf8'), EXPECTED, 'the content is intact');
    assert.equal(reports[0]?.code, 'EIO');
  });

  test('an unrelated sibling file in the directory is never touched', () => {
    const { dir, file } = fixture();
    fs.writeFileSync(path.join(dir, 'neighbour.json'), FOREIGN);
    deleteConfig(file, EXPECTED);
    assert.equal(fs.readFileSync(path.join(dir, 'neighbour.json'), 'utf8'), FOREIGN);
  });
});
