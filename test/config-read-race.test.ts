import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, mock, test } from 'node:test';
import { FileChangedWhileReadingError, readRegularFileBounded, UnsafeFileError } from '../src/core/security/safe-file.js';
import { MAX_CONFIG_BYTES, readConfig } from '../src/integrations/config-files.js';
import { cleanup, fileSymlinksWork, replaceFile, workspace } from './helpers.js';

// readConfig() reads through ONE verified descriptor instead of "check the path, stat the path, read the path". These tests swap the file at each
// step with the helper's test seams and require that (a) nothing is returned from a file that was not the one inspected and verified, and (b) the
// content of the replacement is never read. The swaps are exact, not timing based.
//
// Replacing a file uses replaceFile() from helpers: rename over the name on POSIX, and on Windows (where renaming over an existing or open name is not
// reliable) a temporary file, an unlink of the original name and a rename into the vacant path. Every swap callback records that it ran to the end, and each test
// asserts that, so a callback that threw or never ran cannot pass as "the check refused it". A refusal must also be the helper's own UnsafeFileError: an incidental
// EPERM/EACCES/EBUSY from the test's own file handling is a failure, not a pass.
//
// What these tests cannot show: that Windows behaves the same. The Windows-like case (an open that follows links) is simulated by opening
// without O_NOFOLLOW through the `open` seam; it exercises the identity checks, not NTFS.

after(cleanup);

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX only (mkfifo)' : false } as const;
const SECRET = 'SECRET-CONTENT-OF-A-FILE-THAT-WAS-NOT-INSPECTED';

function fixture(content = '{"a":1}\n'): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, content);
  return { dir, file };
}
const noFollow = (file: string, flags: number): number => fs.openSync(file, flags & ~fs.constants.O_NOFOLLOW);
const INCIDENTAL = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST']);
// The refusal must be an UnsafeFileError with the intended message, and not an OS error of the test's own file handling dressed up as one.
const unsafe = (re: RegExp) => (e: unknown): boolean => {
  assert.ok(e instanceof UnsafeFileError, `expected an UnsafeFileError, got ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  const code = (e as { code?: unknown }).code;
  assert.ok(!(typeof code === 'string' && INCIDENTAL.has(code)), `incidental ${String(code)} instead of the intended check`);
  assert.match(e.message, re);
  return true;
};
// Runs a swap and records that it completed.
const swap = (state: { done: boolean }, fn: () => void) => (): void => {
  fn();
  state.done = true;
};

describe('readConfig: plain behaviour is unchanged', () => {
  test('a missing file is null, an empty file is the empty string, content is returned as UTF-8', () => {
    const { dir, file } = fixture('héllo\n');
    assert.equal(readConfig(file), 'héllo\n');
    assert.equal(readConfig(path.join(dir, 'missing.json')), null);
    assert.equal(readConfig(path.join(dir, 'no-such-dir', 'x.json')), null);
    fs.writeFileSync(file, '');
    assert.equal(readConfig(file), '');
  });

  test('a byte order mark is returned as it is (the JSON parser strips it, as before)', () => {
    const { file } = fixture('\uFEFF{"a":1}');
    assert.equal(readConfig(file), '\uFEFF{"a":1}');
  });

  test('a file of exactly MAX_CONFIG_BYTES is read; one byte more is refused', () => {
    const { file } = fixture('x'.repeat(MAX_CONFIG_BYTES));
    assert.equal(readConfig(file)?.length, MAX_CONFIG_BYTES);
    fs.writeFileSync(file, 'x'.repeat(MAX_CONFIG_BYTES + 1));
    assert.throws(() => readConfig(file), unsafe(/larger than 1048576 bytes; it was not read/));
  });
});

describe('readConfig: oversized files are refused before any byte is read', () => {
  test('the size is judged on the opened descriptor, ahead of the read', () => {
    const { file } = fixture('x'.repeat(MAX_CONFIG_BYTES + 10));
    let reachedRead = false;
    assert.throws(() => readConfig(file, { afterOpen: () => void (reachedRead = true) }), unsafe(/larger than/));
    assert.equal(reachedRead, false, 'rejected before the verification and read steps');
  });

  test('a file that grows past the limit after it was inspected is refused', () => {
    const { file } = fixture('{}');
    assert.throws(() => readConfig(file, { afterInspect: () => fs.writeFileSync(file, 'x'.repeat(MAX_CONFIG_BYTES + 1)) }), unsafe(/larger than/));
  });

  test('a file that grows while it is being read is refused, not returned truncated', () => {
    const { file } = fixture('{"a":1}\n');
    assert.throws(() => readConfig(file, { afterRead: () => fs.appendFileSync(file, 'more') }), unsafe(/changed while it was being read/));
  });

  test('the bound is a parameter of the helper (a small bound refuses a small file)', () => {
    const { file } = fixture('0123456789');
    assert.equal(readRegularFileBounded(file, 10), '0123456789');
    assert.throws(() => readRegularFileBounded(file, 9), unsafe(/larger than 9 bytes/));
  });
});

describe('readConfig: links', () => {
  test('a symbolic link at the path is refused and its target is not read', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, SECRET);
    fs.rmSync(file);
    fs.symlinkSync(target, file);
    assert.throws(() => readConfig(file), unsafe(/symbolic link/));
  });

  test('a dangling symbolic link is refused, not reported as a missing file', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    fs.rmSync(file);
    fs.symlinkSync(path.join(dir, 'nowhere.json'), file);
    assert.throws(() => readConfig(file), unsafe(/symbolic link/));
  });

  test('symlink replacement between the inspection and the open: refused, the target is never read', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, SECRET);
    let returned: string | null = null;
    assert.throws(
      () => {
        returned = readConfig(file, {
          afterInspect: () => {
            fs.rmSync(file);
            fs.symlinkSync(target, file);
          },
        });
      },
      unsafe(/symbolic link/),
    );
    assert.equal(returned, null);
  });

  test('symlink replacement when the open FOLLOWS links (as on Windows): reported as a symbolic link, refused before any byte is read, the target is never read', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, SECRET);
    const swapped = { done: false };
    let reachedRead = false;
    const reads = mock.method(fs, 'readSync');
    try {
      assert.throws(
        () =>
          readConfig(file, {
            open: noFollow,
            afterInspect: swap(swapped, () => {
              fs.rmSync(file);
              fs.symlinkSync(target, file);
            }),
            afterOpen: () => void (reachedRead = true),
          }),
        (e: unknown) => {
          assert.ok(!(e instanceof FileChangedWhileReadingError), 'a confirmed link is not the retryable "changed while reading"');
          assert.ok(!String((e as Error).message).includes(SECRET), 'the error never carries the target content');
          return unsafe(/is a symbolic link/)(e);
        },
      );
      assert.equal(reads.mock.callCount(), 0, 'not one byte was read, so the link target was never read');
    } finally {
      reads.mock.restore();
    }
    assert.ok(swapped.done, 'the swap ran to the end');
    assert.equal(reachedRead, false, 'refused on the descriptor identity, before the read and before verification of the path');
    assert.ok(fs.lstatSync(file).isSymbolicLink(), 'the link is left exactly as it is');
  });

  test('the path becomes a symlink AFTER the open: reported as a symbolic link, and nothing is read from the descriptor or the target', { skip: fileSymlinksWork }, () => {
    const { dir, file } = fixture();
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, SECRET);
    const swapped = { done: false };
    const reads = mock.method(fs, 'readSync');
    try {
      assert.throws(
        () =>
          readConfig(file, {
            afterOpen: swap(swapped, () => {
              fs.rmSync(file);
              fs.symlinkSync(target, file);
            }),
          }),
        (e: unknown) => {
          assert.ok(!(e instanceof FileChangedWhileReadingError));
          return unsafe(/is a symbolic link/)(e);
        },
      );
      assert.equal(reads.mock.callCount(), 0, 'refused before the first read');
    } finally {
      reads.mock.restore();
    }
    assert.ok(swapped.done);
  });

  test('a file replaced by a DIFFERENT REGULAR file (not a link) stays the plain "changed while it was being read" error', () => {
    const { file } = fixture();
    const swapped = { done: false };
    assert.throws(() => readConfig(file, { afterInspect: swap(swapped, () => replaceFile(file, SECRET)) }), (e: unknown) => {
      assert.ok(e instanceof FileChangedWhileReadingError, 'still the retryable class');
      return unsafe(/changed while it was being read/)(e);
    });
    assert.ok(swapped.done);
  });

  test('a hard-linked file is refused, and so is a hard link added between the inspection and the open', () => {
    const { dir, file } = fixture();
    fs.linkSync(file, path.join(dir, 'other-name.json'));
    assert.throws(() => readConfig(file), unsafe(/more than one hard link/));
    fs.rmSync(path.join(dir, 'other-name.json'));
    assert.equal(readConfig(file), '{"a":1}\n');
    assert.throws(() => readConfig(file, { afterInspect: () => fs.linkSync(file, path.join(dir, 'late-name.json')) }), unsafe(/more than one hard link/));
  });
});

describe('readConfig: replacement races', () => {
  test('a different file takes the name between the inspection and the open: refused, its content is never returned', () => {
    const { file } = fixture();
    const swapped = { done: false };
    let reachedRead = false;
    let returned: string | null = null;
    assert.throws(
      () => {
        returned = readConfig(file, { afterInspect: swap(swapped, () => replaceFile(file, SECRET)), afterOpen: () => void (reachedRead = true) });
      },
      unsafe(/changed while it was being read/),
    );
    assert.ok(swapped.done, 'the replacement completed');
    assert.equal(returned, null);
    assert.equal(reachedRead, false, 'the identity of the opened descriptor was compared with the inspected file before anything else');
    assert.equal(fs.readFileSync(file, 'utf8'), SECRET, 'the replacement is left exactly as it is');
  });

  test('the file is deleted between the inspection and the open: refused (fail closed), not reported as "no file"', () => {
    const { file } = fixture();
    assert.throws(() => readConfig(file, { afterInspect: () => fs.rmSync(file) }), unsafe(/changed while it was being read/));
  });

  test('the path is re-pointed AFTER the open and before the read: refused, nothing is read from either file', () => {
    const { file } = fixture();
    const swapped = { done: false };
    let returned: string | null = null;
    assert.throws(
      () => {
        returned = readConfig(file, { afterOpen: swap(swapped, () => replaceFile(file, SECRET)) });
      },
      unsafe(/changed while it was being read/),
    );
    assert.ok(swapped.done, 'the replacement completed');
    assert.equal(returned, null);
    assert.equal(fs.readFileSync(file, 'utf8'), SECRET);
  });

  test('identity change DURING the read (the path is re-pointed after the bytes were read): refused, the result is not returned', () => {
    const { file } = fixture();
    const swapped = { done: false };
    let returned: string | null = null;
    assert.throws(
      () => {
        returned = readConfig(file, { afterRead: swap(swapped, () => replaceFile(file, SECRET)) });
      },
      unsafe(/changed while it was being read/),
    );
    assert.ok(swapped.done, 'the replacement completed');
    assert.equal(returned, null);
    assert.equal(fs.readFileSync(file, 'utf8'), SECRET);
  });

  test('the same file rewritten in place during the read (same inode, new content): refused', () => {
    const { file } = fixture('{"a":1}\n');
    const before = fs.statSync(file).ino;
    assert.throws(
      () =>
        readConfig(file, {
          afterRead: () => {
            fs.writeFileSync(file, '{"a":2}\n'); // same length, same inode: only the modification time can tell
            fs.utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
          },
        }),
      unsafe(/changed while it was being read/),
    );
    assert.equal(fs.statSync(file).ino, before);
  });

  test('the directory above the file is swapped for another one that holds the very same file: refused by the directory identity check', () => {
    // afterInspect runs before the file is opened, so no handle is open while directories are renamed (Windows refuses to rename a directory that holds an open
    // file). The ORIGINAL file is moved out, the directory path is given to a NEW directory, and the original file is moved back into it: the file itself is the
    // inspected one (same inode, one link, same content), so only the identity of the directory above it differs.
    const { dir, file } = fixture('{"original":true}\n');
    const holding = `${dir}.held`;
    const moved = `${dir}.moved`;
    const fileBefore = fs.statSync(file, { bigint: true });
    const dirBefore = fs.statSync(dir, { bigint: true });
    const swapped = { done: false };
    let reachedRead = false;
    let returned: string | null = null;
    try {
      assert.throws(
        () => {
          returned = readConfig(file, {
            afterInspect: swap(swapped, () => {
              fs.renameSync(file, holding); // the original file is preserved outside the directory
              fs.renameSync(dir, moved); // the original directory is moved away, now empty of the file
              fs.mkdirSync(dir); // a different directory takes the path
              fs.renameSync(holding, file); // the original file is restored into the replacement directory
            }),
            afterOpen: () => void (reachedRead = true),
          });
        },
        (e: unknown) => {
          assert.ok(e instanceof FileChangedWhileReadingError);
          return unsafe(/changed while it was being read/)(e);
        },
      );
      assert.ok(swapped.done, 'every step of the swap completed');
      assert.equal(returned, null, 'nothing is returned');
      assert.notEqual(fs.statSync(dir, { bigint: true }).ino, dirBefore.ino, 'the directory at the path is a different directory');
      const fileAfter = fs.statSync(file, { bigint: true });
      assert.equal(fileAfter.ino, fileBefore.ino, 'the file is the very file that was inspected, so the file identity checks pass and only the directory check can refuse');
      assert.equal(fs.readFileSync(file, 'utf8'), '{"original":true}\n', 'the original file is preserved intact');
      assert.equal(reachedRead, true, 'the descriptor checks passed; the refusal came from the directory identity verification that follows');
    } finally {
      fs.rmSync(holding, { force: true });
      fs.rmSync(moved, { recursive: true, force: true });
    }
  });

  test('an undisturbed read through every seam returns the content', () => {
    const { file } = fixture('{"ok":true}\n');
    const seen: string[] = [];
    const text = readConfig(file, { afterInspect: () => void seen.push('inspect'), afterOpen: () => void seen.push('open'), afterRead: () => void seen.push('read') });
    assert.equal(text, '{"ok":true}\n');
    assert.deepEqual(seen, ['inspect', 'open', 'read']);
  });

  test('a failing close() of the read-only descriptor is reported, not thrown over a good result', () => {
    const { file } = fixture('{"ok":true}\n');
    const reports: string[] = [];
    let closed = false;
    const text = readConfig(file, {
      close: (fd) => {
        closed = true;
        fs.closeSync(fd);
        throw Object.assign(new Error('boom'), { code: 'EIO' });
      },
      diagnostic: (d) => void reports.push(`${d.operation}:${d.code}`),
    });
    assert.equal(text, '{"ok":true}\n');
    assert.ok(closed);
    assert.deepEqual(reports, ['close:EIO']);
  });
});

describe('readConfig: files that are not regular files', () => {
  test('a directory at the path is refused', () => {
    const { dir } = fixture();
    const sub = path.join(dir, 'a-directory');
    fs.mkdirSync(sub);
    assert.throws(() => readConfig(sub), unsafe(/not a regular file/));
  });

  test('a FIFO at the path is refused without blocking', posixOnly, () => {
    const { dir } = fixture();
    const fifo = path.join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    assert.throws(() => readConfig(fifo), unsafe(/not a regular file/));
  });

  test('a FIFO swapped in after the inspection is refused on the descriptor, and the open does not block', posixOnly, () => {
    const { file } = fixture();
    let reachedRead = false;
    assert.throws(
      () =>
        readConfig(file, {
          afterInspect: () => {
            fs.rmSync(file);
            execFileSync('mkfifo', [file]);
          },
          afterOpen: () => void (reachedRead = true),
        }),
      unsafe(/not a regular file/),
    );
    assert.equal(reachedRead, false);
  });

  test('a directory swapped in after the inspection is refused', () => {
    const { file } = fixture();
    assert.throws(
      () =>
        readConfig(file, {
          afterInspect: () => {
            fs.rmSync(file);
            fs.mkdirSync(file);
          },
        }),
      (e: unknown) => e instanceof UnsafeFileError,
    );
  });

  test('a character device is refused', posixOnly, () => {
    assert.throws(() => readConfig('/dev/null'), unsafe(/not a regular file/));
  });
});
