import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupWarning } from '../../utils/cleanup-warnings.js';
import { InputError, errorCode } from '../../utils/errors.js';

// Writes to files directly inside a directory we own (the workspace root or .guardian/) must never be steered
// elsewhere by a symlink, a dangling symlink, a device or a FIFO that a hostile repository planted there.
// Node has no openat2/RESOLVE_BENEATH, so each write combines three checks: refuse links up front (works where
// O_NOFOLLOW does not exist), open with O_NOFOLLOW (+ O_EXCL when creating, which never follows a link, dangling or
// not), then confirm the descriptor we hold is still the file the path names before a single byte is written.
//
// Windows is the exception to the open step. There O_NOFOLLOW is 0 and O_CREAT|O_EXCL *follows* a dangling symlink and
// creates its target, so createFileExclusive never opens the destination on Windows. It creates the file in a private
// staging directory next to the destination (same volume) and publishes it with fs.linkSync, which fails with EEXIST
// for any existing entry, a dangling symlink included, and so can neither overwrite nor follow anything. If hard links
// are unavailable it fails closed (UnsafeFileError); it never falls back to O_EXCL.
//
// What this cannot guarantee (Node exposes no openat/unlinkat/O_DIRECTORY handles, so the directory cannot be pinned):
// - The checks are before-and-after comparisons, not atomic. A directory or file swapped in the instant after the
//   last check, or swapped and restored between two checks, is not detected. Nothing is written to a path that has
//   already been seen to change, but a swap in the final instruction window cannot be ruled out.
// - Directory identity is the (dev, ino) pair of the directory plus its realpath. On a file system that reports
//   ino 0 or reuses numbers (some network and FUSE mounts, FAT-family volumes) two directories can look identical.
// - Hard-link publication (Windows) is still path based: linkSync takes two paths. The directory is verified (realpath,
//   dev/ino) and the staged file is re-checked immediately before the link and the result is verified immediately
//   after, but a swap in the instant between the last check and linkSync is not excluded; it is detected afterwards and
//   the file this call created is removed. If the directory is renamed away between staging and publication, the
//   staging directory goes with it, cannot be reached by path and is left behind inside the moved directory while
//   nothing is created at the destination. If removing the staged name or directory fails (a handle held by an
//   antivirus or indexer, say) an empty `.guardian-stage-*` directory can remain; the link-count check then fails
//   the creation closed. Hard links need NTFS or ReFS: FAT, exFAT and some network shares refuse them and creation
//   fails with an UnsafeFileError there. A file exists at the destination, empty, between publication and the write,
//   exactly as with the exclusive open. Whether an open handle inside a directory stops it being renamed on Windows
//   is a sharing-mode behaviour this code does not rely on.
// - Removals do not "check, then unlink the path": they rename the path to a private name, verify what moved, and only
//   then unlink that private name (removeIfIdentity). A foreign object swapped in at any instant is moved aside and put
//   back, never deleted. What remains: for an instant a foreign object sits under another name; a foreign directory or
//   symlink cannot be put back without a replacing rename, so it is kept under the private name and reported; and on a
//   volume WITHOUT hard links a foreign file cannot be linked back either (restoring it with rename() could overwrite a
//   file created in that instant), so it is likewise kept under the private name and reported (verified on exFAT).
// - The staging DIRECTORY is removed with rmdir, which refuses a directory that holds anything. A swap at that instant
//   could only remove an EMPTY directory that something created at a random mkdtemp name of ours within microseconds;
//   nothing with content can be lost, and nobody has a legitimate reason to create that name. This was investigated and
//   deliberately left as it is: a rename-aside-and-restore of a directory would need a replacing rename to put it back.
// - link() of the staged path and rename() of the staged output file are by path, and Node cannot link or rename by
//   descriptor, so the instant between the last check and the call stays two steps. Both are verified AFTER: a staged path
//   swapped before link() leaves a destination name bound to the foreign file, which is detected and that name (only the
//   name this call just created) is dropped; a staged path swapped before rename() has already replaced the destination,
//   which is detected and reported, not undone. Doing either needs write access to the directory, which already allows
//   renaming over the destination directly, so this is detection, not a privilege boundary.
// - Retries re-verify identity before each attempt (see retryTransient), and retried removals only touch the private name.
// - Identity is (dev, ino) plus, where the volume reports one, the creation time on Windows (sameFile). An allocator may
//   reuse an inode number after the file was deleted. On POSIX the staged inode is pinned by an open descriptor, taken
//   while the creating descriptor is still open, for as long as it is judged (pin), so no replacement can be given its
//   number. A staged file that cannot be pinned is simply not pinned (the checks still run). A removal decided by content
//   (removeRegularFileIfContent) is stricter: on POSIX it REQUIRES the pin and fails closed without it (pinForRemoval). The
//   pin is taken after the inspection, so an inode number recycled in that instant is not detectable by identity alone;
//   the byte-for-byte content check on the moved file is what then decides, and a file that is not exactly `expected` is
//   never deleted. On Windows NO descriptor is kept: an open handle there would keep a deleted name occupied (pending delete)
//   and make the staging-directory removal fail, which cannot be verified without Windows; the NTFS file reference
//   carries a sequence number and the creation time is compared as well, but that has NOT been run on Windows. Files on
//   a volume that reports inode 0 or no creation time get no recycled-id protection beyond the checks above.
// - A cleanup that cannot finish (a removal that fails, a close() that fails after another error) is never thrown over
//   the operation's own error and never silent: it is reported once through the diagnostic seam, or as a process warning
//   (code GUARDSTACK_SAFE_FILE_CLEANUP) that carries the operation, the base name and the error code only.

export class UnsafeFileError extends InputError {
  constructor(message: string) {
    super(message, 'unsafe_file');
  }
}

// An UnsafeFileError that says specifically "the file was replaced or rewritten while it was being read" (readRegularFileBounded). Unlike a link or a
// wrong file type this can be an ordinary concurrent writer (atomic replace by rename), so a caller that reads a file other processes update may retry.
export class FileChangedWhileReadingError extends UnsafeFileError {
  constructor(name: string) {
    super(`${name} changed while it was being read`);
    this.name = 'FileChangedWhileReadingError';
  }
}

// An UnsafeFileError that says specifically "over the size bound" (readRegularFileBounded), with the size the descriptor reported, so a caller can
// tell an oversized file from a link or a changed file without parsing a message.
export class FileTooLargeError extends UnsafeFileError {
  readonly size: bigint;
  constructor(message: string, size: bigint) {
    super(message);
    this.name = 'FileTooLargeError';
    this.size = size;
  }
}

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export type FileIdentity = { dev: bigint; ino: bigint; birth?: bigint };

// FILE identity (directories keep plain dev/ino). dev and ino always have to match. Where the platform's file id is the weakest guard, the
// creation time is compared as well when BOTH sides carry a real one (non-zero; exFAT-over-FUSE, for one, reports 0 and is then not compared):
//   - Windows: ino is the NTFS file reference (MFT record number plus a sequence number that changes when a record is reused), so an id
//     recycled for a different file is not expected; ReFS ids are 128 bit and are truncated to 64 here; FAT/exFAT ids are synthesized. The
//     creation time makes a recycled id with a different file fail the check. NOTE: NTFS "file tunneling" can give a file re-created under the
//     same name within seconds the OLD creation time, so the creation time is an additional guard, never the only one.
//   - POSIX: birth times are not reliable across file systems (some fall back to ctime, which changes on rename and link), so they are not
//     compared; the staged inode is pinned by an open descriptor instead (see pin).
// This has been exercised on Linux only (strict mode forced in a unit test); it has NOT been run on Windows.
export function sameFile(st: { dev: bigint; ino: bigint; birthtimeNs?: bigint }, id: { dev: bigint; ino: bigint; birth?: bigint; birthtimeNs?: bigint }, strictBirth: boolean = process.platform === 'win32'): boolean {
  if (st.ino !== id.ino || st.dev !== id.dev) return false;
  if (!strictBirth) return true;
  const a = st.birthtimeNs;
  const b = id.birth ?? id.birthtimeNs;
  return a === undefined || b === undefined || a === 0n || b === 0n || a === b;
}

// The ONE way a FILE's identity is taken from a stat result: dev, ino and the creation time the stat reported, so sameFile() can use it where it applies
// (Windows). An identity built by hand as { dev, ino } silently turns that comparison off (a missing creation time reads as "unknown").
// Directories keep plain dev/ino (see directoryIdentity).
export function fileIdentityOf(st: { dev: bigint; ino: bigint; birthtimeNs?: bigint }): FileIdentity {
  return st.birthtimeNs === undefined ? { dev: st.dev, ino: st.ino } : { dev: st.dev, ino: st.ino, birth: st.birthtimeNs };
}

// A file with more than one directory entry can be changed through any of them: appending to a hard-linked .gitignore
// or opening a hard-linked cache.db edits the other path too, and no symlink check notices. The link count comes from
// lstat/fstat on every platform Node supports (NTFS and ReFS included, where libuv reads the real count), so the
// same check serves Windows and Unix. File systems that cannot hold hard links (FAT, exFAT) always report 1, and
// a file system that misreports the count cannot be detected from here.
export function isHardLinked(stat: { nlink: bigint | number }): boolean {
  return BigInt(stat.nlink) > 1n;
}

export function hardLinkMessage(name: string): string {
  return `${name} has more than one hard link`;
}

type Target = { file: string; name: string; realDir: string; dirId: FileIdentity };

function target(dir: string, name: string): Target {
  if (name.length === 0 || name === '.' || name === '..' || path.basename(name) !== name || name.includes('\0') || name.includes('\\')) {
    throw new UnsafeFileError(`Unsafe file name: ${name}`);
  }
  return { file: path.join(dir, name), name, realDir: realDirectory(dir, name), dirId: directoryIdentity(dir, name) };
}

function realDirectory(dir: string, name: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    throw new UnsafeFileError(`Cannot resolve the directory that holds ${name}`);
  }
}

// dev/ino of the directory itself. realpath alone cannot tell a directory from a different one later created at the
// same path (rename away, mkdir again): the string is identical, the identity is not.
function directoryIdentity(dir: string, name: string): FileIdentity {
  try {
    const stat = fs.statSync(dir, { bigint: true });
    if (stat.isDirectory()) return { dev: stat.dev, ino: stat.ino };
  } catch {
    // reported below
  }
  throw new UnsafeFileError(`Cannot resolve the directory that holds ${name}`);
}

// null when the path does not exist. A symlink (dangling or not), directory, device, FIFO or hard-linked file is refused.
// inspectRegular returns the full lstat result (the read helper needs its creation time); regularFileIdentity keeps its (dev, ino) contract.
function inspectRegular(file: string): fs.BigIntStats | null {
  const name = path.basename(file);
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(file, { bigint: true });
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new UnsafeFileError(`Cannot inspect ${name} (${code ?? 'unknown error'})`);
  }
  if (stat.isSymbolicLink()) throw new UnsafeFileError(`${name} is a symbolic link`);
  if (!stat.isFile()) throw new UnsafeFileError(`${name} is not a regular file`);
  if (isHardLinked(stat)) throw new UnsafeFileError(hardLinkMessage(name));
  return stat;
}

export function regularFileIdentity(file: string): FileIdentity | null {
  const stat = inspectRegular(file);
  return stat === null ? null : fileIdentityOf(stat);
}

// The descriptor we hold must still be what the path names, that path must not have become a link (symbolic or
// hard, the latter re-read from the descriptor itself), and the directory above it must still be the very directory
// we started in: same realpath and same dev/ino.
function verifyHeld(t: Target, dir: string, fd: number, held: fs.BigIntStats, action = 'updated'): void {
  const changed = () => (action === 'read' ? new FileChangedWhileReadingError(t.name) : new UnsafeFileError(`${t.name} changed while it was being ${action}`));
  let named: fs.BigIntStats;
  try {
    named = fs.lstatSync(t.file, { bigint: true });
  } catch {
    throw changed();
  }
  // On the read path a name that has become a symbolic link is reported as one (not retried, unlike an ordinary replacement). This only labels a failure: the
  // descriptor is what was read from, and the link is never followed.
  if (action === 'read' && named.isSymbolicLink()) throw new UnsafeFileError(`${t.name} is a symbolic link`);
  if (named.isSymbolicLink() || !named.isFile() || !sameFile(named, held)) throw changed();
  if (isHardLinked(named) || isHardLinked(fs.fstatSync(fd, { bigint: true }))) throw new UnsafeFileError(hardLinkMessage(t.name));
  verifyDirectory(t, dir, action);
}

// The descriptor opened by readRegularFileBounded is not the file that was inspected. On Windows (no O_NOFOLLOW) the open itself may have FOLLOWED a link that took the
// name after the inspection; say so when lstat (which never follows, never opens and never reads) confirms it. This only chooses the error class of a refusal that
// is already decided: whatever the answer, nothing is read and the read fails closed. A name that cannot be looked at, or that is anything but a link, stays the
// ordinary (retryable) "changed while it was being read".
function identityChangeError(file: string, name: string): UnsafeFileError {
  try {
    if (fs.lstatSync(file, { bigint: true }).isSymbolicLink()) return new UnsafeFileError(`${name} is a symbolic link`);
  } catch {
    // vanished or unreadable: not a confirmed link
  }
  return new FileChangedWhileReadingError(name);
}

// The directory above the file must still be the one we started in: same realpath and same dev/ino.
function verifyDirectory(t: Target, dir: string, action: string): void {
  const now = directoryIdentity(dir, t.name);
  if (realDirectory(dir, t.name) !== t.realDir || now.ino !== t.dirId.ino || now.dev !== t.dirId.dev) {
    throw action === 'read' ? new FileChangedWhileReadingError(t.name) : new UnsafeFileError(`${t.name} changed while it was being ${action}`);
  }
}

// Test seams: each runs at one exact point of createFileExclusive so a test can swap something there. Production
// callers never pass them.
// beforeOpen: after the existence check, before anything is created. afterOpen: the new file exists at its path and
// is ours, not yet verified. afterWrite: the data is written, the last verification has not run. beforePublish is
// called by the hard-link strategy only, immediately before the staged file is linked into place.
// created receives the identity of the file this call made, read from the descriptor it holds (so it cannot be a file swapped in later).
//
// TRANSIENT ERROR POLICY (one table; the code below uses exactly these sets). Windows reports a file that a scanner, indexer or another
// process has open briefly as a sharing or access error. An error from an operation on a name WE created is retried a bounded number of
// times, and only the failing call is repeated, BUT never blindly: before every retry the caller's `guard` re-checks that the path still
// names the object this operation created (and that the directory is still the one we started in). If it does not, the retry is not made
// and the guard's error is thrown; a transient error is never a licence to act on whatever now sits at the path.
//   rename of the staged output file   EPERM, EACCES, EBUSY   (TRANSIENT_SHARING; Windows reports a rename over a file somebody has open this way)
//   unlink of a staged or created file EPERM, EACCES, EBUSY   (TRANSIENT_SHARING)
//   link that publishes a staged file  EBUSY, EACCES, EAGAIN  (TRANSIENT_LINK) -- EPERM is deliberately NOT retried: on Windows a link failing
//                                      with EPERM is ERROR_ACCESS_DENIED (a permission error, not a sharing one), there is no evidence that
//                                      waiting changes it, and it is surfaced at once as "cannot be created safely".
// After the last attempt the original error is thrown.
const TRANSIENT_SHARING: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);
const TRANSIENT_LINK: ReadonlySet<string> = new Set(['EBUSY', 'EACCES', 'EAGAIN']);
const TRANSIENT_ATTEMPTS = 20;
const pauseSync = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// `guard` runs before every attempt after the first and throws to abort (an UnsafeFileError, or any error: it is thrown as it is, in place of
// the transient one, and the operation is not repeated). `pause` is a test seam so that a test can act between a failure and the retry.
function retryTransient<T>(op: () => T, codes: ReadonlySet<string> = TRANSIENT_SHARING, attempts = TRANSIENT_ATTEMPTS, guard?: () => void, pause: (ms: number) => void = pauseSync): T {
  let delay = 2;
  for (let attempt = 1; ; attempt++) {
    try {
      return op();
    } catch (err) {
      if (!codes.has(errorCode(err) ?? '') || attempt >= attempts) throw err;
      pause(delay);
      delay = Math.min(50, delay * 2);
      guard?.(); // revalidate what the path names before the next attempt; throws to abort
    }
  }
}

// What a cleanup step that could not finish tells the caller. Only the operation, the file's base name and the error code: no path, no
// message text, no file content.
export type SafeFileDiagnostic = { operation: string; name: string; code: string };
function reportSecondary(report: ((d: SafeFileDiagnostic) => void) | undefined, operation: string, file: string, err: unknown): void {
  const code = errorCode(err) ?? 'UNKNOWN';
  if (code === 'ENOENT') return; // already gone: what the cleanup wanted
  const d: SafeFileDiagnostic = { operation, name: path.basename(file), code };
  try {
    if (report) report(d);
    else cleanupWarning('GUARDSTACK_SAFE_FILE_CLEANUP', `${operation}|${d.name}|${code}`, `GuardStack could not ${operation} ${d.name} (${code}); a leftover may remain and nothing else was changed.`);
  } catch {
    // a failing reporter must not change the outcome of the operation
  }
}

export type CreateHooks = { diagnostic?: (d: SafeFileDiagnostic) => void; close?: (fd: number) => void; pause?: (ms: number) => void; beforeOpen?: () => void; afterOpen?: () => void; afterWrite?: () => void; beforePublish?: () => void; created?: (identity: FileIdentity) => void; link?: (existing: string, target: string) => void; unlink?: (file: string) => void; unlinkCreated?: (file: string) => void; beforeRemove?: (file: string) => void; beforeMove?: (file: string) => void };

// Creates `dir/name` only if nothing exists there. Returns true when created, false when a regular file was
// already present (left untouched). Throws UnsafeFileError for a link or any non-regular file, without writing.
// Like appendToRegularFile, the descriptor from the exclusive open is checked against the path and against the
// directory it was opened in before a byte is written and again after. If a check fails the file this call created
// is removed, but only while the path still names that very file; anything else found there is left alone.
// On Windows the file is published by hard link instead (see createFileByHardLink); the results are the same.
export function createFileExclusive(dir: string, name: string, data: string, mode = 0o644, hooks: CreateHooks = {}): boolean {
  // Read at call time. On Windows O_CREAT|O_EXCL without O_NOFOLLOW would follow a dangling symlink, so that path is
  // never taken there.
  if (process.platform === 'win32') return createFileByHardLink(dir, name, data, mode, hooks);
  return createFileByExclusiveOpen(dir, name, data, mode, hooks);
}

function createFileByExclusiveOpen(dir: string, name: string, data: string, mode: number, hooks: CreateHooks): boolean {
  const t = target(dir, name);

  for (let attempt = 0; attempt < 3; attempt++) {
    if (regularFileIdentity(t.file) !== null) return false;
    hooks.beforeOpen?.();

    let fd: number;
    try {
      fd = fs.openSync(t.file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
      // Lost a race: something appeared after the check above. Accept it only if it is a plain file. If it has
      // vanished again, look once more rather than report a file that is not there.
      if (regularFileIdentity(t.file) !== null) return false;
      continue;
    }
    return finishCreate(t, dir, fd, data, hooks);
  }
  throw new UnsafeFileError(`${name} kept changing while it was being created`);
}

const STAGE_PREFIX = '.guardian-stage-';
const REMOVING_PREFIX = '.guardian-rm-';
const STAGED_NAME = 'file';

type StageNames = { dir: string; dirId: FileIdentity | null; file: string; held: fs.BigIntStats | null; unlink?: (file: string) => void; report?: (d: SafeFileDiagnostic) => void; pause?: (ms: number) => void; beforeRemove?: (file: string) => void; beforeMove?: (file: string) => void };
type Stage = StageNames & { dirId: FileIdentity; held: fs.BigIntStats; fd: number };

// Windows strategy, exported so the same code is tested everywhere (createFileExclusive selects it on win32).
// 1. mkdtemp makes a fresh, randomly named directory inside `dir` (so on the same volume); it never reuses an entry.
// 2. The staged file is created with O_EXCL inside that private directory, where nothing can be waiting at the name.
// 3. The directory is verified, then fs.linkSync(staged, destination) publishes it. A link never overwrites: EEXIST
//    for a regular file means "already present" (false), for a symlink, dangling or not, or anything else it means
//    UnsafeFileError, and the existing entry is not touched either way. Any other link failure (no hard links on this
//    volume, say) fails closed with UnsafeFileError; there is no fallback to opening the destination.
// 4. The staged name is removed and finishCreate then verifies and writes through the descriptor exactly as it does
//    for the exclusive open, including discarding the destination if it is still the file this call created.
// Only what this call created is ever removed: the staged file while it is still that inode, the staging directory
// with a non-recursive rmdir while it is still that directory, so anything foreign inside it survives.
export function createFileByHardLink(dir: string, name: string, data: string, mode = 0o644, hooks: CreateHooks = {}): boolean {
  const t = target(dir, name);

  for (let attempt = 0; attempt < 3; attempt++) {
    if (regularFileIdentity(t.file) !== null) return false;
    hooks.beforeOpen?.();

    const stage = openStage(t, dir, mode, hooks);
    let linked = false;
    try {
      hooks.beforePublish?.();
      verifyStage(t, dir, stage);
      try {
        // Before every retry the staged file, the staging directory and the destination directory are verified again: the staged PATH must
        // still be the file this call created, or the retry would link whatever now sits there.
        retryTransient(() => (hooks.link ?? fs.linkSync)(stage.file, t.file), TRANSIENT_LINK, TRANSIENT_ATTEMPTS, () => verifyStage(t, dir, stage), hooks.pause);
        linked = true;
      } catch (err) {
        if (err instanceof UnsafeFileError) throw err; // a failed revalidation says what changed; it is not a hard-link failure
        if (errorCode(err) !== 'EEXIST') throw publishFailure(t.name, err);
      }
    } catch (err) {
      releaseStage(stage);
      throw err;
    }

    if (!linked) {
      // Something already has the name. Accept it only if it is a plain file; if it vanished again, look once more.
      releaseStage(stage);
      if (regularFileIdentity(t.file) !== null) return false;
      continue;
    }

    // link() is exclusive, so the destination name now existing was created by THIS call, but it names whatever the staged path named at that
    // instant. Node cannot link by descriptor, so if the staged path was swapped between the last check and link(), the new name is bound to a
    // foreign file instead of the one this call wrote. Say so, and drop only the NAME this call just created (by identity, as every other
    // removal here: the foreign file itself keeps its own name and is never touched). It is never reported as a success.
    const bound = lstatOrNull(t.file);
    if (bound !== null && !sameFile(bound, stage.held)) {
      const operation = 'remove the destination name linked to a replaced staged file';
      if (bound.isFile()) removeIfIdentity(t.file, bound, { ...(hooks.pause ? { pause: hooks.pause } : {}), ...(hooks.diagnostic ? { report: hooks.diagnostic } : {}), ...(hooks.unlinkCreated ? { unlink: hooks.unlinkCreated } : {}) }, operation);
      else reportSecondary(hooks.diagnostic, `${operation} (not a regular file)`, t.file, Object.assign(new Error('not removable'), { code: 'NOT_REMOVABLE' }));
      releaseStage(stage);
      throw new UnsafeFileError(`${t.name} changed while it was being created`);
    }
    // finishCreate closes the stage descriptor; this second descriptor keeps the staged inode allocated until the last removal pass is done.
    const keep = pin(stage.file, stage.held);
    try {
      removeStageNames(stage, false); // the link count must be back to 1 before the file is verified (reported by the pass below if it fails again)
      return finishCreate(t, dir, stage.fd, data, hooks); // closes the descriptor
    } finally {
      removeStageNames(stage); // again, now that the descriptor is closed and cannot hold the directory
      unpin(keep);
    }
  }
  throw new UnsafeFileError(`${name} kept changing while it was being created`);
}

function openStage(t: Target, dir: string, mode: number, hooks: CreateHooks = {}): Stage {
  const stageDir = fs.mkdtempSync(path.join(dir, STAGE_PREFIX));
  const names: StageNames = { dir: stageDir, dirId: null, file: path.join(stageDir, STAGED_NAME), held: null, ...(hooks.unlink ? { unlink: hooks.unlink } : {}), ...(hooks.diagnostic ? { report: hooks.diagnostic } : {}), ...(hooks.pause ? { pause: hooks.pause } : {}), ...(hooks.beforeRemove ? { beforeRemove: hooks.beforeRemove } : {}), ...(hooks.beforeMove ? { beforeMove: hooks.beforeMove } : {}) };
  let fd: number | null = null;
  try {
    const made = fs.lstatSync(stageDir, { bigint: true });
    if (!made.isDirectory()) throw new UnsafeFileError(`${t.name} changed while it was being created`);
    names.dirId = { dev: made.dev, ino: made.ino };
    verifyDirectory(t, dir, 'created');

    fd = fs.openSync(names.file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    const held = fs.fstatSync(fd, { bigint: true });
    names.held = held;
    const named = fs.lstatSync(names.file, { bigint: true });
    if (!held.isFile() || isHardLinked(held) || !named.isFile() || !sameFile(named, held)) {
      throw new UnsafeFileError(`${t.name} changed while it was being created`);
    }
    return { ...names, dirId: names.dirId, held, fd };
  } catch (err) {
    if (fd !== null) closeQuietly(fd, names.report, names.file);
    removeStageNames(names);
    throw err;
  }
}

// Right before publication: the destination directory is still ours, and the staging directory and staged file are
// still what this call made.
function verifyStage(t: Target, dir: string, stage: Stage): void {
  const changed = () => new UnsafeFileError(`${t.name} changed while it was being created`);
  verifyDirectory(t, dir, 'created');
  try {
    const d = fs.lstatSync(stage.dir, { bigint: true });
    const f = fs.lstatSync(stage.file, { bigint: true });
    if (!d.isDirectory() || d.ino !== stage.dirId.ino || d.dev !== stage.dirId.dev) throw changed();
    if (!f.isFile() || !sameFile(f, stage.held)) throw changed();
  } catch (err) {
    throw err instanceof UnsafeFileError ? err : changed();
  }
}

function publishFailure(name: string, err: unknown): UnsafeFileError {
  const code = errorCode(err);
  if (code === 'ENOENT') return new UnsafeFileError(`${name} changed while it was being created`);
  return new UnsafeFileError(
    `${name} cannot be created safely: publishing it with a hard link failed${code ? ` (${code})` : ''}. ` +
      'This needs a file system that supports hard links (NTFS and ReFS do; FAT, exFAT and some network shares do not). Nothing was created.',
  );
}

function releaseStage(stage: Stage): void {
  closeQuietly(stage.fd, stage.report, stage.file);
  removeStageNames(stage);
}

// ---- Pinning and removal by identity ------------------------------------------------------------------------------------------------------
//
// INODE REUSE. Identity is (dev, ino), and a file created right after another was deleted can be given the same inode number. A descriptor
// that stays open on an inode keeps it allocated, so while we hold one on the file this call created, nothing can be given its number: a
// replacement is always a different (dev, ino) and every identity check below sees it. pin() opens such a descriptor on POSIX. On Windows
// no descriptor is kept (an open handle there also constrains renames of the staged file, which are the point of the retry); NTFS file ids
// carry a sequence number that changes when a record is reused, so a recycled id is not expected, but that has NOT been verified on Windows.
// A file that cannot be pinned (the open fails, or it is not what was expected) is simply not pinned; the checks still run.
const CAN_PIN = process.platform !== 'win32';

function pin(file: string, id: FileIdentity): number | null {
  if (!CAN_PIN) return null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.isFile() && sameFile(st, id)) return fd;
  } catch {
    // not pinned
  }
  if (fd !== null) {
    try {
      fs.closeSync(fd);
    } catch {
      // nothing to do
    }
  }
  return null;
}

function unpin(fd: number | null): void {
  if (fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {
    // a pin carries no data
  }
}

// The pin a REMOVAL needs. pin() above is deliberately lenient (a file that cannot be pinned "is simply not pinned; the checks still run"), which is
// right for a staged file this call has just created itself. A deletion that is decided by content is different: without the descriptor nothing
// stops the inspected inode's number from being given to another file between the identity checks and the unlink, so on POSIX a pin that cannot be
// taken stops the removal (fail closed) instead of letting it continue unprotected:
//   'absent'   the path is gone: the goal of a removal, nothing to do;
//   'foreign'  the path now names something else (another file, a device or FIFO), so nothing is pinned and nothing is deleted;
//   thrown     an UnsafeFileError when a link or a second hard link appeared, or when the descriptor could not be obtained at all (descriptor
//              limit, permission, I/O error): the file is left exactly where it is and the message says it was not removed.
// Windows keeps no descriptor on purpose (an open handle there keeps a deleted name occupied and blocks the rename; see CAN_PIN above): there the
// removal proceeds with the identity checks only, which is the documented limit and has NOT been run on Windows.
type RemovalPin = { kind: 'pinned'; fd: number | null } | { kind: 'absent' } | { kind: 'foreign' };

function pinForRemoval(file: string, ident: FileIdentity, open: (file: string, flags: number) => number = fs.openSync): RemovalPin {
  if (!CAN_PIN) return { kind: 'pinned', fd: null };
  const name = path.basename(file);
  let fd: number;
  try {
    fd = open(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
    if (code === 'ELOOP' || code === 'EMLINK') throw new UnsafeFileError(`${name} is a symbolic link`);
    throw new UnsafeFileError(`${name} could not be pinned for removal (${code ?? 'unknown error'}); it was not removed`);
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || !sameFile(st, ident)) {
      unpin(fd);
      return { kind: 'foreign' };
    }
    if (isHardLinked(st)) throw new UnsafeFileError(hardLinkMessage(name));
    return { kind: 'pinned', fd };
  } catch (err) {
    unpin(fd);
    if (err instanceof UnsafeFileError) throw err;
    throw new UnsafeFileError(`${name} could not be pinned for removal (${errorCode(err) ?? 'unknown error'}); it was not removed`);
  }
}

type RemoveOps = { confirm?: (grave: string) => boolean; afterConfirm?: (grave: string) => void; beforeUnlink?: (grave: string) => void; afterMove?: (grave: string) => void; unlink?: (file: string) => void; rename?: (from: string, to: string) => void; link?: (existing: string, target: string) => void; pause?: (ms: number) => void; report?: (d: SafeFileDiagnostic) => void; beforeRemove?: (file: string) => void; beforeMove?: (file: string) => void };
// Thrown only inside removeIfIdentity, when the content check that precedes an unlink (or a retried unlink) no longer passes.
class ContentChangedBeforeUnlink extends Error {}

type RemoveResult = { status: 'removed' | 'absent' | 'foreign' | 'rejected' } | { status: 'failed'; leftover: string };

// CHECK THEN ACT. Node has no "unlink this path only if it is this inode", so "lstat, then unlink the path" leaves an instant in which the
// path can be swapped and the wrong entry deleted. This does it the other way round: ACT on the path with a single atomic step that cannot
// destroy anything, then VERIFY what was acted on under a name only this call knows.
//   1. rename the path to a unique private name (rename of a file onto a name that does not exist loses nothing);
//   2. lstat the private name: if it is the file this call created, unlink THAT name (retried on a transient error; before every retry the
//      private name is re-verified, and nobody else knows it);
//   3. if it is NOT ours (the path was swapped in the instant before the rename), nothing is deleted: a regular file is put back with link(),
//      which fails rather than replace, and the extra name is dropped; a directory, symlink or anything else cannot be put back without a
//      replacing rename, so it is left under the private name and reported.
// The only exposure left is that a foreign object is, for an instant, under another name, and in the last case stays there. It is never deleted.
// `ops.confirm` adds a fourth step for callers that must also know WHAT they are deleting: after the identity of the moved file is confirmed it is
// called with the private name, and when it answers false the file is put back exactly like a foreign one and the result is 'rejected'. The check
// therefore runs on the moved, identity-matched file and never on whatever the original path names at that moment.
// CONTENT IS CHECKED TWICE, AND THAT IS NOT ATOMIC. `confirm` runs once after the move and again immediately before the unlink (and before every
// retry of a failed unlink), each time on a fresh read of the moved file. A change made in place in between is therefore SEEN and the file is put
// back and kept ('rejected'), never deleted. What no check can close: Node has no "unlink this inode only if it still holds these bytes", so a
// writer that already holds the file open (or can open it by its private name) can still write in the few instructions between the last check
// and the unlink(2) call, and those bytes are then lost with the file. The second check narrows that window; it does not remove it. Nothing here
// should be read as an atomic content-conditional delete.
function removeIfIdentity(file: string, ident: FileIdentity, ops: RemoveOps, operation: string): RemoveResult {
  const look = (p: string): 'ours' | 'foreign' | 'absent' => {
    try {
      const st = fs.lstatSync(p, { bigint: true });
      return st.isFile() && sameFile(st, ident) ? 'ours' : 'foreign';
    } catch (err) {
      const code = errorCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
      throw err;
    }
  };
  const mustBeOurs = (p: string) => (): void => {
    if (look(p) !== 'ours') throw new UnsafeFileError('the path no longer names the file this operation created');
  };
  // Where the object is now, if it is no longer under `file`: a failure after the rename must name the private name, not the original path.
  let leftover = file;
  try {
    const first = look(file);
    if (first !== 'ours') return { status: first };
    ops.beforeRemove?.(file);
    const grave = path.join(path.dirname(file), `${REMOVING_PREFIX}${randomBytes(8).toString('hex')}`);
    try {
      // The path may have been swapped between the look above and this point (beforeRemove is exactly that gap in tests). retryTransient only
      // runs its guard before a RETRY, so the identity is checked here as well, immediately before the first rename: a foreign object is then
      // never moved at all. The same check precedes every retry, and the moved object is verified again below before anything is unlinked.
      mustBeOurs(file)();
      let firstAttempt = true;
      retryTransient(
        () => {
          if (firstAttempt) {
            firstAttempt = false;
            ops.beforeMove?.(file); // test seam: the instant AFTER the last check and BEFORE the rename, the window no check can close
          }
          return (ops.rename ?? fs.renameSync)(file, grave);
        },
        TRANSIENT_SHARING, 10, mustBeOurs(file), ops.pause,
      );
      leftover = grave;
    } catch (err) {
      if (err instanceof UnsafeFileError) return { status: look(file) === 'absent' ? 'absent' : 'foreign' };
      if (errorCode(err) === 'ENOENT') return { status: 'absent' };
      throw err;
    }
    ops.afterMove?.(grave); // test seam: the file has moved, nothing has been verified yet
    // Put the moved object back without replacing anything (link fails rather than replace). A directory, symlink or other non-file cannot be
    // restored without a replacing rename, so it stays under the private name and is reported.
    // Returns true only when the object is back under `file`. When it is not (something new took the name, a non-file, a failing link), it stays
    // under the private name and is reported; callers that must not hide that (the content-checked removal) turn it into 'failed' + leftover.
    const putBack = (): boolean => {
      const st = fs.lstatSync(grave);
      if (st.isFile()) {
        try {
          (ops.link ?? fs.linkSync)(grave, file);
        } catch (err) {
          reportSecondary(ops.report, `put back a foreign file moved aside while trying to ${operation}; it is kept as`, grave, err);
          return false;
        }
        try {
          fs.unlinkSync(grave);
        } catch (err) {
          // restored under its own name; only the extra private name could not be dropped (the file then has two names until it is removed by hand)
          reportSecondary(ops.report, `drop the private name of a file put back after trying to ${operation}; it is also kept as`, grave, err);
        }
        return true;
      }
      reportSecondary(ops.report, `put back a foreign non-file moved aside while trying to ${operation}; it is kept as`, grave, Object.assign(new Error('not restorable'), { code: 'NOT_RESTORABLE' }));
      return false;
    };
    const moved = look(grave);
    if (moved === 'absent') return { status: 'absent' };
    if (moved === 'ours') {
      if (ops.confirm && !ops.confirm(grave)) {
        // Put back untouched. If that was not possible the file is NOT where the user left it: say so (failed + where it is) instead of
        // reporting a plain "changed" that hides the private name.
        return putBack() ? { status: 'rejected' } : { status: 'failed', leftover: grave };
      }
      try {
        if (ops.confirm) {
          ops.afterConfirm?.(grave); // test seam: the file has just been verified, nothing has been unlinked
          // Some time has passed since that verification: judge the content again, on a fresh read, immediately before the unlink. A file that
          // changed in place is put back and kept, exactly like one that failed the first check.
          if (!ops.confirm(grave)) return putBack() ? { status: 'rejected' } : { status: 'failed', leftover: grave };
          // and look at the identity again, for the same reason.
          mustBeOurs(grave)();
        }
        ops.beforeUnlink?.(grave); // test seam: after the LAST check; a change made here cannot be seen (see the limitation above)
        // Before every retry of a failed unlink the identity AND the content are checked again: a retry can come tens of milliseconds later.
        const beforeRetry = (): void => {
          mustBeOurs(grave)();
          if (ops.confirm && !ops.confirm(grave)) throw new ContentChangedBeforeUnlink();
        };
        retryTransient(() => (ops.unlink ?? fs.unlinkSync)(grave), TRANSIENT_SHARING, 10, beforeRetry, ops.pause);
        return { status: 'removed' };
      } catch (err) {
        if (err instanceof ContentChangedBeforeUnlink) return putBack() ? { status: 'rejected' } : { status: 'failed', leftover: grave };
        if (!(err instanceof UnsafeFileError)) reportSecondary(ops.report, operation, file, err);
        return { status: 'failed', leftover: grave };
      }
    }
    // Not ours: put it back without replacing anything.
    putBack();
    return { status: 'foreign' };
  } catch (err) {
    reportSecondary(ops.report, operation, file, err);
    return { status: 'failed', leftover };
  }
}

// Never throws and never recurses. The staged file is removed through removeIfIdentity (rename to a private name, verify, unlink), so a
// swap of the staged path at any instant, including between a failed attempt and its retry, can only ever move a foreign object aside and
// put it back; it is never deleted. The staging DIRECTORY is removed with rmdir, which refuses a directory that holds anything: the only
// thing that instant-swap could cost is an EMPTY foreign directory at that name. A removal that fails is reported (diagnostic), not hidden;
// a path that is already gone is the goal and is not reported.
function removeStageNames(s: StageNames, final = true): void {
  if (!s.dirId) return;
  // `final` is false for the pass made while the descriptor is still open (Windows can refuse then); the pass that follows retries the same
  // removals and is the one that reports whatever still cannot be removed.
  const quiet = !final;
  if (s.held) {
    const r = removeIfIdentity(s.file, s.held, { ...(s.unlink ? { unlink: s.unlink } : {}), ...(s.pause ? { pause: s.pause } : {}), ...(s.report ? { report: s.report } : {}), ...(s.beforeRemove ? { beforeRemove: s.beforeRemove } : {}), ...(s.beforeMove ? { beforeMove: s.beforeMove } : {}), ...(quiet ? { report: () => undefined } : {}) }, 'remove the staged file');
    if (r.status === 'failed') s.file = r.leftover; // the next pass retries the name the file is under now
  }
  try {
    const d = fs.lstatSync(s.dir, { bigint: true });
    if (d.isDirectory() && d.ino === s.dirId.ino && d.dev === s.dirId.dev) fs.rmdirSync(s.dir);
  } catch (err) {
    if (final) reportSecondary(s.report, 'remove the staging directory', s.dir, err);
  }
}

// writeSync may write fewer bytes than asked (a full disk, a quota) and reports that only through its return value. A short write
// is an incomplete file, so it is an error here and never a success.
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new UnsafeFileError('the file could not be written completely');
    offset += written;
  }
}

function closeQuietly(fd: number, report?: (d: SafeFileDiagnostic) => void, file = ''): void {
  try {
    fs.closeSync(fd);
  } catch (err) {
    reportSecondary(report, 'close', file, err);
  }
}

// Closes `fd` and returns the failure instead of throwing, so the caller decides which error is primary. EBADF is not swallowed: it would
// mean the descriptor was already closed, which is a bug here.
function closeDescriptor(fd: number, hooks: { close?: (fd: number) => void }): { err: unknown } | null {
  try {
    (hooks.close ?? fs.closeSync)(fd);
    return null;
  } catch (err) {
    return { err };
  }
}

// ERROR PRIORITY. The primary error is the one raised by the operation itself (verification, write). Closing the descriptor and removing
// what was created are ALWAYS attempted, in that order (the descriptor is closed first so that the unlink does not meet an open handle on
// Windows), whatever happened before; a failure of either is a secondary error and is reported through the diagnostic, never thrown over the
// primary one. If the operation succeeded but close() failed, buffered data may not have reached the file, so that is not a success: the
// created file is removed and the close error is thrown as the primary error.
function finishCreate(t: Target, dir: string, fd: number, data: string, hooks: CreateHooks): true {
  let held: fs.BigIntStats | null = null;
  let primary: { err: unknown } | null = null;
  try {
    held = fs.fstatSync(fd, { bigint: true });
    hooks.created?.(fileIdentityOf(held));
    hooks.afterOpen?.();
    if (!held.isFile()) throw new UnsafeFileError(`${t.name} is not a regular file`);
    verifyHeld(t, dir, fd, held, 'created');
    if (data.length > 0) {
      writeAll(fd, data);
      hooks.afterWrite?.();
      verifyHeld(t, dir, fd, held, 'created');
    }
  } catch (err) {
    primary = { err };
  }
  // POSIX: remove the incomplete file while the descriptor is still open, because an open descriptor keeps the inode allocated, so no
  // replacement can be given the same (dev, ino) while it is judged (see pin). Windows closes first: an open handle would meet the unlink.
  let discarded = false;
  if (primary !== null && held && CAN_PIN) {
    discardCreated(t, held, hooks); // never throws
    discarded = true;
  }
  const closeFailure = closeDescriptor(fd, hooks);
  if (primary === null && closeFailure !== null) primary = closeFailure;
  else if (closeFailure !== null) reportSecondary(hooks.diagnostic, 'close', t.file, closeFailure.err);
  if (primary === null) return true;
  if (held && !discarded) discardCreated(t, held, hooks); // never throws
  throw primary.err;
}

// Removes the file this call created, but only if the path still names it, by identity (removeIfIdentity: rename to a private name, verify,
// unlink). Never throws: the original error is the one worth reporting. A hard-linked name is removed too, which only drops this entry; the
// inode and its other name were created empty by this call, so nothing that existed before is lost. A removal that fails is reported through
// the diagnostic; a path that is no longer ours is left alone and is not a failure.
function discardCreated(t: Target, created: fs.BigIntStats, hooks: CreateHooks = {}): void {
  removeIfIdentity(t.file, created, { ...(hooks.unlinkCreated ? { unlink: hooks.unlinkCreated } : {}), ...(hooks.pause ? { pause: hooks.pause } : {}), ...(hooks.diagnostic ? { report: hooks.diagnostic } : {}), ...(hooks.beforeRemove ? { beforeRemove: hooks.beforeRemove } : {}), ...(hooks.beforeMove ? { beforeMove: hooks.beforeMove } : {}) }, 'remove the incomplete file');
}

// Appends to an existing regular file. `decide` sees the current text and returns what to append, or null for
// nothing. The write goes through the descriptor that was verified, never through a path that could be swapped.
export function appendToRegularFile(dir: string, name: string, maxBytes: number, decide: (current: string) => string | null, hooks: { close?: (fd: number) => void; diagnostic?: (d: SafeFileDiagnostic) => void } = {}): boolean {
  const t = target(dir, name);
  if (regularFileIdentity(t.file) === null) throw new UnsafeFileError(`${name} does not exist`);

  let fd: number;
  try {
    fd = fs.openSync(t.file, fs.constants.O_RDWR | fs.constants.O_APPEND | NOFOLLOW | NONBLOCK);
  } catch (err) {
    if (errorCode(err) === 'ELOOP') throw new UnsafeFileError(`${name} is a symbolic link`);
    throw err;
  }

  // The primary error is the operation's own; a close failure after it is reported, not thrown over it. If the operation succeeded but close
  // failed, the appended bytes may not have reached the file, so the close error is thrown rather than reporting a success.
  let result = false;
  let primary: { err: unknown } | null = null;
  try {
    const held = fs.fstatSync(fd, { bigint: true });
    if (!held.isFile()) throw new UnsafeFileError(`${name} is not a regular file`);
    if (isHardLinked(held)) throw new UnsafeFileError(hardLinkMessage(name));
    if (held.size > BigInt(maxBytes)) throw new UnsafeFileError(`${name} is too large to update safely`);
    verifyHeld(t, dir, fd, held);

    const size = Number(held.size);
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, data, offset, size - offset, offset);
      if (read === 0) break;
      offset += read;
    }

    const addition = decide(data.subarray(0, offset).toString('utf8'));
    if (addition !== null) {
      verifyHeld(t, dir, fd, held);
      writeAll(fd, addition);
      result = true;
    }
  } catch (err) {
    primary = { err };
  }
  const closeFailure = closeDescriptor(fd, hooks);
  if (primary === null && closeFailure !== null) primary = closeFailure;
  else if (closeFailure !== null) reportSecondary(hooks.diagnostic, 'close', t.file, closeFailure.err);
  if (primary !== null) throw primary.err;
  return result;
}


// ---- Reading and deleting a file whose content decides what happens next (client configuration files) ------------------------------------
//
// readRegularFileBounded: "lstat the path, stat the path, read the path" is three separate looks at a name that can be re-pointed between any
// two of them, and the last one reads whatever the name holds at that moment. This reads through ONE descriptor instead:
//   1. lstat the path: a symlink, directory, device, FIFO or hard-linked file is refused (inspectRegular), a missing file is null;
//   2. open it read-only with O_NOFOLLOW (+ O_NONBLOCK, so a FIFO swapped in cannot block the open) and fstat the DESCRIPTOR: it must be a regular
//      file, not hard-linked, within `maxBytes`, and the very file step 1 inspected (dev/ino, plus the creation time where sameFile uses it);
//   3. only then are bytes read, from the descriptor and never from the path, so what is read is what was verified;
//   4. the path is checked again (still that file, not a link, same directory) and the descriptor's size and modification time must be unchanged,
//      and no byte may follow the ones read: a file rewritten or replaced while it was being read is an error, never a mixed result.
// Anything that fails a check is an UnsafeFileError and no content is returned. Where O_NOFOLLOW does not exist (Windows) the open itself can
// follow a link that appeared after step 1; the identity comparison in step 2 is then what refuses it, BEFORE any byte is read (see the limits
// in the header: this has not been run on Windows, and an in-place rewrite by the same inode is only noticed by the size/mtime comparison).

// `open` replaces fs.openSync so that a test can open WITHOUT O_NOFOLLOW, the way Windows does, and show that the identity checks refuse what the open followed.
export type ReadHooks = { open?: (file: string, flags: number) => number; afterInspect?: () => void; afterOpen?: () => void; afterRead?: () => void; close?: (fd: number) => void; diagnostic?: (d: SafeFileDiagnostic) => void };

// Reads exactly `size` bytes from the descriptor, or null when the file turned out shorter or longer than it was when it was inspected.
function readHeld(fd: number, size: number): Buffer | null {
  const data = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const read = fs.readSync(fd, data, offset, size - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  if (offset !== size) return null;
  return fs.readSync(fd, Buffer.alloc(1), 0, 1, size) > 0 ? null : data;
}

// `plainDirectory` (opt-in): the directory that holds the file must itself be a real directory, not a symbolic link (or, on Windows, a junction, which Node
// reports as a link), and must be the very directory the read pinned. It is checked before any byte is read and again after the last one. Only the directory
// that HOLDS the file is judged: the ancestors above it may be links (a workspace reached through a link is normal, and the write side
// prepareOutputDirectory allows the same). Client configuration directories are NOT read with it, because those are legitimately links for people who keep their
// dotfiles elsewhere. A failure is an UnsafeFileError, never retried.
// `requireUtf8` (opt-in): the bytes must be valid UTF-8 or the read fails with an UnsafeFileError and returns no content. Without it invalid bytes decode to
// U+FFFD, which is fine for text that is only looked at and WRONG for text that is written back (the rewrite would silently change every such byte, and a
// "backup" made from the decoded text would not be a copy of the file). A byte-order mark is kept as U+FEFF, as Buffer#toString does, so valid UTF-8
// round-trips byte for byte.
export type ReadOptions = { plainDirectory?: boolean; requireUtf8?: boolean };

function decodeUtf8Strict(data: Buffer, name: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new UnsafeFileError(`${name} is not valid UTF-8, so it was not read and not changed (rewriting it would alter its bytes)`);
  }
}

function requirePlainDirectory(dir: string, t: Target): void {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(dir, { bigint: true });
  } catch {
    throw new FileChangedWhileReadingError(t.name);
  }
  if (st.isSymbolicLink()) throw new UnsafeFileError(`the directory that holds ${t.name} is a symbolic link; it was not read`);
  if (!st.isDirectory() || st.ino !== t.dirId.ino || st.dev !== t.dirId.dev) throw new UnsafeFileError(`the directory that holds ${t.name} was replaced; it was not read`);
}

export function readRegularFileBounded(file: string, maxBytes: number, hooks: ReadHooks = {}, options: ReadOptions = {}): string | null {
  const dir = path.dirname(file);
  const name = path.basename(file);
  const inspected = inspectRegular(file);
  if (inspected === null) return null;
  const t = target(dir, name); // the directory is pinned (realpath, dev/ino) before the file is opened
  if (options.plainDirectory) requirePlainDirectory(dir, t);
  hooks.afterInspect?.();

  const changed = (): UnsafeFileError => new FileChangedWhileReadingError(name);
  let fd: number;
  try {
    fd = (hooks.open ?? fs.openSync)(t.file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ELOOP' || code === 'EMLINK') throw new UnsafeFileError(`${name} is a symbolic link`);
    if (code === 'ENOENT' || code === 'ENOTDIR') throw changed();
    throw err;
  }

  let text = '';
  let primary: { err: unknown } | null = null;
  try {
    const held = fs.fstatSync(fd, { bigint: true });
    if (!held.isFile()) throw new UnsafeFileError(`${name} is not a regular file`);
    if (isHardLinked(held)) throw new UnsafeFileError(hardLinkMessage(name));
    if (!sameFile(held, fileIdentityOf(inspected))) throw identityChangeError(t.file, name);
    if (held.size > BigInt(maxBytes)) throw new FileTooLargeError(`${name} is larger than ${maxBytes} bytes; it was not read`, held.size);
    hooks.afterOpen?.();
    verifyHeld(t, dir, fd, held, 'read');
    const data = readHeld(fd, Number(held.size));
    if (data === null) throw changed();
    hooks.afterRead?.();
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size !== held.size || after.mtimeNs !== held.mtimeNs) throw changed();
    verifyHeld(t, dir, fd, after, 'read');
    if (options.plainDirectory) requirePlainDirectory(dir, t);
    text = options.requireUtf8 ? decodeUtf8Strict(data, name) : data.toString('utf8');
  } catch (err) {
    primary = { err };
  }
  const closeFailure = closeDescriptor(fd, hooks);
  if (primary !== null) {
    if (closeFailure !== null) reportSecondary(hooks.diagnostic, 'close', t.file, closeFailure.err);
    throw primary.err;
  }
  if (closeFailure !== null) reportSecondary(hooks.diagnostic, 'close', t.file, closeFailure.err); // a read-only descriptor carries no unwritten data
  return text;
}

// removeRegularFileIfContent: deletes `file` only when it is the file that was inspected AND it still holds exactly `expected`, and the content
// is judged on the MOVED file, not on the path. "Read the path, compare, unlink the path" lets a different file take the name between the
// compare and the unlink. Here, through removeIfIdentity: the path is renamed to a private name, the moved file is opened (O_NOFOLLOW) and must
// be the inspected file (dev/ino), a regular file with one link and no more than `maxBytes`, and its bytes must equal `expected`; only then is
// the private name unlinked. A file that fails any of that is linked back (never over anything) and kept, whatever it is. On POSIX the inspected
// inode is also pinned by an open descriptor for the whole operation, so its number cannot be recycled for a different file meanwhile, and that
// pin is REQUIRED: if it cannot be taken (descriptor limit, permission, I/O error, a link or an extra hard link that appeared) the removal fails
// closed with an UnsafeFileError and nothing is moved or deleted (pinForRemoval); a path that now names something else is 'foreign'. The bytes
// are compared as bytes (not as decoded text). Windows keeps no pin (see CAN_PIN) and relies on the identity checks alone (its native tests are in
// test/safe-file-remove-windows-native.test.ts, which the Windows evidence gate requires).
// IDENTITY vs CONTENT. Identity (dev, ino, on Windows also the creation time) says "this is the file that was inspected". It does not say "it still
// holds `expected`": a process that has the file open can change the bytes in place without changing the identity. So the content is verified on the
// moved file, and verified AGAIN on a fresh read immediately before the unlink (and before each retried unlink); a file whose content differs at either
// point is put back and kept ('content-changed'). Never is a file deleted merely because its identity still matches.
// WHAT THIS DOES NOT GUARANTEE. It is not an atomic content-conditional delete and does not claim to be: Node cannot do that. A writer that holds the
// file open can still write between the last check and unlink(2); those bytes are lost with the file. The window is a few instructions long, not zero.
// EACH CONTENT CHECK is itself a read of a file that may be written meanwhile (movedFileHolds): the bytes are read through one descriptor, the descriptor is
// then looked at again (same file, regular, not hard-linked, same link count, size, modification time and change time) and read a second time, and both
// reads must be identical to `expected`. A same-size rewrite during the read is therefore seen unless it leaves no trace in the timestamps (the file
// system's time resolution is limited) AND is undone before the second read; a write after the second read is not seen at all.
// WHAT IT PRESERVES. Whenever a safe removal cannot be established the file is kept: put back under its own name when that is possible without
// replacing anything, otherwise left under its private name, which is reported ('failed' + `leftover`). An unlink that fails (not for a transient
// reason) leaves the verified file under its private name and says where; it is not moved again.
// 'foreign': the path named something other than the inspected file (a replacement, a link): nothing was deleted. 'content-changed': it is the
// inspected file but no longer holds `expected` (or gained a hard link): nothing was deleted. 'failed': the file could not be unlinked; it is
// left under `leftover` and reported through the diagnostic seam.
export type VerifiedRemoveHooks = { identity?: (identity: FileIdentity) => void; open?: (file: string, flags: number) => number; afterInspect?: () => void; beforeRemove?: (file: string) => void; beforeMove?: (file: string) => void; afterMove?: (grave: string) => void; afterConfirm?: (grave: string) => void; afterContentRead?: (grave: string) => void; beforeUnlink?: (grave: string) => void; unlink?: (file: string) => void; rename?: (from: string, to: string) => void; link?: (existing: string, target: string) => void; pause?: (ms: number) => void; diagnostic?: (d: SafeFileDiagnostic) => void };
export type VerifiedRemoveResult = { status: 'removed' | 'absent' | 'foreign' | 'content-changed' } | { status: 'failed'; leftover: string };

// The descriptor, looked at again after the content was read, must still describe the SAME file in the SAME state: a regular file, the inspected one
// (dev/ino, plus the creation time where sameFile compares it), not hard-linked, and with the link count, size, modification time and change time it had
// before the read. A write made through any other descriptor while the bytes were being read changes the modification and change time (the change time
// cannot be set back from user space on POSIX), so a same-size in-place rewrite is no longer indistinguishable from "unchanged".
// WHAT THIS DOES NOT CLOSE: a file system records times with a limited resolution (a coarse kernel tick on some Linux file systems, 100 ns on NTFS), so a
// write that lands inside the same tick as the previous change can leave both times as they were. That is why movedFileHolds also reads the bytes a second
// time and requires both reads to be identical. Neither check, nor both, makes the verification atomic: a write after the last read is not seen.
function unchangedDuringRead(before: fs.BigIntStats, after: fs.BigIntStats, ident: FileIdentity): boolean {
  return (
    after.isFile() &&
    sameFile(after, ident) &&
    !isHardLinked(after) &&
    after.dev === before.dev &&
    after.ino === before.ino &&
    after.birthtimeNs === before.birthtimeNs &&
    after.nlink === before.nlink &&
    after.size === before.size &&
    after.mtimeNs === before.mtimeNs &&
    after.ctimeNs === before.ctimeNs
  );
}

// `afterRead` is a test seam: it runs right after the bytes were read and before the descriptor is looked at again, the instant in which a concurrent
// in-place write must be noticed.
function movedFileHolds(grave: string, ident: FileIdentity, expected: string, maxBytes: number, afterRead?: (grave: string) => void): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(grave, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || !sameFile(st, ident) || isHardLinked(st) || st.size > BigInt(maxBytes)) return false;
    const wanted = Buffer.from(expected, 'utf8'); // BYTES, not decoded text: invalid UTF-8 can decode to the same string as valid text
    if (st.size !== BigInt(wanted.length)) return false; // a different length cannot hold the expected bytes: no read needed
    const data = readHeld(fd, Number(st.size));
    afterRead?.(grave);
    if (data === null || !data.equals(wanted)) return false;
    // The descriptor again: still that file, in the state it was in before the read (see unchangedDuringRead).
    const afterFirst = fs.fstatSync(fd, { bigint: true });
    if (!unchangedDuringRead(st, afterFirst, ident)) return false;
    // A second read of the same descriptor must give the same bytes, and the descriptor must still be unchanged after it. This catches a same-size
    // rewrite whose timestamps did not move (see above); it is not an atomic guarantee either.
    const again = readHeld(fd, Number(afterFirst.size));
    if (again === null || !again.equals(data)) return false;
    return unchangedDuringRead(st, fs.fstatSync(fd, { bigint: true }), ident);
  } catch {
    return false; // anything that cannot be verified is "not what was expected": the file is put back
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd); // closed before any unlink: Windows refuses to delete a file that is open
      } catch {
        // a read-only descriptor carries no data
      }
    }
  }
}

export function removeRegularFileIfContent(file: string, expected: string, maxBytes: number, hooks: VerifiedRemoveHooks = {}): VerifiedRemoveResult {
  const name = path.basename(file);
  const inspected = inspectRegular(file);
  if (inspected === null) return { status: 'absent' };
  if (inspected.size > BigInt(maxBytes)) throw new UnsafeFileError(`${name} is larger than ${maxBytes} bytes; it was not read`);
  // birth is carried so that on Windows (strict creation-time comparison in sameFile) every identity check below - the pin, the look before and
  // after the move and the check on the moved file - also compares the creation time. Without it the comparison silently degraded to (dev, ino).
  // POSIX ignores it (sameFile is not strict there).
  const ident: FileIdentity = fileIdentityOf(inspected);
  // Test seam: the identity every later check compares against. It receives a FROZEN COPY, never `ident` itself, so a callback (a test) that
  // assigns to or deletes a field cannot change what the pin, the move and the check on the moved file compare against.
  hooks.identity?.(Object.freeze({ ...ident }));
  hooks.afterInspect?.(); // test seam: the instant between the inspection and the pin
  const held = pinForRemoval(file, ident, hooks.open);
  if (held.kind === 'absent') return { status: 'absent' };
  if (held.kind === 'foreign') return { status: 'foreign' };
  const pinned = held.fd;
  try {
    const result = removeIfIdentity(
      file,
      ident,
      {
        confirm: (grave) => movedFileHolds(grave, ident, expected, maxBytes, hooks.afterContentRead),
        ...(hooks.beforeRemove ? { beforeRemove: hooks.beforeRemove } : {}),
        ...(hooks.beforeMove ? { beforeMove: hooks.beforeMove } : {}),
        ...(hooks.afterMove ? { afterMove: hooks.afterMove } : {}),
        ...(hooks.afterConfirm ? { afterConfirm: hooks.afterConfirm } : {}),
        ...(hooks.beforeUnlink ? { beforeUnlink: hooks.beforeUnlink } : {}),
        ...(hooks.unlink ? { unlink: hooks.unlink } : {}),
        ...(hooks.rename ? { rename: hooks.rename } : {}),
        ...(hooks.link ? { link: hooks.link } : {}),
        ...(hooks.pause ? { pause: hooks.pause } : {}),
        ...(hooks.diagnostic ? { report: hooks.diagnostic } : {}),
      },
      'remove the configuration file',
    );
    if (result.status === 'failed') return result;
    return { status: result.status === 'rejected' ? 'content-changed' : result.status };
  } finally {
    unpin(pinned);
  }
}

// ---- Writing a user-chosen output file (guardian graph export/report) -------------------------------------------------------------
//
// An output file is written where the user asked, which may be inside the workspace (the default is .guardian/architecture.html) and
// so inside a tree a hostile repository controls. Two things are guaranteed, using the same primitives as the functions above:
//
//   prepareOutputDirectory  walks the directory chain below `anchor` one component at a time. A component that is a symbolic link
//                           (or, on Windows, a junction, which Node reports as a symbolic link) is refused; a missing one is created
//                           with a plain non-recursive mkdir, so no step can follow a link. Outside the anchor the directory the user
//                           typed is resolved once and then pinned: the user chose that path, not the repository.
//   replaceRegularFile      never opens the destination. The data goes into a new file created with createFileExclusive next to it
//                           (so the exclusive-create and Windows hard-link publication rules above apply unchanged), and that file
//                           is renamed over the destination. rename replaces a directory entry and never writes through one, so a
//                           link planted at the destination is never followed. A destination that is a symbolic link, a directory,
//                           a device or a hard-linked file is refused before the rename and again immediately before it.
//
// What this cannot guarantee (Node has no openat/renameat, so every call resolves its path again). The checks are before-and-after
// comparisons, and the exact windows are these:
//   - During the walk, an ancestor already examined can be swapped for a link while a deeper component is examined or created. The
//     chain is re-read from the top (lstat, identity of every component) when the walk ends, again after the staged file exists, just
//     before the rename and after it. A swap still in place at one of those points is refused; mkdir may already have created one
//     directory through the link (it is removed again, because its identity matches the one made). A swap undone before the next read
//     cannot be seen.
//   - After the last check and before rename() runs there is no further hook. A link planted at the destination in that instant is
//     replaced by our file, not followed. A directory or ancestor swapped for a link in that instant makes the rename look for the
//     staged file (a 96-bit random name, not guessable but visible to anyone who can list the directory) in the new location, so it fails
//     rather than writes; only an attacker who has already planted a file of exactly that name could make it land there.
//   - After the rename, a swap is reported, but the file has already been written inside the directory that was verified a moment before.
// The staged file is only ever removed while it is still the file this call created. On Windows rename replaces an existing file only if
// no program has it open; the call then fails and removes its staged file, leaving the destination as it was.

export type ChainEntry = { path: string; shown: string; identity: FileIdentity };
export type OutputDirectory = { dir: string; dirId: FileIdentity; created: { path: string; identity: FileIdentity }[]; chain: ChainEntry[] };
export type PrepareHooks = { afterComponent?: (componentPath: string, index: number) => void };

export type ReplaceHooks = CreateHooks & {
  // After the staged file is complete and verified, before the destination is checked and the rename runs.
  beforeRename?: () => void;
  // After the rename, before the result is verified.
  afterRename?: () => void;
  // The last point Node lets us act: after every check has passed, immediately before the rename call. Tests use it to simulate a
  // concurrent change; the integration layer uses it to re-read a client file and refuse the write if it changed since the preview.
  beforeRenameCall?: () => void;
  // Test seam: replaces fs.renameSync for the final rename (to simulate the transient sharing errors Windows reports).
  rename?: (from: string, to: string) => void;
};

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function unsafeComponent(shown: string, why: string): UnsafeFileError {
  return new UnsafeFileError(`${shown} ${why}; refusing to write through it`);
}

// Resolves and, where needed, creates the directory that will hold an output file. `anchor` is the workspace root; when the
// directory is below it, every component under the anchor must be a real directory. Throws UnsafeFileError otherwise.
export function prepareOutputDirectory(anchor: string | undefined, dir: string, hooks: PrepareHooks = {}): OutputDirectory {
  const wanted = path.resolve(dir);
  let base: string;
  let parts: string[];
  const anchorReal = anchor === undefined ? undefined : safeRealpath(anchor);
  const lexicalInside = anchor !== undefined && isInside(path.resolve(anchor), wanted) ? path.relative(path.resolve(anchor), wanted) : undefined;
  const realInside = anchorReal !== undefined && isInside(anchorReal, wanted) ? path.relative(anchorReal, wanted) : undefined;
  const below = lexicalInside ?? realInside;
  if (anchorReal !== undefined && below !== undefined) {
    base = anchorReal;
    parts = below.split(path.sep).filter((p) => p !== '' && p !== '.');
  } else {
    // Outside the workspace: the nearest directory that exists is what the user named; it is resolved once and pinned.
    let existing = wanted;
    const missing: string[] = [];
    for (;;) {
      try {
        if (fs.statSync(existing).isDirectory()) break;
        throw new UnsafeFileError(`${existing} is not a directory`);
      } catch (err) {
        if (err instanceof UnsafeFileError) throw err;
        const code = errorCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new UnsafeFileError(`Cannot inspect ${existing} (${code ?? 'unknown error'})`);
        const parent = path.dirname(existing);
        if (parent === existing) throw new UnsafeFileError(`Cannot resolve the directory ${wanted}`);
        missing.unshift(path.basename(existing));
        existing = parent;
      }
    }
    base = safeRealpath(existing);
    parts = missing;
  }
  if (parts.some((p) => p === '..')) throw new UnsafeFileError(`${dir} contains a parent-directory reference after resolution`);

  const created: OutputDirectory['created'] = [];
  const chain: ChainEntry[] = [];
  let current = base;
  let shown = '';
  try {
    const baseStat = lstatOrNull(base);
    if (baseStat === null || !baseStat.isDirectory()) throw new UnsafeFileError(`${path.basename(base)} is not a directory`);
    chain.push({ path: base, shown: '(base)', identity: { dev: baseStat.dev, ino: baseStat.ino } });
    for (const part of parts) {
      current = path.join(current, part);
      shown = shown === '' ? part : `${shown}/${part}`;
      let stat = lstatOrNull(current);
      if (stat === null) {
        try {
          fs.mkdirSync(current, { mode: 0o755 });
          const made = fs.lstatSync(current, { bigint: true });
          if (made.isDirectory()) created.push({ path: current, identity: { dev: made.dev, ino: made.ino } });
        } catch (err) {
          if (errorCode(err) !== 'EEXIST') throw err; // someone else made it first: judge what is there
        }
        stat = lstatOrNull(current);
      }
      if (stat === null) throw new UnsafeFileError(`${shown} changed while it was being prepared`);
      if (stat.isSymbolicLink()) throw unsafeComponent(shown, 'is a symbolic link or junction');
      if (!stat.isDirectory()) throw unsafeComponent(shown, 'is not a directory');
      chain.push({ path: current, shown, identity: { dev: stat.dev, ino: stat.ino } });
      hooks.afterComponent?.(current, chain.length - 1);
    }
    // Each component was a real directory when it was looked at, but an ancestor looked at earlier could have been swapped for a link
    // while a later one was examined or created. So the whole chain is looked at again, from the top, and must be exactly what the
    // walk saw. A swap that is undone before this point cannot be seen; one that is still in place is refused. The canonical path is
    // not compared with the typed one: on Windows and macOS the same directory can be spelled with different letter case.
    revalidateChain(chain);
    const real = safeRealpath(current);
    const final = fs.statSync(real, { bigint: true });
    if (!final.isDirectory()) throw new UnsafeFileError(`${shown || real} is not a directory`);
    const last = chain[chain.length - 1] as ChainEntry;
    if (final.ino !== last.identity.ino || final.dev !== last.identity.dev) throw new UnsafeFileError(`${shown || real} resolves to a different directory than the one examined; refusing to write through it`);
    return { dir: real, dirId: { dev: final.dev, ino: final.ino }, created, chain };
  } catch (err) {
    removeCreatedDirectories(created);
    throw err;
  }
}

// Looks at every directory of the chain again with lstat (so a link is seen, not followed) and requires the identity recorded earlier.
export function revalidateChain(chain: readonly ChainEntry[]): void {
  for (const entry of chain) {
    const stat = lstatOrNull(entry.path);
    if (stat === null) throw new UnsafeFileError(`${entry.shown} changed while it was being prepared`);
    if (stat.isSymbolicLink()) throw unsafeComponent(entry.shown, 'was replaced by a symbolic link or junction');
    if (!stat.isDirectory() || stat.ino !== entry.identity.ino || stat.dev !== entry.identity.dev) throw new UnsafeFileError(`${entry.shown} was replaced by a different directory while it was being prepared`);
  }
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    throw new UnsafeFileError(`Cannot resolve ${p}`);
  }
}

function lstatOrNull(p: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(p, { bigint: true });
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT') return null;
    throw new UnsafeFileError(`Cannot inspect ${path.basename(p)} (${code ?? 'unknown error'})`);
  }
}

// Removes directories this call created, deepest first, only while each is still the directory that was made and still empty
// (rmdir never removes a directory that holds anything). Never throws.
export function removeCreatedDirectories(created: OutputDirectory['created']): void {
  for (const entry of [...created].reverse()) {
    try {
      const stat = fs.lstatSync(entry.path, { bigint: true });
      if (stat.isDirectory() && stat.ino === entry.identity.ino && stat.dev === entry.identity.dev) fs.rmdirSync(entry.path);
    } catch {
      // Gone already, or not removable: it stays.
    }
  }
}

const TEMP_TAG = '.guardian-out-';

// Creates or replaces the plain file `dir/name` with `data`. The destination is never opened: see the block comment above.
// `expect` pins the directory prepareOutputDirectory resolved, so a swap between that call and this one is caught.
// Returns whether an existing regular file was replaced. Throws UnsafeFileError (or an Error from the file system) and, on
// failure, removes only the staged file this call created; the destination is left exactly as it was.
export function replaceRegularFile(dir: string, name: string, data: string, mode = 0o644, expect?: { dir: string; dirId: FileIdentity; chain?: readonly ChainEntry[] }, hooks: ReplaceHooks = {}): boolean {
  const t = target(dir, name);
  if (expect && (t.realDir !== expect.dir || t.dirId.ino !== expect.dirId.ino || t.dirId.dev !== expect.dirId.dev)) {
    throw new UnsafeFileError(`${name} changed while it was being prepared`);
  }
  if (expect?.chain) revalidateChain(expect.chain);
  const existed = regularFileIdentity(t.file) !== null;

  let staged: FileIdentity | null = null;
  let stagedName = '';
  // The staged inode is pinned by an open descriptor (see pin) for as long as this call judges it, so a replacement made after the staged
  // file was removed can never be given the same (dev, ino). The pin is taken INSIDE the `created` hook, while the creating descriptor is
  // still open: if the path no longer names the inode that descriptor holds, the pin is refused, so there is no window between the close
  // of the creating descriptor and the pin.
  let pinned: number | null = null;
  try {
    for (let attempt = 0; attempt < 3 && staged === null; attempt++) {
      stagedName = `${TEMP_TAG}${process.pid}-${randomBytes(12).toString('hex')}.tmp`;
      const record: CreateHooks = {
        ...hooks,
        created: (identity) => {
          staged = identity;
          unpin(pinned);
          pinned = pin(path.join(dir, stagedName), identity);
        },
      };
      if (!createFileExclusive(dir, stagedName, data, mode, record)) {
        staged = null;
        unpin(pinned);
        pinned = null;
      }
    }
  } catch (err) {
    unpin(pinned);
    throw err;
  }
  const stagedPath = path.join(dir, stagedName);
  if (staged === null) throw new UnsafeFileError(`${name} could not be staged safely`);
  const mine: FileIdentity = staged;

  // Removes the staged file by identity (removeIfIdentity: rename to a private name, verify, unlink): a path swapped at any instant is moved
  // aside and put back, never deleted. A failure is reported (diagnostic), not hidden; a staged file already gone is the goal.
  const removeStaged = (): void => {
    removeIfIdentity(stagedPath, mine, { ...(hooks.pause ? { pause: hooks.pause } : {}), ...(hooks.diagnostic ? { report: hooks.diagnostic } : {}), ...(hooks.beforeRemove ? { beforeRemove: hooks.beforeRemove } : {}), ...(hooks.beforeMove ? { beforeMove: hooks.beforeMove } : {}) }, 'remove the staged output file');
  };

  // Everything that must still hold for the rename to act on what this call made: the directory is the one we started in, the chain is
  // unchanged, the staged PATH still names the staged file, and the destination is still something we may replace. It runs before the first
  // attempt and again before EVERY retry of a transient error, so a retry never renames a replacement object and never runs after the
  // directory was swapped.
  const checkBeforeRename = (): void => {
    verifyDirectory(t, dir, 'written');
    if (expect?.chain) revalidateChain(expect.chain);
    const nowStaged = lstatOrNull(stagedPath);
    if (nowStaged === null || nowStaged.isSymbolicLink() || !nowStaged.isFile() || !sameFile(nowStaged, mine) || isHardLinked(nowStaged)) {
      throw new UnsafeFileError(`${name} changed while it was being written`);
    }
    regularFileIdentity(t.file); // a link, directory, device or hard-linked file may have appeared since the first look
  };

  // When the staged path was replaced by something that is not ours, removeStaged finds a different inode and leaves it alone.
  try {
    hooks.beforeRename?.();
    checkBeforeRename();
    try {
      hooks.beforeRenameCall?.();
      retryTransient(() => (hooks.rename ?? fs.renameSync)(stagedPath, t.file), TRANSIENT_SHARING, TRANSIENT_ATTEMPTS, checkBeforeRename, hooks.pause);
    } catch (err) {
      if (err instanceof UnsafeFileError) throw err; // a failed revalidation: say what changed
      const code = errorCode(err);
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        throw new UnsafeFileError(`${name} could not be replaced (${code}); close any program that has it open and try again. The existing file was not changed.`);
      }
      throw err;
    }
    hooks.afterRename?.();
    const placed = lstatOrNull(t.file);
    if (placed === null || placed.isSymbolicLink() || !placed.isFile() || !sameFile(placed, mine)) throw new UnsafeFileError(`${name} changed while it was being written`);
    verifyDirectory(t, dir, 'written');
    if (expect?.chain) revalidateChain(expect.chain);
    return existed;
  } catch (err) {
    removeStaged();
    throw err;
  } finally {
    unpin(pinned);
  }
}
