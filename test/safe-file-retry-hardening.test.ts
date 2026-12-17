import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { UnsafeFileError, appendToRegularFile, createFileByHardLink, createFileExclusive, replaceRegularFile, sameFile, type SafeFileDiagnostic } from '../src/core/security/safe-file.js';
import { cleanup, workspace } from './helpers.js';

// Retry and cleanup hardening of src/core/security/safe-file.ts. A transient error is simulated through the test seams and, in the gap
// between that failure and the next attempt (the `pause` seam runs exactly there), the path is replaced. The operation must then stop:
// it may not retry against the replacement, and the replacement must survive. Everything runs through real files; only the failing call
// itself is simulated.

after(cleanup);

// Every GuardStack cleanup warning is unexpected unless a test collected it on purpose (by passing a `diagnostic` hook or intercepting
// process.emitWarning itself). The file fails on any other one.
const unexpectedWarnings: Array<{ code: string; message: string }> = [];
const noteUnexpected = (w: Error & { code?: string }): void => {
  if (w.code?.startsWith('GUARDSTACK_')) unexpectedWarnings.push({ code: w.code, message: w.message });
};
process.on('warning', noteUnexpected);
after(async () => {
  await new Promise((r) => setImmediate(r));
  process.off('warning', noteUnexpected);
  assert.deepEqual(unexpectedWarnings, [], 'no GuardStack cleanup warning may occur outside the tests that provoke one on purpose');
});

const err = (code: string): Error => Object.assign(new Error(code), { code });
const NAME = 'out.txt';
const stageDir = (dir: string): string | undefined => fs.readdirSync(dir).find((n) => n.startsWith('.guardian-stage-'));
const tmpName = (dir: string): string | undefined => fs.readdirSync(dir).find((n) => n.startsWith('.guardian-out-'));
const quiet = (): void => undefined;

function fresh(): string {
  const parent = workspace();
  const dir = path.join(parent, 'ws');
  fs.mkdirSync(dir);
  return dir;
}

// Replaces `file` by something else. The replacement is created BEFORE the original is removed, so the two never share an inode number
// (a file written right after another was deleted can be given the same number, and (dev, ino) could not tell them apart: that is a
// documented limit of the identity check, and it would make these tests depend on the allocator).
function swapFileFor(file: string, kind: 'file' | 'dir' | 'symlink', content = 'foreign'): void {
  const aside = `${file}.replacement`;
  if (kind === 'file') fs.writeFileSync(aside, content);
  else if (kind === 'dir') {
    fs.mkdirSync(aside);
    fs.writeFileSync(path.join(aside, 'inner'), content);
  } else fs.symlinkSync(path.join(path.dirname(file), 'nowhere'), aside);
  fs.rmSync(file, { recursive: true, force: true });
  fs.renameSync(aside, file);
}

// Replaces a STAGING DIRECTORY by a different directory that holds a foreign `file`; returns that file. The directory is deliberately not
// renamed away: Windows refuses to rename a directory that contains an open file (EPERM), and the staged file's descriptor is open inside it
// by design, so a rename would fail on Windows and the attack would never be staged there. Removing the old directory and putting a new one
// in its place needs no rename of the old one on either platform. As in swapFileFor the replacement is built BEFORE the old directory is
// removed, so the two never share an inode number.
function swapDirectoryFor(sd: string, content = 'foreign'): string {
  const aside = `${sd}.replacement`;
  fs.mkdirSync(aside);
  fs.writeFileSync(path.join(aside, 'file'), content);
  fs.rmSync(sd, { recursive: true, force: true });
  fs.renameSync(aside, sd);
  return path.join(sd, 'file');
}

// ---- C1: createFileByHardLink, link retry -----------------------------------------------------------------------------------------------

for (const kind of ['file', 'dir'] as const) {
  test(`hard-link publication: a staged file replaced by a foreign ${kind} after a transient link error aborts, is not linked, and is preserved`, () => {
    const dir = fresh();
    let linkCalls = 0;
    let replaced: string | null = null;
    assert.throws(
      () => createFileByHardLink(dir, NAME, 'data', 0o644, {
        diagnostic: () => undefined,
        link: () => { linkCalls++; throw err('EBUSY'); },
        pause: () => {
          const sd = path.join(dir, stageDir(dir) as string);
          replaced = path.join(sd, 'file');
          swapFileFor(replaced, kind);
        },
      }),
      (e: unknown) => e instanceof UnsafeFileError && /changed while it was being created/.test(e.message),
    );
    assert.equal(linkCalls, 1, 'the link was NOT attempted again');
    assert.equal(fs.existsSync(path.join(dir, NAME)), false, 'nothing was published');
    const r = replaced as unknown as string;
    assert.equal(fs.lstatSync(r).isDirectory(), kind === 'dir', 'the foreign object is still there');
    assert.equal(fs.readFileSync(kind === 'dir' ? path.join(r, 'inner') : r, 'utf8'), 'foreign', 'and untouched');
  });
}

test('hard-link publication: a staging directory swapped for another after a transient link error aborts and keeps what was put there', () => {
  const dir = fresh();
  let linkCalls = 0;
  let foreign = '';
  let hookError: unknown;
  assert.throws(
    () => createFileByHardLink(dir, NAME, 'data', 0o644, {
      diagnostic: () => undefined,
      link: () => { linkCalls++; throw err('EACCES'); },
      pause: () => {
        try {
          foreign = swapDirectoryFor(path.join(dir, stageDir(dir) as string));
        } catch (e) {
          hookError = e; // a hook that failed must be visible as that, not as a puzzling assertion further down
          throw e;
        }
      },
    }),
    UnsafeFileError,
  );
  assert.equal(hookError, undefined, 'the pause hook completed the swap');
  assert.equal(linkCalls, 1);
  assert.equal(fs.existsSync(path.join(dir, NAME)), false);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
});

test('hard-link publication: a transient link error with nothing replaced is still retried and succeeds', () => {
  const dir = fresh();
  let calls = 0;
  const created = createFileByHardLink(dir, NAME, 'data', 0o644, { pause: quiet, link: (a, b) => { if (++calls < 4) throw err('EBUSY'); fs.linkSync(a, b); } });
  assert.equal(created, true);
  assert.equal(calls, 4);
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'data');
  assert.equal(stageDir(dir), undefined, 'no staging directory is left');
});

// ---- C6: the documented transient policy equals the code -------------------------------------------------------------------------------

test('transient policy: link retries EBUSY, EACCES, EAGAIN (bounded) and NOT EPERM; rename retries EPERM, EACCES, EBUSY (bounded)', () => {
  for (const code of ['EBUSY', 'EACCES', 'EAGAIN']) {
    const dir = fresh();
    let calls = 0;
    assert.throws(() => createFileByHardLink(dir, NAME, 'd', 0o644, { pause: quiet, link: () => { calls++; throw err(code); } }), (e: unknown) => e instanceof UnsafeFileError && e.message.includes(code));
    assert.equal(calls, 20, `${code} is retried up to the bound`);
    assert.equal(fs.readdirSync(dir).length, 0, 'nothing left behind');
  }
  const dir = fresh();
  let calls = 0;
  assert.throws(() => createFileByHardLink(dir, NAME, 'd', 0o644, { pause: quiet, link: () => { calls++; throw err('EPERM'); } }), (e: unknown) => e instanceof UnsafeFileError && e.message.includes('EPERM'));
  assert.equal(calls, 1, 'EPERM from link is a permission error and is not retried');

  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const d = fresh();
    let renames = 0;
    assert.throws(() => replaceRegularFile(d, NAME, 'x', 0o644, undefined, { pause: quiet, rename: () => { renames++; throw err(code); } }), (e: unknown) => e instanceof UnsafeFileError && e.message.includes(code));
    assert.equal(renames, 20, `${code} is retried up to the bound`);
    assert.equal(fs.readdirSync(d).length, 0, 'the staged file was removed');
  }
  const d = fresh();
  assert.throws(() => replaceRegularFile(d, NAME, 'x', 0o644, undefined, { pause: quiet, rename: () => { throw err('EIO'); } }), (e: NodeJS.ErrnoException) => e.code === 'EIO');
});

// ---- C2: removeStageNames, unlink retry ------------------------------------------------------------------------------------------------

test('staged-file removal: retries only ever touch a private name; a file put at the staged path meanwhile is never unlinked', () => {
  const dir = fresh();
  const unlinked: string[] = [];
  let foreign = '';
  const diagnostics: SafeFileDiagnostic[] = [];
  assert.throws(
    () => createFileByHardLink(dir, NAME, 'data', 0o644, {
      diagnostic: (d) => diagnostics.push(d),
      unlink: (f) => { unlinked.push(f); throw err('EPERM'); },
      pause: () => {
        const sd = path.join(dir, stageDir(dir) as string);
        foreign = path.join(sd, 'file');
        if (!fs.existsSync(foreign)) swapFileFor(foreign, 'file');
      },
    }),
    UnsafeFileError, // the staged name could not be removed, so the link count stays 2 and the creation fails closed
  );
  assert.ok(unlinked.length > 0 && unlinked.every((f) => path.basename(f).startsWith('.guardian-rm-')), 'every unlink targeted the private name, never the staged path');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign', 'the file put at the staged path was preserved');
  assert.equal(fs.existsSync(path.join(dir, NAME)), false, 'the destination this call created was discarded');
  assert.ok(diagnostics.some((d) => d.operation === 'remove the staged file' && d.code === 'EPERM'), 'the failed removal is reported');
  assert.ok(diagnostics.every((d) => !d.name.includes(path.sep)), 'diagnostics carry base names only');
});

test('staged-file removal: a persistent transient error is bounded, reported, and leaves the staged file in place', () => {
  const dir = fresh();
  let unlinks = 0;
  const diagnostics: SafeFileDiagnostic[] = [];
  assert.throws(
    () => createFileByHardLink(dir, NAME, 'data', 0o644, { pause: quiet, diagnostic: (d) => diagnostics.push(d), unlink: () => { unlinks++; throw err('EBUSY'); } }),
    UnsafeFileError, // the staged name could not be removed, so the link count is 2 and the creation fails closed
  );
  assert.equal(unlinks, 20, 'bounded (10 attempts for each of the two removal passes)');
  assert.ok(diagnostics.some((d) => d.operation === 'remove the staged file' && d.code === 'EBUSY'));
  assert.equal(fs.existsSync(path.join(dir, NAME)), false, 'the destination this call created was discarded');
});

// ---- C3: replaceRegularFile, rename retry -----------------------------------------------------------------------------------------------

for (const kind of ['file', 'dir', 'symlink'] as const) {
  test(`output file: a staged path replaced by a foreign ${kind} after a transient rename error aborts, does not rename it, and preserves it`, (t) => {
    const dir = fresh();
    const dest = path.join(dir, NAME);
    fs.writeFileSync(dest, 'existing output');
    let renames = 0;
    let staged = '';
    try {
      assert.throws(
        () => replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
          beforeRenameCall: () => { staged = path.join(dir, tmpName(dir) as string); },
          rename: () => { renames++; throw err('EBUSY'); },
          pause: () => swapFileFor(staged, kind),
        }),
        (e: unknown) => e instanceof UnsafeFileError && /changed while it was being written/.test(e.message),
      );
    } catch (error) {
      if (kind === 'symlink' && (error as NodeJS.ErrnoException).code === 'EPERM') return void t.skip('symlinks need a privilege on this Windows account');
      throw error;
    }
    assert.equal(renames, 1, 'no second rename');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'existing output', 'the destination was not changed');
    const stat = fs.lstatSync(staged);
    assert.equal(kind === 'dir' ? stat.isDirectory() : kind === 'symlink' ? stat.isSymbolicLink() : stat.isFile(), true, 'the foreign object is still at the staged path');
    if (kind === 'file') assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign');
    if (kind === 'dir') assert.equal(fs.readFileSync(path.join(staged, 'inner'), 'utf8'), 'foreign');
  });
}

test('output file: a destination turned into a directory after a transient rename error aborts the retry; both survive', () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  let renames = 0;
  assert.throws(
    () => replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      rename: () => { renames++; throw err('EPERM'); },
      pause: () => { fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, 'inner'), 'user dir'); },
    }),
    UnsafeFileError,
  );
  assert.equal(renames, 1);
  assert.equal(fs.readFileSync(path.join(dest, 'inner'), 'utf8'), 'user dir');
  assert.equal(tmpName(dir), undefined, 'our own staged file (still ours) was removed');
});

test('output file: the directory swapped after a transient rename error aborts the retry', () => {
  const parent = workspace();
  const dir = path.join(parent, 'ws');
  fs.mkdirSync(dir);
  let renames = 0;
  let moved = false;
  try {
    assert.throws(
      () => replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
        rename: () => { renames++; throw err('EBUSY'); },
        pause: () => { fs.renameSync(dir, `${dir}.away`); fs.mkdirSync(dir); moved = true; },
      }),
      UnsafeFileError,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM' || (error as NodeJS.ErrnoException).code === 'EBUSY') return; // Windows refused to move the directory: the attack cannot be staged
    throw error;
  }
  assert.ok(moved);
  assert.equal(renames, 1);
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing was written into the new directory');
});

test('output file: a transient rename error with nothing replaced is still retried and replaces the file', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'old');
  let calls = 0;
  const existed = replaceRegularFile(dir, NAME, 'new', 0o644, undefined, { pause: quiet, rename: (a, b) => { if (++calls < 3) throw err('EBUSY'); fs.renameSync(a, b); } });
  assert.equal(existed, true);
  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'new');
  assert.equal(tmpName(dir), undefined);
});

// ---- discardCreated: retry revalidation --------------------------------------------------------------------------------------------------

test('discarding a created file: a replacement that appears after a transient unlink error is never removed', () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  const unlinked: string[] = [];
  const diagnostics: SafeFileDiagnostic[] = [];
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      diagnostic: (d) => diagnostics.push(d),
      unlinkCreated: (f) => { unlinked.push(f); throw err('EBUSY'); },
      pause: () => { if (!fs.existsSync(dest)) swapFileFor(dest, 'file'); },
    }),
    /primary failure/,
  );
  assert.ok(unlinked.length > 0 && unlinked.every((f) => f !== dest), 'only the private name was ever unlinked');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'foreign', 'the replacement survived');
  assert.deepEqual(diagnostics.map((d) => `${d.operation}:${d.code}`), ['remove the incomplete file:EBUSY'], 'the incomplete file that could not be removed is reported');
});

// ---- D: close and cleanup error handling -----------------------------------------------------------------------------------------------

const failingClose = (code = 'EIO') => (fd: number): void => {
  fs.closeSync(fd); // really release the descriptor, then report the failure
  throw err(code);
};

for (const [label, make] of [
  ['exclusive open', (dir: string, hooks: object) => createFileExclusive(dir, NAME, 'data', 0o644, hooks)],
  ['hard-link publication', (dir: string, hooks: object) => createFileByHardLink(dir, NAME, 'data', 0o644, hooks)],
] as const) {
  test(`${label}: a failing close() does not skip cleanup and does not mask the original error`, () => {
    const dir = fresh();
    const diagnostics: SafeFileDiagnostic[] = [];
    assert.throws(
      () => make(dir, { afterWrite: () => { throw new UnsafeFileError('original failure'); }, close: failingClose(), diagnostic: (d: SafeFileDiagnostic) => diagnostics.push(d) }),
      (e: unknown) => e instanceof UnsafeFileError && e.message === 'original failure',
    );
    assert.equal(fs.existsSync(path.join(dir, NAME)), false, 'the file this call created was still removed');
    assert.equal(stageDir(dir), undefined, 'no staging directory is left');
    assert.deepEqual(diagnostics, [{ operation: 'close', name: NAME, code: 'EIO' }], 'the secondary close error is reported, with a base name and a code only');
  });

  test(`${label}: a close() that fails after a successful write is a failure, never a success, and the file is removed`, () => {
    const dir = fresh();
    const diagnostics: SafeFileDiagnostic[] = [];
    assert.throws(() => make(dir, { close: failingClose('ENOSPC'), diagnostic: (d: SafeFileDiagnostic) => diagnostics.push(d) }), (e: NodeJS.ErrnoException) => e.code === 'ENOSPC');
    assert.equal(fs.existsSync(path.join(dir, NAME)), false);
    assert.deepEqual(diagnostics, [], 'it is the primary error here, so it is thrown, not reported twice');
  });
}

test('close() and cleanup both failing: the original error stays primary and both secondary failures are reported', () => {
  const dir = fresh();
  const diagnostics: SafeFileDiagnostic[] = [];
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterWrite: () => { throw new UnsafeFileError('original failure'); },
      close: failingClose('EIO'),
      unlinkCreated: () => { throw err('EROFS'); },
      diagnostic: (d) => diagnostics.push(d),
    }),
    (e: unknown) => e instanceof UnsafeFileError && e.message === 'original failure',
  );
  assert.deepEqual(diagnostics.map((d) => `${d.operation}:${d.code}`).sort(), ['close:EIO', 'remove the incomplete file:EROFS']);
  const left = fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-'));
  assert.equal(left.length, 1, 'the incomplete file that could not be removed is kept under its private name, and that was not hidden');
  assert.equal(fs.readFileSync(path.join(dir, left[0] as string), 'utf8'), 'data');
});

test('with no diagnostic hook a secondary failure becomes a process warning that names no path and no content', () => {
  const dir = fresh();
  const seen: Array<{ code?: string; text: string }> = [];
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const code = (rest[0] as { code?: string } | undefined)?.code;
    if (code === 'GUARDSTACK_SAFE_FILE_CLEANUP') { seen.push({ code, text: String(warning) }); return; }
    return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    assert.throws(() => createFileExclusive(dir, NAME, 'secret-content', 0o644, { afterWrite: () => { throw new UnsafeFileError('original failure'); }, close: failingClose('EIO') }), /original failure/);
  } finally {
    process.emitWarning = original;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0]?.text ?? '', /EIO/);
  assert.ok(!(seen[0]?.text ?? '').includes(dir), 'no directory path in the message');
  assert.ok(!(seen[0]?.text ?? '').includes('secret-content'));
});

test('a throwing diagnostic reporter cannot change the outcome', () => {
  const dir = fresh();
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, { afterWrite: () => { throw new UnsafeFileError('original failure'); }, close: failingClose(), diagnostic: () => { throw new Error('reporter bug'); } }),
    /original failure/,
  );
});

test('append: a failing close() after the append is not reported as success; after a failure it does not mask it', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'a\n');
  assert.throws(() => appendToRegularFile(dir, NAME, 1000, () => 'b\n', { close: failingClose('EIO') }), (e: NodeJS.ErrnoException) => e.code === 'EIO');

  const diagnostics: SafeFileDiagnostic[] = [];
  assert.throws(
    () => appendToRegularFile(dir, NAME, 1000, () => { throw new UnsafeFileError('decide failed'); }, { close: failingClose('EIO'), diagnostic: (d) => diagnostics.push(d) }),
    /decide failed/,
  );
  assert.deepEqual(diagnostics.map((d) => d.operation), ['close']);
  assert.equal(appendToRegularFile(dir, NAME, 1000, () => 'c\n'), true, 'and the normal path still works');
});

// ---- Inode reuse ---------------------------------------------------------------------------------------------------------------------------
//
// These tests delete the original FIRST and write the replacement afterwards, which is exactly what lets an allocator hand the replacement
// the original's inode number. The staged inode is pinned by an open descriptor (POSIX), so that cannot happen and the swap is detected.
// Windows keeps no pin (see pin() in safe-file.ts), so the guarantee is only asserted where it is made.
const posixOnly = { skip: process.platform === 'win32' ? 'pinning is not used on Windows (see safe-file.ts)' : false } as const;

function deleteThenRecreate(file: string, content = 'foreign'): bigint {
  const original = fs.lstatSync(file, { bigint: true }).ino;
  fs.rmSync(file);
  fs.writeFileSync(file, content);
  return original;
}

test('inode reuse: a staged output file deleted and re-created after a transient rename error is detected, not renamed', posixOnly, () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'existing output');
  let renames = 0;
  let staged = '';
  let originalIno = 0n;
  assert.throws(
    () => replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      beforeRenameCall: () => { staged = path.join(dir, tmpName(dir) as string); },
      rename: () => { renames++; throw err('EBUSY'); },
      pause: () => { if (originalIno === 0n) originalIno = deleteThenRecreate(staged); },
    }),
    (e: unknown) => e instanceof UnsafeFileError && /changed while it was being written/.test(e.message),
  );
  assert.equal(renames, 1, 'no second rename');
  assert.notEqual(fs.lstatSync(staged, { bigint: true }).ino, originalIno, 'the replacement could not be given the pinned inode');
  assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign', 'the replacement was preserved');
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'existing output');
});

test('inode reuse: a staged file deleted and re-created after a transient link error is detected, not linked', posixOnly, () => {
  const dir = fresh();
  let linkCalls = 0;
  let replaced = '';
  assert.throws(
    () => createFileByHardLink(dir, NAME, 'data', 0o644, {
      diagnostic: () => undefined,
      link: () => { linkCalls++; throw err('EBUSY'); },
      pause: () => {
        replaced = path.join(dir, stageDir(dir) as string, 'file');
        if (fs.readFileSync(replaced, 'utf8') !== 'foreign') deleteThenRecreate(replaced);
      },
    }),
    UnsafeFileError,
  );
  assert.equal(linkCalls, 1);
  assert.equal(fs.existsSync(path.join(dir, NAME)), false);
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'foreign');
});

test('inode reuse: a destination deleted and re-created at the instant before an incomplete file is discarded is not removed', posixOnly, () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  let recreated = false;
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      // delete the file this call created and write another one right after: without the open descriptor the new file may be given the same
      // inode number and would be taken for the created one and deleted
      beforeRemove: (file) => { if (!recreated) { recreated = true; deleteThenRecreate(file); } },
    }),
    /primary failure/,
  );
  assert.ok(recreated);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'foreign', 'the re-created file was not mistaken for the created one');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-')), []);
});

// ---- Check then act -----------------------------------------------------------------------------------------------------------------------

// On Windows createFileExclusive publishes through a staging directory, and replaceRegularFile creates its staged output through
// createFileExclusive, so beforeRemove and beforeMove also fire for the removal of the STAGED FILE inside `.guardian-stage-*`. A one-shot hook
// that swaps "the first file it sees" would then act on the wrong removal on Windows. Every hook below acts only on the path the scenario is about.

test('check then act: a foreign file swapped in BEFORE the last identity check is detected, never moved and never deleted', () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  const diagnostics: SafeFileDiagnostic[] = [];
  let swapped = false;
  let moves = 0;
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      diagnostic: (d) => diagnostics.push(d),
      beforeRemove: (file) => { if (file === dest && !swapped) { swapped = true; swapFileFor(file, 'file'); } },
      beforeMove: (file) => { if (file === dest) moves++; },
    }),
    /primary failure/,
  );
  assert.ok(swapped, 'the race was staged');
  assert.equal(moves, 0, 'the identity was checked again right before the first rename, so the foreign file was never moved');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'foreign', 'the foreign file is still under its own name, untouched');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-')), [], 'no private name was ever made');
  assert.deepEqual(diagnostics, []);
});

test('check then act: a foreign file swapped in at the instant between the identity check and the removal is moved aside and put back, never deleted', () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  const diagnostics: SafeFileDiagnostic[] = [];
  let swapped = false;
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      diagnostic: (d) => diagnostics.push(d),
      // beforeMove is the instant after the last identity check and before the rename: the window no check can close
      beforeMove: (file) => { if (file === dest && !swapped) { swapped = true; swapFileFor(file, 'file'); } },
    }),
    /primary failure/,
  );
  assert.ok(swapped, 'the race was staged');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'foreign', 'the foreign file is back under its own name, untouched');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-')), [], 'no private name is left behind');
  assert.deepEqual(diagnostics, []);
});

test('check then act: a foreign file swapped in BEFORE the last identity check while a staged output file is cleaned up after a failed rename', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'existing output');
  let swapped = false;
  let moves = 0;
  let staged = '';
  assert.throws(
    () => replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      beforeRenameCall: () => { staged = path.join(dir, tmpName(dir) as string); },
      rename: () => { throw err('EIO'); },
      beforeRemove: (file) => { if (file === staged && !swapped) { swapped = true; swapFileFor(file, 'file'); } },
      beforeMove: (file) => { if (file === staged) moves++; },
    }),
    (e: NodeJS.ErrnoException) => e.code === 'EIO',
  );
  assert.ok(swapped);
  assert.equal(moves, 0, 'never moved');
  assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign', 'the foreign file that replaced the staged file survived the cleanup');
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'existing output');
});

test('check then act: the same swap while a staged output file is cleaned up after a failed rename', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'existing output');
  let swapped = false;
  let staged = '';
  assert.throws(
    () => replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      beforeRenameCall: () => { staged = path.join(dir, tmpName(dir) as string); },
      rename: () => { throw err('EIO'); },
      beforeMove: (file) => { if (file === staged && !swapped) { swapped = true; swapFileFor(file, 'file'); } },
    }),
    (e: NodeJS.ErrnoException) => e.code === 'EIO',
  );
  assert.ok(swapped);
  assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign', 'the foreign file that replaced the staged file survived the cleanup');
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'existing output');
});

test('check then act: a foreign DIRECTORY swapped in BEFORE the last identity check is detected, never moved and never deleted', () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  const diagnostics: SafeFileDiagnostic[] = [];
  let swapped = false;
  let moves = 0;
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      diagnostic: (d) => diagnostics.push(d),
      beforeRemove: (file) => { if (file === dest && !swapped) { swapped = true; swapFileFor(file, 'dir'); } },
      beforeMove: (file) => { if (file === dest) moves++; },
    }),
    /primary failure/,
  );
  assert.ok(swapped);
  assert.equal(moves, 0);
  assert.equal(fs.readFileSync(path.join(dest, 'inner'), 'utf8'), 'foreign', 'the foreign directory is where it was, intact');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-')), []);
  assert.deepEqual(diagnostics, []);
});

test('check then act: a foreign DIRECTORY swapped in at that instant cannot be put back safely, so it is kept under a private name and reported', () => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  const diagnostics: SafeFileDiagnostic[] = [];
  let swapped = false;
  assert.throws(
    () => createFileExclusive(dir, NAME, 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      diagnostic: (d) => diagnostics.push(d),
      beforeMove: (file) => { if (file === dest && !swapped) { swapped = true; swapFileFor(file, 'dir'); } },
    }),
    /primary failure/,
  );
  assert.ok(swapped);
  const kept = fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, kept[0] as string, 'inner'), 'utf8'), 'foreign', 'its content is intact');
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]?.operation ?? '', /foreign non-file moved aside/);
});

// ---- Warnings are bounded -----------------------------------------------------------------------------------------------------------------

test('process warnings for cleanup failures are de-duplicated and capped per code', async () => {
  const { cleanupWarning, resetCleanupWarnings } = await import('../src/utils/cleanup-warnings.js');
  resetCleanupWarnings();
  const seen: Array<string | undefined> = [];
  const original = process.emitWarning;
  process.emitWarning = ((_w: string | Error, ...rest: unknown[]) => { seen.push((rest[0] as { code?: string } | undefined)?.code); }) as typeof process.emitWarning;
  try {
    for (let i = 0; i < 3; i++) cleanupWarning('GUARDSTACK_TEST_CODE', 'same-key', 'same');
    for (let i = 0; i < 20; i++) cleanupWarning('GUARDSTACK_TEST_CODE', `key-${i}`, 'different');
  } finally {
    process.emitWarning = original;
    resetCleanupWarnings();
  }
  assert.equal(seen.filter((c) => c === 'GUARDSTACK_TEST_CODE').length, 5, 'one for the repeated key and four more, then capped');
  assert.equal(seen.filter((c) => c === 'GUARDSTACK_CLEANUP_WARNINGS_SUPPRESSED').length, 1, 'one notice says the rest are suppressed');
});

// ---- Windows-oriented identity (unit level: strict mode is forced; this has NOT been run on Windows) ------------------------------------

test('file identity: dev and ino must match; creation time is compared in strict mode only when both sides carry a real one', () => {
  const base = { dev: 1n, ino: 7n, birthtimeNs: 5_000n };
  assert.equal(sameFile(base, { dev: 1n, ino: 7n, birth: 5_000n }, true), true);
  assert.equal(sameFile(base, { dev: 1n, ino: 8n, birth: 5_000n }, true), false, 'another inode');
  assert.equal(sameFile(base, { dev: 2n, ino: 7n, birth: 5_000n }, true), false, 'another device');
  assert.equal(sameFile(base, { dev: 1n, ino: 7n, birth: 6_000n }, true), false, 'a recycled id with a different creation time');
  assert.equal(sameFile(base, { dev: 1n, ino: 7n, birth: 6_000n }, false), true, 'POSIX mode does not compare birth times');
  assert.equal(sameFile({ ...base, birthtimeNs: 0n }, { dev: 1n, ino: 7n, birth: 6_000n }, true), true, 'a volume that reports no creation time is not compared');
  assert.equal(sameFile(base, { dev: 1n, ino: 7n }, true), true, 'an identity without a creation time is not compared');
  assert.equal(sameFile(base, { dev: 1n, ino: 7n, birthtimeNs: 5_000n }, true), true, 'a BigIntStats works as the identity');
});

test('the identity reported for a created file carries its creation time, so strict mode has something to compare', () => {
  const dir = fresh();
  let seen: { dev: bigint; ino: bigint; birth?: bigint } | null = null;
  assert.equal(createFileExclusive(dir, NAME, 'x', 0o644, { created: (id) => { seen = id; } }), true);
  const id = seen as { dev: bigint; ino: bigint; birth?: bigint } | null;
  assert.ok(id && typeof id.birth === 'bigint');
  assert.equal(sameFile(fs.lstatSync(path.join(dir, NAME), { bigint: true }), id as { dev: bigint; ino: bigint; birth?: bigint }, true), true);
});

// ---- A staged path swapped in the instant before link() ----------------------------------------------------------------------------------

test('hard-link publication: a staged path swapped in the instant before link() does not leave a destination name bound to the foreign file', () => {
  const dir = fresh();
  const diagnostics: SafeFileDiagnostic[] = [];
  let foreign = '';
  assert.throws(
    () => createFileByHardLink(dir, NAME, 'data', 0o644, {
      diagnostic: (d) => diagnostics.push(d),
      link: (stagedFile, destination) => {
        // after verifyStage and before the link itself: the staged name now belongs to something else
        foreign = stagedFile;
        swapFileFor(stagedFile, 'file');
        fs.linkSync(stagedFile, destination);
      },
    }),
    (e: unknown) => e instanceof UnsafeFileError && /changed while it was being created/.test(e.message),
  );
  assert.equal(fs.existsSync(path.join(dir, NAME)), false, 'the name this call created for the foreign file was dropped');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign', 'the foreign file is untouched under its own name');
  assert.equal(fs.lstatSync(foreign).nlink, 1, 'and is back to a single link');
  assert.deepEqual(diagnostics.map((d) => d.operation), ['remove the staging directory'], 'only the staging directory kept for the foreign file is reported');
});
