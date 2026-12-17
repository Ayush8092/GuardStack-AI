import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRegularFileBounded, sameFile } from '../core/security/safe-file.js';
import { cleanupWarning } from '../utils/cleanup-warnings.js';
import { InputError } from '../utils/errors.js';
import { probeHandles, trace } from '../utils/lock-trace.js';

// Cross-process lock for the integrations state file.
//
// The version check in state.ts detects that another command saved in between, but between its last check and the rename there is still
// an instant in which two processes can both pass the check. This lock closes it: a writer holds it from before its final check until
// after its rename, so the check and the rename are one step as far as any other GuardStack process is concerned.
//
// WHY THE LOCK IS A FILE (Windows). Earlier versions made the lock a DIRECTORY `integrations.lock` holding `owner.json`, and released or
// reclaimed it by renaming that directory. On Windows a directory cannot be renamed or deleted while ANY handle is open on something
// inside it, and every waiting process opens `owner.json` on each retry to judge the owner. With three or more waiters there is always a
// reader, so the rename failed with EPERM for as long as the contention lasted (125 consecutive failures in about two seconds were
// measured); a longer retry interval only moves the problem. The rule that removes the hazard instead of retrying around it: THE
// ONLY THING EVER OPENED BY A READER IS A FILE, AND THE ONLY THING EVER RENAMED OR DELETED IS A FILE. Node opens files with
// FILE_SHARE_DELETE, so renaming or unlinking a regular file that other processes are reading is allowed on Windows; no directory that
// holds files other processes read is ever renamed.
//
// Mechanism: the lock is the regular file `integrations.lock` holding the owner record ({ pid, host, token, createdAt, startKey?, pidNs? }).
// It is PUBLISHED, not built in place: the record is written completely to a private temporary file, which is then hard-linked to the lock
// path. link() fails with EEXIST when the lock exists (on every platform) and the lock never exists without a complete record.
//
// HARD-LINK FALLBACK: THE WINDOWS FIX DOES NOT APPLY THERE. If the file system is known not to support hard links (ENOSYS, ENOTSUP, EOPNOTSUPP, EXDEV, Windows EISDIR, or POSIX EPERM when a probe shows no link can be made in the directory; a Windows EPERM is a permission or sharing error and never selects the fallback, see classifyLinkFailure), publication
// falls back to the older form (a private temporary directory renamed to the lock path). That lock is a DIRECTORY holding owner.json, so it keeps the Windows
// directory-rename limitation described above: while any process has owner.json open, renaming it can fail with EPERM. The fallback
// retains every other guarantee (atomic publication, token-checked removal, proof-only recovery, fail-closed), and removal of such a
// directory is retried a bounded number of times (about two seconds), after which release reports 'failed' and recovery gives up for that
// attempt. The same is true of a lock directory left by an older GuardStack, which is still recognised and judged by the same rules; to
// remove one, the reclaimer publishes its claim first and other waiters do not open that directory while a claim exists (processes that
// ignore the claim, such as an older GuardStack, are not gated). The regular-file property is therefore guaranteed only where hard links work.
//   - Waiting is bounded (timeoutMs, default 5 s); a writer that cannot get the lock throws LockTimeoutError and writes NOTHING.
//   - A lock is reclaimed ONLY when its owner is PROVABLY gone: the lock names this host, and either the owner pid no longer exists, or
//     the pid exists but its process start key differs from the one recorded in the lock (the pid was reused). AGE IS NEVER EVIDENCE: a
//     lock that is old but whose owner is alive, unknown, on another host, or recorded incompletely is left alone, because a stalled
//     process (suspended laptop, paused VM, debugger) is still a live writer. Such a lock ends in LockTimeoutError, which says exactly
//     what to check and delete by hand. An owner record that cannot be read right now (sharing violation, antivirus) is 'unknown', never 'dead'.
//   - A pid only means something inside its own PID namespace. Containers can share a hostname, a boot id and a mounted state directory
//     while having different PID namespaces, and there a live owner's pid is simply absent from our /proc. The owner record therefore
//     carries the PID namespace identity (Linux: the /proc/<pid>/ns/pid link), and a lock recorded from a DIFFERENT namespace is
//     'unknown', never 'dead'; so is a lock that recorded a namespace when THIS process cannot read its own (nothing shows that the two
//     share a pid table). A record without the field (older writer, platform without it) is judged as before.
//   - On platforms where a process start key cannot be read (everything except Linux today) a live pid is assumed to be the owner, so a
//     lock whose pid was reused there is NOT reclaimed automatically. That fails closed.
//   - Recovery is serialised through a claim (`integrations.lock.reclaim`), itself a published owner record with the same proof-only
//     rule: a claim whose owner is provably dead is taken over, a live or unknown one is waited for, so a reclaimer that crashes cannot
//     strand the lock. The decision is re-checked while holding the claim. Only one process breaks a given stale lock. If the holder's own
//     removal of its claim fails, the claim is reported (warning or options.onClaimCleanupFailure), remembered, and retried with its token
//     before that process's next lock request; nobody else takes a live process's claim, whatever its age.
//   - Removal is one atomic step on the lock path: verify the token, rename the file to a unique name, verify the token of what was moved,
//     delete the unique name. If what was moved turns out not to be ours (it was replaced between the check and the move) it is put
//     back with an EXCLUSIVE link, never over something newer, and the removal reports that nothing of ours was removed. Rename and
//     delete are retried a bounded number of times for the transient errors Windows reports (EPERM, EACCES, EBUSY).
//   - Release returns an explicit outcome (Lock.outcome()). release() itself still returns void and never throws, but a removal that
//     failed is NOT reported as a release: the outcome is 'failed', a process warning is emitted (or options.onReleaseFailure is called),
//     and the next acquisition in this process retries the removal of exactly the lock it still owns. A stranded lock of a live process
//     blocks other writers until that process exits (then it is provably stale and recovered); it is never removed on a guess.
//   - Acquiring again for the same path in the same process is re-entrant (the code is synchronous; the only way to re-enter is a
//     callback), counted, and released when the outermost holder releases.
//   - Leftover names beside the lock are of two kinds and are judged differently (sweepLeftovers). `.new-*` is a private temporary that was never
//     the lock: it is removed when its owner is provably dead, or when its record is unreadable and it is old. `.gone-*` is the graveyard: a lock
//     (ours or somebody else's) that removeOwned() moved aside and could not verify or restore. It may be the only copy of a live process's lock, so
//     a `.gone-*` entry is removed ONLY when its readable owner record is provably dead. An unreadable, unknown, foreign-host, other-namespace or
//     live graveyard entry is preserved whatever its age.
//   - `.pending-*` (directory fallback only) is a publisher's declaration of intent: a regular file holding that publisher's complete owner record,
//     written BEFORE it makes the lock directory and removed once the lock is published. It is the evidence that makes an orphaned empty lock
//     directory recoverable (see reclaimOrphanDirectory). It is removed only when its owner is provably dead, and never while it is still
//     needed as that evidence.
//   - The directory fallback publishes EXCLUSIVELY: the lock directory is created with mkdir (EEXIST for anything already there, an empty directory
//     included, which rename() would silently replace on POSIX) and the complete owner record is then moved into it in one rename. The record is
//     therefore never partial, but the empty directory exists for an instant before it appears; a reader sees an unreadable record (owner
//     unknown, left alone). A process that dies in that instant leaves an empty lock directory. It IS recovered, but only on proof: the empty
//     directory, plus at least one `.pending-*` declaration beside it, every one of which is readable and provably dead, and no declaration that
//     is alive or unknown (reclaimOrphanDirectory). Without that proof an empty lock directory is left alone like any record-less lock.
// The lock is advisory: it protects against other GuardStack processes, not against an editor or a process that ignores it. Residual
// risks are listed in docs/QUALITY-AND-VERIFICATION.md.

export const LOCK_DIR = 'integrations.lock';
export const DEFAULT_LOCK_TIMEOUT_MS = 5000;
// The timeout used when a caller passes none. Mutable only so tests can shorten the wait; nothing in the product changes it.
export const lockDefaults = { timeoutMs: DEFAULT_LOCK_TIMEOUT_MS };
const OWNER_FILE = 'owner.json';
const RECLAIM_SUFFIX = '.reclaim';
const RETRY_MIN_MS = 5;
const RETRY_MAX_MS = 50;
// How often a rename, a delete or an owner read is attempted when Windows reports a transient sharing error (EPERM, EACCES, EBUSY). The
// delay doubles from RETRY_MIN_MS up to RETRY_MAX_MS, so the worst case is about two seconds; it is a bound, not the mechanism.
const REMOVE_ATTEMPTS = 40;
const READ_ATTEMPTS = 8;
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY', 'EAGAIN']);
// How a failed link() of the lock is told apart (see classifyLinkFailure). With the lock path free:
//   - ENOSYS, ENOTSUP, EOPNOTSUPP, EXDEV, and on Windows EISDIR (libuv's name for ERROR_INVALID_FUNCTION, what FAT/exFAT answer) mean the
//     file system cannot make hard links: the only errors that select the directory fallback by themselves.
//   - EBUSY, EAGAIN, EACCES are sharing or permission problems: retried a bounded number of times, then surfaced.
//   - EPERM is ambiguous. On Windows it is ERROR_ACCESS_DENIED (libuv: ACCESS_DENIED -> EPERM, INVALID_FUNCTION -> EISDIR), a permission or
//     sharing error and never "unsupported": retried briefly, then surfaced, never a fallback. On POSIX it is what FAT and some FUSE or network
//     mounts answer, but also what a permission problem answers: the fallback is chosen only if a probe shows that NO hard link can be made in
//     this directory; if other links work, the error is specific to this file and is surfaced.
const UNSUPPORTED_LINK = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV']);
const SHARING_LINK = new Set(['EBUSY', 'EACCES', 'EAGAIN']);
// Windows EPERM with the lock path free: a shorter budget than REMOVE_ATTEMPTS, because a permission denial does not go away by waiting.
const PERMISSION_ATTEMPTS = 8;
// A leftover temporary directory (not a lock) with an unreadable owner is removed after this long. It is not a lock: a live writer keeps
// one for a few milliseconds before renaming it.
const TEMP_LEFTOVER_MS = 10 * 60_000;

export class LockTimeoutError extends InputError {
  constructor(public readonly lockPath: string, waitedMs: number, owner: LockOwner | null, why = '', subject = '.guardian/integrations.json') {
    super(
      `Another GuardStack command is updating ${subject}${owner ? ` (process ${owner.pid} on ${owner.host})` : ''}; waited ${waitedMs} ms for it to finish, so nothing was written. Run the command again.` +
        (why ? ` ${why}` : ''),
      'state_locked',
    );
    this.name = 'LockTimeoutError';
  }
}

export type LockOwner = { pid: number; host: string; token: string; createdAt: number; startKey?: string; pidNs?: string };

// What release() achieved. release() returns void; this says what happened.
//   released  our lock was removed
//   nested    an inner re-entrant holder released; the outermost holder still holds the lock
//   lost      there was nothing of ours to remove: the lock was already gone, or belongs to somebody else now (and was left alone)
//   failed    the lock may STILL BE IN PLACE: it could not be removed (or could not be verified). It is retried by this process's next
//             acquisition and is recoverable by other processes once this process exits.
export type ReleaseOutcome =
  | { status: 'released' }
  | { status: 'nested' }
  | { status: 'lost'; detail: string }
  | { status: 'failed'; detail: string; lockPath: string };

// Test seams for the failure cases that cannot be produced reliably on a real file system. Nothing in the product sets them.
export type LockHooks = {
  // Called after the owner of `target` was verified and just before it is moved aside (the instant in which it could be replaced).
  beforeRemove?: (target: string, token: string) => void;
  // Called while this process holds the reclaim claim, before it touches the stale lock.
  afterReclaimClaim?: () => void;
  rename?: (from: string, to: string) => void;
  // Directory fallback only. beforePublishDirectory runs after the existence check and before the lock directory is created (the instant in
  // which something else can appear at the target); mkdir replaces the exclusive mkdir itself.
  beforePublishDirectory?: (target: string) => void;
  mkdir?: (target: string) => void;
  // Test seam: runs right after an orphaned empty lock directory was removed, before the declarations that proved it are discarded.
  afterOrphanRemoved?: () => void;
  link?: (existing: string, target: string) => void;
  platform?: NodeJS.Platform;
};
export type LockOptions = {
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => void;
  isAlive?: (pid: number) => boolean;
  // The start key of a process (see processStartKey). Injectable for tests.
  startKeyOf?: (pid: number) => string | null;
  // The PID namespace identity of THIS process (see pidNamespace). Injectable for tests.
  pidNamespaceOf?: () => string | null;
  host?: string;
  // What the lock protects, named in the timeout message (default: the state file). Client-file locks pass the file's path.
  subject?: string;
  // Called when release() could not remove the lock (default: process.emitWarning with code GUARDSTACK_LOCK_RELEASE_FAILED).
  onReleaseFailure?: (outcome: Extract<ReleaseOutcome, { status: 'failed' }>) => void;
  // Called when the reclaim claim this process took could not be removed afterwards (default: process.emitWarning with code
  // GUARDSTACK_LOCK_CLAIM_CLEANUP_FAILED). The claim stays in place and is retried, token-checked, by this process's next lock request.
  onClaimCleanupFailure?: (info: { claimPath: string; detail: string }) => void;
  hooks?: LockHooks;
};
export type Lock = { path: string; token: string; release: () => void; outcome: () => ReleaseOutcome | null };
export type OwnerStatus = 'dead' | 'alive' | 'unknown';

// Synchronous sleep (the state code is synchronous). Atomics.wait blocks the thread without spinning.
export function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait
    }
  }
}

export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// An identifier that differs when a pid is reused: the boot id plus the process start time on Linux (/proc/<pid>/stat field 22).
// null where it cannot be read (other platforms, a hidden /proc, a process that is gone). null means "cannot tell", never "different".
export function processStartKey(pid: number): string | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const afterName = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // field 3 onwards
    const start = afterName[19]; // field 22
    if (!start || !/^\d+$/.test(start)) return null;
    let boot = '';
    try {
      boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      // a missing boot id only weakens the key across reboots
    }
    return `${boot}:${start}`;
  } catch {
    return null;
  }
}

// The identity of this process's PID namespace (Linux: the target of /proc/self/ns/pid, e.g. `pid:[4026531836]`). null where it cannot be
// read. null means "cannot tell", which is treated as the same namespace so that behaviour on other platforms is unchanged.
export function pidNamespace(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const link = fs.readlinkSync('/proc/self/ns/pid');
    return /^pid:\[\d+\]$/.test(link) ? link : null;
  } catch {
    return null;
  }
}


type Kind = 'none' | 'file' | 'dir' | 'other';

// What is at `p`, without following links. Only "not there" is 'none': any other error (Windows reports a file that is being deleted as
// EPERM) means something is there, because the safe answer to "may I take this path?" is no.
function kindOf(p: string): Kind {
  try {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink()) return 'other';
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'none' : 'other';
  }
}

const MAX_RECORD_BYTES = 4096;

// The owner record of the lock (or leftover) at `p`: a regular file is the record, a directory (older GuardStack, or the hard-link
// fallback) holds it as owner.json. Anything else, or anything unreadable, incomplete or oversized, is null: the owner is unknown.
//
// The record is read with readRegularFileBounded (core/security/safe-file.ts), the same primitive every other bounded read uses, so the checks
// do not depend on O_NOFOLLOW (which does not exist on Windows, where the old open-based read FOLLOWED a symlink at owner.json). In order:
//   1. the path is lstat'ed BEFORE it is opened: a symbolic link (on Windows also a junction or other reparse link Node reports as a link),
//      a directory, a FIFO, a device or any other non-regular file is refused without opening it, so a FIFO cannot hold the open;
//   2. a file with more than one hard link is refused (a second name could be used to rewrite the record, and no symlink check sees it);
//   3. the descriptor that was opened must be a regular file, single-link, and the SAME file (dev/ino, plus the creation time on Windows)
//      that step 1 inspected, so a swap between the inspection and the open is refused before a byte is read;
//   4. the size reported by the descriptor must not exceed MAX_RECORD_BYTES (4 KiB), and exactly that many bytes are read; a file that
//      grew or shrank meanwhile, or changed identity or mtime, is refused;
//   5. the bytes must be valid UTF-8 (requireUtf8): invalid bytes are never decoded to U+FFFD and then parsed as a record.
// Where the record is the owner.json of a lock DIRECTORY (`inLockDirectory`), the directory that holds it must itself be a real directory,
// not a link or junction, and must be the one that was pinned before the read (plainDirectory, checked before the first byte and after the
// last). For a lock FILE the directory above it is the state directory, which may legitimately be reached through a link, so it is pinned
// (dev/ino and realpath compared again after the read) but not required to be link-free; the same rule the write side applies.
// Any refusal, however it arises (an UnsafeFileError, a sharing violation, a vanished file), is null: the owner is unknown and the lock is
// left alone. A hard-linked record is therefore also "unknown" for the instant between publish() linking its private temporary to the lock
// path and discarding that temporary (two names); that is fail-closed (nothing is reclaimed on a record that cannot be read) and readers that
// matter retry (readOwnerStable).
// Not guaranteed (Node has no openat or handle-relative open): the checks are before-and-after comparisons on paths, so a swap that is undone
// before the next comparison cannot be seen, and a record rewritten in place by the same inode with the same size and mtime is not noticed.
function readRecordText(file: string, inLockDirectory: boolean): string | null {
  try {
    return readRegularFileBounded(file, MAX_RECORD_BYTES, {}, { requireUtf8: true, ...(inLockDirectory ? { plainDirectory: true } : {}) });
  } catch {
    return null;
  }
}

export function readLockOwner(p: string): LockOwner | null {
  try {
    const kind = kindOf(p);
    if (kind !== 'file' && kind !== 'dir') return null;
    const text = readRecordText(kind === 'dir' ? path.join(p, OWNER_FILE) : p, kind === 'dir');
    if (text === null) return null;
    const raw = JSON.parse(text) as Partial<LockOwner>;
    if (
      Number.isInteger(raw.pid) && (raw.pid as number) > 0 && typeof raw.host === 'string' && raw.host.length > 0 &&
      typeof raw.token === 'string' && raw.token.length > 0 && typeof raw.createdAt === 'number'
    ) {
      return { pid: raw.pid as number, host: raw.host, token: raw.token, createdAt: raw.createdAt, ...(typeof raw.startKey === 'string' && raw.startKey ? { startKey: raw.startKey } : {}), ...(typeof raw.pidNs === 'string' && raw.pidNs ? { pidNs: raw.pidNs } : {}) };
    }
  } catch {
    // unreadable, missing or not JSON: the owner is unknown
  }
  return null;
}
const readOwner = readLockOwner;

type Env = {
  now: () => number;
  sleep: (ms: number) => void;
  isAlive: (pid: number) => boolean;
  startKeyOf: (pid: number) => string | null;
  pidNs: string | null;
  host: string;
  hooks: LockHooks;
  claimCleanupFailed: (claimPath: string, detail: string) => void;
  cleanupFailed: (p: string, detail: string) => void;
};

// 'dead' only with proof. Everything else is left alone.
export function ownerStatus(owner: LockOwner | null, env: Pick<Env, 'isAlive' | 'startKeyOf' | 'host'> & { pidNs?: string | null }): OwnerStatus {
  if (owner === null) return 'unknown'; // incomplete or unreadable record: a live writer cannot be ruled out
  if (owner.host !== env.host) return 'unknown'; // another machine: its processes cannot be checked from here
  // Another PID namespace on the same host (a container sharing the state directory): our pid table says nothing about its process.
  // The same holds when the owner recorded a namespace and this process cannot read its own: nothing shows that the two share a pid
  // table, so a missing pid is not proof of death.
  if (owner.pidNs && (!env.pidNs || owner.pidNs !== env.pidNs)) return 'unknown';
  if (!env.isAlive(owner.pid)) return 'dead';
  if (owner.startKey) {
    const current = env.startKeyOf(owner.pid);
    if (current !== null && current !== owner.startKey) return 'dead'; // the pid now belongs to a different process
  }
  return 'alive'; // alive, or alive as far as we can tell (no start key to compare)
}


// What Node says about a failed call: the syscall, the paths and the errno, so the trace names the exact operation that failed.
function errFields(error: unknown): Record<string, unknown> {
  const e = error as NodeJS.ErrnoException & { dest?: string };
  return { syscall: e.syscall, errno: e.errno, errPath: e.path ? path.basename(e.path) : undefined, errDest: e.dest ? path.basename(e.dest) : undefined, message: e.message };
}

// Locks held by this process: path -> token, how many holders (re-entrancy) and the environment of the acquisition that took it.
const held = new Map<string, { token: string; depth: number; env: Env; options: LockOptions }>();
// Locks and reclaim claims this process still owns because their removal failed: path -> token. Retried, token-checked, before the next
// acquisition of the lock path (a claim is keyed by its own path, `<lock>.reclaim`).
const stranded = new Map<string, string>();
const uniq = (): string => `${process.pid}-${randomBytes(4).toString('hex')}`;
const exists = (p: string): boolean => kindOf(p) !== 'none';
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';

// Deletes a leftover we own the name of (a unique temporary or graveyard name). A failure is not an error for the caller (an unreferenced
// temporary is swept later; a graveyard entry whose owner is alive is kept until that owner is gone), but it is never silent: it is traced
// and reported to the caller as false.
function discard(p: string): boolean {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    return true;
  } catch (error) {
    trace('discard-failed', { path: path.basename(p), ...errFields(error) });
    return false;
  }
}

// Runs `op`, repeating it a bounded number of times while it fails with a transient sharing error. Any other error, or the last
// transient one, is thrown.
function retrying<T>(op: () => T, env: Env, what: string, attempts = REMOVE_ATTEMPTS): T {
  let delay = RETRY_MIN_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return op();
    } catch (error) {
      const code = codeOf(error);
      if (!TRANSIENT.has(code)) throw error;
      trace('retry', { what, code, attempt, ...errFields(error) });
      if (attempt === 1) probeHandles(what.split('|')[1] ?? what); // live evidence: who has the file open right now
      if (attempt >= attempts) {
        trace('exhausted', { what, code, attempts });
        probeHandles(what.split('|')[1] ?? what);
        throw error;
      }
      env.sleep(delay);
      delay = Math.min(RETRY_MAX_MS, delay * 2);
    }
  }
}

// The owner record at `p`, tolerating a transient failure to read it: while the path exists but no record can be read, the read is
// repeated a few times. null when it still cannot be read (the owner is then unknown) or when the path is gone.
function readOwnerStable(p: string, env: Env): LockOwner | null {
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
    const owner = readOwner(p);
    if (owner !== null || kindOf(p) === 'none') return owner;
    if (attempt < READ_ATTEMPTS) env.sleep(RETRY_MIN_MS);
  }
  return null;
}

// The directory fallback (file systems without hard links). rename() cannot be the publication step: on POSIX it silently REPLACES an empty
// directory at the destination, so an empty directory created between an existence check and the rename would be overwritten, and Node has no
// renameat2(RENAME_NOREPLACE). mkdir is the one exclusive primitive that creates a directory entry: it fails with EEXIST for anything already
// at the path (file, directory, empty or not, symlink, dangling or not). So:
//   1. the complete owner record is written to a private temporary FILE beside the target;
//   2. the lock directory is created with an exclusive mkdir (this is the publication: if it fails, nothing was replaced and the lock is not ours);
//   3. the record is moved into the new directory in one rename, so owner.json is never partial.
// Between 2 and 3 the directory exists and is empty; a reader sees an unreadable record (owner unknown) and leaves it alone. If this process
// dies in that instant the empty directory stays and is never recovered automatically (no proof of anything), the hint says to delete it.
// Returns true when `target` is now ours, false when something already occupies it. Any other failure throws; a directory this call made is
// removed again only while it is still that directory and still empty (rmdir), and a removal that fails is reported, never hidden.
function publishDirectory(target: string, owner: LockOwner, env: Env): boolean {
  if (exists(target)) return false;
  const staged = `${target}.new-${uniq()}`;
  const pending = `${target}.pending-${uniq()}`;
  const body = JSON.stringify(owner);
  try {
    fs.writeFileSync(staged, body, { flag: 'wx', mode: 0o600 });
    // The declaration is written BEFORE the directory exists, so a process that dies between the mkdir and the record leaves proof of who did it.
    fs.writeFileSync(pending, body, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    discard(staged);
    discard(pending);
    throw error;
  }
  let keepPending = false;
  try {
    env.hooks.beforePublishDirectory?.(target);
    try {
      (env.hooks.mkdir ?? ((p: string) => fs.mkdirSync(p, { mode: 0o700 })))(target);
    } catch (error) {
      const code = codeOf(error);
      // EEXIST says the target existed when we tried, even if its holder has released it since: lost the race, retry.
      if (code === 'EEXIST') return false;
      if ((code === 'EPERM' || code === 'EACCES') && exists(target)) return false; // Windows reports an existing target this way
      throw error;
    }
    let made: fs.BigIntStats | null = null;
    try {
      const stat = fs.lstatSync(target, { bigint: true });
      if (stat.isDirectory()) made = stat;
    } catch {
      // cannot be identified: it is then never removed by this call
    }
    try {
      retrying(() => (env.hooks.rename ?? fs.renameSync)(staged, path.join(target, OWNER_FILE)), env, `rename|${staged}`);
    } catch (error) {
      // If the empty directory cannot be removed it stays, and the declaration stays with it: that pair is what proves it orphaned once we exit.
      keepPending = !removeOwnEmptyDirectory(target, made, env);
      throw error;
    }
    // The record is in place; confirm that what is at the path is ours before reporting success.
    return readOwnerStable(target, env)?.token === owner.token;
  } finally {
    discard(staged);
    if (!keepPending) discard(pending);
  }
}

// Removes `dir` (made by this process) only while it is still that directory and empty. A failure leaves an empty lock directory that nobody
// owns, which blocks the lock until it is deleted by hand, so it is reported.
function removeOwnEmptyDirectory(dir: string, made: fs.BigIntStats | null, env: Env): boolean {
  try {
    if (made === null) throw Object.assign(new Error('the directory made for the lock could not be identified'), { code: 'UNIDENTIFIED' });
    const now = fs.lstatSync(dir, { bigint: true });
    if (!now.isDirectory() || now.ino !== made.ino || now.dev !== made.dev) return true; // not ours any more: left alone
    fs.rmdirSync(dir);
    return true;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return true;
    env.cleanupFailed(dir, `an empty lock directory made at ${dir} could not be removed (${codeOf(error)}); it is recovered automatically once this process has exited, or delete it by hand if no GuardStack command is running`);
    return false;
  }
}

// Writes `owner` completely into a private temporary file beside `target` and hard-links it to `target`. Returns true when `target` is now
// ours, false when it already exists. If the file system cannot hard-link, falls back to publishDirectory.
function publish(target: string, owner: LockOwner, env: Env): boolean {
  if (exists(target)) return false;
  const temp = `${target}.new-${uniq()}`;
  try {
    fs.writeFileSync(temp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    discard(temp);
    throw error;
  }
  let linked = false;
  let present = false;
  let fallback = false;
  let failure: unknown = null;
  try {
    let delay = RETRY_MIN_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        (env.hooks.link ?? fs.linkSync)(temp, target);
        linked = true;
        break;
      } catch (error) {
        const verdict = classifyLinkFailure(codeOf(error), target, env);
        if (verdict === 'lost-race') {
          present = true;
          break;
        }
        if (verdict === 'unsupported') {
          fallback = true;
          break;
        }
        if (verdict === 'retry' || verdict === 'retry-short') {
          const budget = verdict === 'retry' ? REMOVE_ATTEMPTS : PERMISSION_ATTEMPTS;
          trace('retry', { what: `link|${temp}`, code: codeOf(error), attempt, verdict, ...errFields(error) });
          if (attempt === 1) probeHandles(temp);
          if (attempt < budget) {
            env.sleep(delay);
            delay = Math.min(RETRY_MAX_MS, delay * 2);
            continue;
          }
          trace('exhausted', { what: `link|${temp}`, code: codeOf(error), attempts: budget });
          probeHandles(temp);
        }
        failure = error; // the original error, never a replacement
        break;
      }
    }
  } finally {
    discard(temp);
  }
  if (failure !== null) throw failure;
  if (linked) return true;
  if (present) return false;
  if (fallback) return publishDirectory(target, owner, env);
  return false;
}

type LinkVerdict = 'lost-race' | 'unsupported' | 'retry' | 'retry-short' | 'fatal';

// Decides what a failed link() of the lock means. The order is the safety argument:
//   1. The lock path is occupied (EEXIST, or ANY error while the path is present, which includes the EPERM/EACCES Windows reports for a lock
//      that is being deleted): somebody else holds it. Lost the race; nothing to retry, nothing to fall back to.
//   2. Known "this file system cannot hard-link" errors: the directory fallback.
//   3. Sharing or permission errors (EBUSY, EAGAIN, EACCES): bounded retry, then the error is surfaced. Never a fallback.
//   4. EPERM: Windows: permission/sharing (short retry, then surfaced, never a fallback). POSIX: fallback only if hard links demonstrably do
//      not work in this directory at all.
//   5. Everything else (EROFS, ENOSPC, EIO, ...): surfaced.
function classifyLinkFailure(code: string, target: string, env: Env): LinkVerdict {
  const platform = env.hooks.platform ?? process.platform;
  if (code === 'EEXIST' || exists(target)) return 'lost-race';
  if (UNSUPPORTED_LINK.has(code) || (platform === 'win32' && code === 'EISDIR')) return 'unsupported';
  if (SHARING_LINK.has(code)) return 'retry';
  if (code === 'EPERM') {
    if (platform === 'win32') return 'retry-short';
    return hardLinksWorkHere(target, env) ? 'fatal' : 'unsupported';
  }
  return 'fatal';
}

// Can ANY hard link be made next to `target`? Links two throwaway files named like the other leftovers (so a crash here is swept like them).
// True when it works, and also when the probe itself cannot be set up: no evidence of "unsupported" means no fallback.
function hardLinksWorkHere(target: string, env: Env): boolean {
  // Both probe names are `.new-*` (temporaries), never `.gone-*`: a probe that crashes must leave something sweepLeftovers may remove, and
  // the graveyard is never swept on age.
  const source = `${target}.new-${uniq()}`;
  const copy = `${target}.new-${uniq()}`;
  try {
    try {
      fs.writeFileSync(source, '', { flag: 'wx', mode: 0o600 });
    } catch {
      return true;
    }
    try {
      (env.hooks.link ?? fs.linkSync)(source, copy);
      return true;
    } catch (error) {
      return !(UNSUPPORTED_LINK.has(codeOf(error)) || codeOf(error) === 'EPERM');
    }
  } finally {
    discard(copy);
    discard(source);
  }
}

type Removal =
  | { status: 'removed' } // the path held our record and is free now
  | { status: 'absent' } // nothing at the path
  | { status: 'foreign' } // the path holds somebody else's record (or is not a lock); untouched
  | { status: 'failed'; detail: string }; // it may still be in place: it could not be verified or moved

// Puts a moved-aside lock back at `target` without ever replacing something that is there. A file is re-linked (link fails when the path is
// taken). A directory cannot be renamed back: rename() replaces an EMPTY directory at the destination on POSIX, so a directory created at
// `target` after the check below would be overwritten. It is restored by an exclusive mkdir of `target` and a move of the grave's entries into
// it (the same method as publishDirectory). True when it is back; false leaves the grave in place, preserved.
function putBack(grave: string, target: string, env: Env): boolean {
  try {
    if (exists(target)) return false;
    if (kindOf(grave) === 'dir') return putBackDirectory(grave, target, env);
    (env.hooks.link ?? fs.linkSync)(grave, target);
    discard(grave); // the lock is back; a copy that cannot be removed is a graveyard entry of a live owner and stays (see sweepLeftovers)
    return true;
  } catch {
    return false;
  }
}

// The restoring process declares itself before it makes the directory, exactly as publishDirectory does, because the directory it makes is empty
// until the entries are moved in: without a declaration a stale declaration of some OTHER dead publisher could be taken as proof that this
// live, briefly empty directory is an orphan and removed under it, which would break the restoration of a live process's lock.
function putBackDirectory(grave: string, target: string, env: Env): boolean {
  const pending = `${target}.pending-${uniq()}`;
  try {
    fs.writeFileSync(pending, JSON.stringify(newClaimRecord(env)), { flag: 'wx', mode: 0o600 });
  } catch {
    discard(pending);
    return false; // cannot declare: nothing was made, the grave is preserved
  }
  let keepPending = false;
  try {
    try {
      (env.hooks.mkdir ?? ((p: string) => fs.mkdirSync(p, { mode: 0o700 })))(target); // exclusive: EEXIST leaves whatever is there untouched
    } catch (error) {
      if (codeOf(error) === 'EEXIST') return false;
      throw error;
    }
    let made: fs.BigIntStats | null = null;
    try {
      const stat = fs.lstatSync(target, { bigint: true });
      if (stat.isDirectory()) made = stat;
    } catch {
      // never removed by this call
    }
    try {
      for (const entry of fs.readdirSync(grave)) {
        retrying(() => (env.hooks.rename ?? fs.renameSync)(path.join(grave, entry), path.join(target, entry)), env, `rename|${path.join(grave, entry)}`);
      }
    } catch {
      keepPending = !removeOwnEmptyDirectory(target, made, env);
      return false;
    }
    try {
      fs.rmdirSync(grave); // empty now; if it is not, it is preserved
    } catch {
      trace('discard-failed', { path: path.basename(grave) });
    }
    return true;
  } finally {
    if (!keepPending) discard(pending);
  }
}

// Removes `target` if, and only if, it is still the lock owned by `token`: verify it, move it to a unique name in ONE rename (so the lock
// path is free at once, whoever is still reading the file), verify what was moved, delete the unique name. What turns out not to be ours
// is put back exclusively; it is never deleted.
function removeOwned(target: string, token: string, env: Env): Removal {
  const kind = kindOf(target);
  if (kind === 'none') return { status: 'absent' };
  if (kind === 'other') return { status: 'foreign' };
  const before = readOwnerStable(target, env);
  if (before === null) return kindOf(target) === 'none' ? { status: 'absent' } : { status: 'failed', detail: `the owner record at ${target} cannot be read, so it cannot be verified as ours` };
  if (before.token !== token) return { status: 'foreign' };
  // For a lock FILE, bind the verified record to the inode that holds it: the record is read through a descriptor, the path is confirmed to
  // still name that inode, and on POSIX the descriptor stays open so the inode cannot be recycled. If the moved-aside copy later turns out to
  // be unreadable (a sharing violation, a scanner), it is still PROVABLY the object whose token we verified, and is removed instead of being
  // left in the graveyard for good. A directory lock, or a file that cannot be bound, gets no such proof and keeps the old, fail-closed path.
  const bound = kind === 'file' ? bindIdentity(target, token) : null;
  try {
    env.hooks.beforeRemove?.(target, token);
    const grave = `${target}.gone-${uniq()}`;
    try {
      retrying(() => (env.hooks.rename ?? fs.renameSync)(target, grave), env, `rename|${target}`);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return { status: 'absent' };
      return { status: 'failed', detail: `${target} could not be moved aside (${codeOf(error)}) after ${REMOVE_ATTEMPTS} attempts` };
    }
    return finishRemoval(grave, target, token, bound?.id ?? null, env);
  } finally {
    if (bound?.fd !== null && bound?.fd !== undefined) {
      try {
        fs.closeSync(bound.fd);
      } catch {
        // a pin carries no data
      }
    }
  }
}

type Bound = { id: { dev: bigint; ino: bigint; birth: bigint }; fd: number | null };
function bindIdentity(target: string, token: string): Bound | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > BigInt(MAX_RECORD_BYTES)) throw new Error('not a bindable record');
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    if ((JSON.parse(buf.subarray(0, off).toString('utf8')) as { token?: unknown }).token !== token) throw new Error('not our token');
    const named = fs.lstatSync(target, { bigint: true });
    if (!named.isFile() || !sameFile(named, st)) throw new Error('the path changed');
    const keep = process.platform !== 'win32'; // an open handle on Windows would meet the rename
    if (!keep) {
      fs.closeSync(fd);
      fd = null;
    }
    return { id: { dev: st.dev, ino: st.ino, birth: st.birthtimeNs }, fd: keep ? fd : null };
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // nothing to do
      }
    }
    return null;
  }
}

function finishRemoval(grave: string, target: string, token: string, boundId: { dev: bigint; ino: bigint; birth: bigint } | null, env: Env): Removal {
  const moved = readOwnerStable(grave, env);
  if (moved?.token === token) {
    discard(grave);
    return { status: 'removed' };
  }
  if (moved === null && boundId !== null) {
    // Unreadable now, but it is the very inode whose record we verified as ours before moving it (a replacement would be a different inode).
    try {
      const st = fs.lstatSync(grave, { bigint: true });
      if (st.isFile() && sameFile(st, boundId)) {
        discard(grave);
        return { status: 'removed' };
      }
    } catch {
      // cannot be identified: falls through to the fail-closed path
    }
  }
  // What we moved is not (verifiably) ours: it was replaced between the check and the move, or its record became unreadable.
  if (putBack(grave, target, env)) return moved === null ? { status: 'failed', detail: `the record moved from ${target} could not be verified; the lock was put back` } : { status: 'foreign' };
  return { status: 'failed', detail: `${target} held a lock that was not ours when it was moved aside and could not be put back (the path was taken again); the moved lock is preserved at ${grave}` };
}

// Removes leftovers of crashed writers. The three kinds of name are NOT judged alike (`.pending-*` is described in the header):
//   `.new-*`  a private temporary (or probe) that was never the lock. Removed when its owner is provably dead, or when its record is unreadable
//             and it is old: nothing of value can be in it, because a lock is only ever published by linking or renaming it away from there.
//   `.gone-*` the graveyard: a lock that removeOwned() moved aside and could neither verify as ours nor put back. It can be the only copy of a
//             LIVE process's lock, and unreadable now does not mean unreadable for ever (a sharing violation, a scanner). So it is removed ONLY
//             when its owner record is readable and PROVABLY dead (ownerStatus). Unreadable, incomplete, oversized, another host, another PID
//             namespace, live, or any other 'unknown' entry is preserved, however old; so is a symbolic link or anything that is not a plain
//             file or directory. There is no age rule for it.
// Neither is ever the lock itself (see publish()), so removing a `.new-*` cannot free a live lock.
function sweepLeftovers(lockPath: string, env: Env): void {
  const parent = path.dirname(lockPath);
  const base = path.basename(lockPath);
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(`${base}.`)) continue;
    const match = /\.(new|gone|pending)-\d+-[0-9a-f]{8}$/.exec(name);
    if (!match) continue;
    const kind = match[1] as 'new' | 'gone' | 'pending';
    const full = path.join(parent, name);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) continue;
      const owner = readOwner(full);
      const status = ownerStatus(owner, env);
      if (kind === 'pending') {
        // A declaration of a dead publisher is removed, but not while an empty directory at the path it was written for is there: it is the
        // proof that directory is an orphan (reclaimOrphanDirectory / reclaimOrphanClaim), which runs before this sweep and may need it again.
        const vouchesFor = full.replace(/\.pending-\d+-[0-9a-f]{8}$/, ''); // the lock, or the reclaim claim, this declaration was written for
        if (owner !== null && status === 'dead' && !isEmptyDirectory(vouchesFor)) discard(full);
        continue;
      }
      if (kind === 'gone') {
        if (owner !== null && status === 'dead') discard(full);
        else {
          trace('grave-preserved', { path: name, status, readable: owner !== null });
          // A graveyard entry that cannot be judged is kept, and that is made visible (once per process per entry), never silent: it will not
          // go away by itself, so the operator is told what it is and how to remove it. An entry whose owner is merely alive is the normal
          // in-flight state of another process's release and is not reported.
          if (status === 'unknown') {
            cleanupWarning('GUARDSTACK_LOCK_GRAVE_PRESERVED', full, `GuardStack kept ${full}: it is a lock that was moved aside during a release and its owner ${owner === null ? 'record cannot be read' : 'cannot be checked from here'}, so it cannot be proven stale. If no GuardStack command is running, delete it by hand.`);
          }
        }
        continue;
      }
      const old = env.now() - stat.mtimeMs > TEMP_LEFTOVER_MS;
      if (status === 'dead' || (status === 'unknown' && owner === null && old)) discard(full);
    } catch {
      // somebody else removed it
    }
  }
}

const freed = (r: Removal): boolean => r.status === 'removed' || r.status === 'absent';

// Tries to remove the lock at `lockPath` because its owner is provably gone. Returns true when the path is free afterwards.
function newClaimRecord(env: Env): LockOwner {
  return { pid: process.pid, host: env.host, token: randomBytes(12).toString('hex'), createdAt: env.now(), ...(env.startKeyOf(process.pid) ? { startKey: env.startKeyOf(process.pid) as string } : {}), ...(env.pidNs ? { pidNs: env.pidNs } : {}) };
}

// Takes the reclaim claim beside `lockPath`, or returns null. A claim that is somebody else's is itself reclaimable only with proof that they
// died doing it.
function takeClaim(mutexPath: string, mine: LockOwner, env: Env): boolean {
  let have = publish(mutexPath, mine, env);
  if (!have) {
    const other = readOwner(mutexPath);
    if (other !== null && ownerStatus(other, env) === 'dead' && freed(removeOwned(mutexPath, other.token, env))) have = publish(mutexPath, mine, env);
  }
  return have;
}

// The claim is ours (token-checked). If it cannot be removed it is NOT forgotten: it is recorded, reported, and retried before this process's
// next lock request. A live process's claim is never taken over by anybody else, whatever its age.
function releaseClaim(mutexPath: string, mine: LockOwner, env: Env): void {
  let cleaned: Removal;
  try {
    cleaned = removeOwned(mutexPath, mine.token, env);
  } catch (error) {
    cleaned = { status: 'failed', detail: `removing ${mutexPath} threw ${codeOf(error)}` };
  }
  if (cleaned.status === 'failed') {
    stranded.set(mutexPath, mine.token);
    env.claimCleanupFailed(mutexPath, cleaned.detail);
  }
}

function reclaimIfDead(lockPath: string, env: Env): boolean {
  const kind = kindOf(lockPath);
  if (kind === 'none') return true;
  if (kind === 'other') return false; // never touch something that is not our lock
  const mutexPath = `${lockPath}${RECLAIM_SUFFIX}`;
  if (isEmptyDirectory(mutexPath) && !reclaimOrphanClaim(mutexPath, env)) return false; // an orphaned claim blocks every reclaim until it is proven dead
  if (kind === 'dir' && exists(mutexPath)) {
    // A lock DIRECTORY (older GuardStack, or the no-hard-link fallback) cannot be renamed on Windows while anybody has owner.json open.
    // So while a reclaim claim exists nobody but its holder opens that directory; a dead claim is cleared first.
    const other = readOwnerStable(mutexPath, env);
    if (other === null || ownerStatus(other, env) !== 'dead' || !freed(removeOwned(mutexPath, other.token, env))) return false;
  }
  if (kind === 'dir' && isEmptyDirectory(lockPath)) return reclaimOrphanDirectory(lockPath, mutexPath, env);
  const judged = readOwner(lockPath);
  if (judged === null || ownerStatus(judged, env) !== 'dead') return false;
  const mine = newClaimRecord(env);
  if (!takeClaim(mutexPath, mine, env)) return false;
  try {
    env.hooks.afterReclaimClaim?.();
    // Decide again while holding the claim: the lock may have been released, replaced, or its owner may have turned out to be alive.
    if (!exists(lockPath)) return true;
    const again = readOwnerStable(lockPath, env);
    if (again === null || again.token !== judged.token || ownerStatus(again, env) !== 'dead') return false;
    return freed(removeOwned(lockPath, judged.token, env));
  } finally {
    releaseClaim(mutexPath, mine, env);
  }
}

function isEmptyDirectory(p: string): boolean {
  try {
    return kindOf(p) === 'dir' && fs.readdirSync(p).length === 0;
  } catch {
    return false;
  }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The declarations of publishers of EXACTLY this path (`<name>.pending-<pid>-<hex>`). `integrations.lock.reclaim.pending-*` belongs to the
// reclaim claim, not to the lock, and is never counted for the lock.
function pendingDeclarations(target: string): string[] {
  const parent = path.dirname(target);
  const exact = new RegExp(`^${escapeRegExp(path.basename(target))}\\.pending-\\d+-[0-9a-f]{8}$`);
  try {
    return fs.readdirSync(parent).filter((n) => exact.test(n)).map((n) => path.join(parent, n));
  } catch {
    return [];
  }
}

// The proof that an EMPTY directory at `target` was left by a publisher that died: at least one declaration exists, EVERY declaration is a
// plain file (never a link or directory: those are not something a publisher writes), readable, with an owner provably dead (same host, same
// PID namespace, pid gone or reused). A live, unreadable, unknown, foreign-host or foreign-namespace declaration could belong to the process
// that made this very directory, so it blocks recovery. Returns the declarations that make up the proof, or null.
function orphanProof(target: string, env: Env): string[] | null {
  const declarations = pendingDeclarations(target);
  if (declarations.length === 0) return null;
  for (const d of declarations) {
    if (kindOf(d) !== 'file') return null;
    const o = readOwner(d);
    if (o === null || ownerStatus(o, env) !== 'dead') return null;
  }
  return declarations;
}

// An EMPTY lock directory is what the directory fallback leaves if its publisher dies between making the directory and moving the owner
// record into it. It is recovered ONLY on orphanProof. The directory is removed with rmdir, which refuses a directory that holds anything, so
// a record that appears meanwhile is never lost. It is decided again while holding the reclaim claim, and only the declarations that made up
// the proof are discarded afterwards (a declaration written by a live publisher meanwhile is never touched).
function reclaimOrphanDirectory(lockPath: string, mutexPath: string, env: Env): boolean {
  if (orphanProof(lockPath, env) === null) return false;
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(lockPath, { bigint: true });
  } catch {
    return true;
  }
  const mine = newClaimRecord(env);
  if (!takeClaim(mutexPath, mine, env)) return false;
  try {
    env.hooks.afterReclaimClaim?.();
    if (!exists(lockPath)) return true;
    const now = fs.lstatSync(lockPath, { bigint: true });
    const proof = orphanProof(lockPath, env);
    if (!now.isDirectory() || now.ino !== before.ino || now.dev !== before.dev || !isEmptyDirectory(lockPath) || proof === null) return false;
    try {
      fs.rmdirSync(lockPath);
    } catch (error) {
      return codeOf(error) === 'ENOENT';
    }
    trace('orphan-directory-reclaimed', { path: path.basename(lockPath) });
    env.hooks.afterOrphanRemoved?.();
    for (const d of proof) discard(d); // proven dead, and the directory they vouched for is gone
    return true;
  } catch {
    return false;
  } finally {
    releaseClaim(mutexPath, mine, env);
  }
}

// The reclaim claim is itself published by the directory fallback, so it can be orphaned the same way, and an orphaned claim would block every
// reclaim for ever. It is recovered on the same proof (its own declarations) by the same rmdir; there is nothing to claim first.
function reclaimOrphanClaim(mutexPath: string, env: Env): boolean {
  if (orphanProof(mutexPath, env) === null) return false;
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(mutexPath, { bigint: true });
  } catch {
    return true;
  }
  const proof = orphanProof(mutexPath, env);
  try {
    const now = fs.lstatSync(mutexPath, { bigint: true });
    if (proof === null || !now.isDirectory() || now.ino !== before.ino || now.dev !== before.dev || !isEmptyDirectory(mutexPath)) return false;
    fs.rmdirSync(mutexPath);
  } catch (error) {
    return codeOf(error) === 'ENOENT';
  }
  trace('orphan-claim-reclaimed', { path: path.basename(mutexPath) });
  for (const d of proof) discard(d);
  return true;
}

const hint = (lockPath: string, owner: LockOwner | null, host: string, pidNs: string | null = null): string => {
  if (owner === null) return `The lock at ${lockPath} has no readable owner record, so it was left alone. If no GuardStack command is running, delete that directory.`;
  if (owner.host !== host) return `The lock at ${lockPath} belongs to host ${owner.host}, which cannot be checked from here, so it was left alone. If that command is gone, delete that directory.`;
  if (owner.pidNs && !pidNs) return `The lock at ${lockPath} belongs to process ${owner.pid} (PID namespace ${owner.pidNs}), and this process cannot read its own PID namespace, so it cannot tell whether that process is still running; the lock was left alone. If that command is gone, delete that directory.`;
  if (owner.pidNs && pidNs && owner.pidNs !== pidNs) return `The lock at ${lockPath} belongs to process ${owner.pid} in another PID namespace (${owner.pidNs}) on this host, for example another container using the same state directory, which cannot be checked from here, so it was left alone. If that command is gone, delete that directory.`;
  return `The lock at ${lockPath} belongs to process ${owner.pid}, which looks alive, so it was left alone. If it is not a GuardStack command, delete that directory.`;
};

// Acquires the lock `<dir>/integrations.lock`. `dir` must already exist (state.ts creates it through prepareOutputDirectory).
export function acquireLock(dir: string, options: LockOptions = {}): Lock {
  return acquireLockAt(path.join(dir, LOCK_DIR), options);
}

function makeEnv(options: LockOptions): Env {
  return {
    now: options.now ?? Date.now,
    sleep: options.sleep ?? sleepSync,
    isAlive: options.isAlive ?? processIsAlive,
    startKeyOf: options.startKeyOf ?? processStartKey,
    pidNs: (options.pidNamespaceOf ?? pidNamespace)(),
    host: options.host ?? os.hostname(),
    hooks: options.hooks ?? {},
    cleanupFailed: (p, detail) => {
      trace('cleanup-failed', { path: path.basename(p), detail });
      cleanupWarning('GUARDSTACK_LOCK_CLEANUP_FAILED', p, `GuardStack could not finish cleaning up beside its lock: ${detail}.`);
    },
    claimCleanupFailed: (claimPath, detail) => {
      trace('claim-cleanup-failed', { path: path.basename(claimPath), detail });
      try {
        if (options.onClaimCleanupFailure) options.onClaimCleanupFailure({ claimPath, detail });
        else process.emitWarning(`GuardStack could not remove its reclaim claim at ${claimPath}: ${detail}. The claim is still in place; it is retried by the next lock request of this process and recovered by other processes once this process exits.`, { code: 'GUARDSTACK_LOCK_CLAIM_CLEANUP_FAILED' });
      } catch {
        // a failing reporter must not break recovery
      }
    },
  };
}

// The same lock at an explicit path (its parent directory must exist). Used by acquireLock for the state lock and by file-lock.ts for the
// per-client-file locks. Every property documented above (bounded wait, proof-only recovery, token-checked release) is the same code.
export function acquireLockAt(lockPath: string, options: LockOptions = {}): Lock {
  const reentrant = held.get(lockPath);
  if (reentrant) {
    reentrant.depth++;
    return handleFor(lockPath, reentrant.token);
  }
  const timeoutMs = options.timeoutMs ?? lockDefaults.timeoutMs;
  const env = makeEnv(options);
  const started = env.now();
  const token = randomBytes(12).toString('hex');
  const startKey = env.startKeyOf(process.pid);
  const owner: LockOwner = { pid: process.pid, host: env.host, token, createdAt: env.now(), ...(startKey ? { startKey } : {}), ...(env.pidNs ? { pidNs: env.pidNs } : {}) };
  let delay = RETRY_MIN_MS;
  for (;;) {
    retryStranded(lockPath, env);
    if (publish(lockPath, owner, env)) break;
    if (reclaimIfDead(lockPath, env)) continue;
    sweepLeftovers(lockPath, env);
    const waited = env.now() - started;
    if (waited >= timeoutMs) {
      const current = readOwner(lockPath);
      throw new LockTimeoutError(lockPath, waited, current, hint(lockPath, current, env.host, env.pidNs), options.subject);
    }
    env.sleep(Math.min(delay, Math.max(1, timeoutMs - waited)));
    delay = Math.min(RETRY_MAX_MS, delay * 2);
  }
  held.set(lockPath, { token, depth: 1, env, options });
  return handleFor(lockPath, token);
}

// One handle per acquisition (the first and every re-entrant one). Whichever handle brings the count to zero removes the lock, so the order
// in which nested holders release does not matter: an outer holder that releases first does not leave the lock in place.
function handleFor(lockPath: string, token: string): Lock {
  let released = false;
  let outcome: ReleaseOutcome | null = null;
  return {
    path: lockPath,
    token,
    outcome: () => outcome,
    release: () => {
      if (released) return;
      released = true;
      outcome = releaseHolder(lockPath, token);
    },
  };
}

function releaseHolder(lockPath: string, token: string): ReleaseOutcome {
  const h = held.get(lockPath);
  if (!h || h.token !== token) return { status: 'lost', detail: `this holder no longer holds the lock at ${lockPath}` };
  if (--h.depth > 0) return { status: 'nested' };
  held.delete(lockPath);
  const outcome = releaseOwned(lockPath, token, h.env);
  if (outcome.status === 'failed') {
    trace('release-failed', { path: path.basename(lockPath), detail: outcome.detail });
    stranded.set(lockPath, token);
    try {
      if (h.options.onReleaseFailure) h.options.onReleaseFailure(outcome);
      else process.emitWarning(`GuardStack could not release the lock at ${lockPath}: ${outcome.detail}. It was not treated as released; it is retried by the next lock request of this process and recovered by other processes once this process exits.`, { code: 'GUARDSTACK_LOCK_RELEASE_FAILED' });
    } catch {
      // a failing reporter must not turn release() into a throwing call
    }
  }
  return outcome;
}

// Removes the lock we hold and says what happened. Never throws and never reports success for a lock that may still be in place.
function releaseOwned(lockPath: string, token: string, env: Env): ReleaseOutcome {
  try {
    const result = removeOwned(lockPath, token, env);
    if (result.status === 'removed') return { status: 'released' };
    if (result.status === 'absent') return { status: 'lost', detail: `the lock at ${lockPath} was already gone when it was released` };
    if (result.status === 'foreign') return { status: 'lost', detail: `the lock at ${lockPath} no longer belongs to this holder and was left alone` };
    return { status: 'failed', detail: result.detail, lockPath };
  } catch (error) {
    return { status: 'failed', detail: `removing ${lockPath} threw ${codeOf(error)}`, lockPath };
  }
}

// A lock this process still owns because an earlier release of it failed: try that removal again (token-checked, so it can only ever
// remove our own record) before asking for the path again. Otherwise the process would wait for its own lock.
function retryStranded(lockPath: string, env: Env): void {
  for (const key of [lockPath, `${lockPath}${RECLAIM_SUFFIX}`]) {
    const token = stranded.get(key);
    if (token === undefined) continue;
    const outcome = releaseOwned(key, token, env);
    if (outcome.status !== 'failed') stranded.delete(key);
  }
}

export function withLock<T>(dir: string, fn: () => T, options: LockOptions = {}): T {
  const lock = acquireLock(dir, options);
  try {
    return fn();
  } finally {
    lock.release(); // never throws; a failed removal is reported through lock.outcome(), the warning and the retry described above
  }
}

export const lockIsHeldHere = (dir: string): boolean => held.has(path.join(dir, LOCK_DIR));
export const lockPathIsHeldHere = (lockPath: string): boolean => held.has(lockPath);
