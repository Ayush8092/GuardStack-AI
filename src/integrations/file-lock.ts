import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prepareOutputDirectory } from '../core/security/safe-file.js';
import { acquireLockAt, lockDefaults, type Lock, type LockOptions } from './lock.js';

// Cross-process locks for the CLIENT files GuardStack edits (~/.codex/hooks.json, .cursor/mcp.json, AGENTS.md, ...).
//
// The state lock (lock.ts, `.guardian/integrations.lock`) only serialises writes of `.guardian/integrations.json`. Two commands that edit the
// same client file, above all the shared AGENTS.md block that Codex and Cursor both own, need their own mutual exclusion, and the ownership
// decision for a shared block (is another client still using it?) must be made while that exclusion is held, from the record as it is THEN.
//
// Mechanism: one lock per client file, built on the same publish/reclaim code as the state lock (acquireLockAt), so it has the same
// properties: bounded wait, reclaimed only when the owner is PROVABLY gone (never by age), token-checked release, failure means nothing was
// written. The lock directory is NOT placed beside the client file (that would put GuardStack files into other tools' directories, and the
// directory may not exist yet); it lives at `<anchor>/.guardian/locks/<sha256(canonical file path)>.lock`, where the anchor is the
// repository root for files inside it and the home directory for user-scope files. The name depends only on the file's canonical path, so
// every process that edits the same file (from any repository, for user-scope files) takes the same lock.
//
// LOCK ORDER (the only order in which locks may be taken; it is what prevents deadlock):
//   1. client-file locks, all taken up front, sorted by lock path (byte order), sharing ONE deadline;
//   2. the state lock (.guardian/integrations.lock), taken inside saveState/updateState and never held while step 1 is attempted.
// Reading the state file needs no lock (it is replaced atomically). Nothing that holds the state lock may take a client-file lock; the state
// lock is a leaf. A process that cannot take every file lock before the deadline releases those it took and writes nothing.
// The locks are advisory: an editor or a program that ignores them is detected by the compare-before-write check in config-files.ts.

export const FILE_LOCK_SUBDIR = path.join('.guardian', 'locks');

// The path with symbolic links resolved for the part that exists, so two spellings of one file (a symlinked parent directory, a different
// case on Windows/macOS) map to one lock. A file or directory that does not exist yet keeps its remaining components as written.
export function canonicalFilePath(file: string): string {
  const full = path.resolve(file);
  const tail: string[] = [];
  let probe = full;
  for (;;) {
    try {
      const real = fs.realpathSync.native(probe);
      const joined = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      return process.platform === 'win32' || process.platform === 'darwin' ? joined.toLowerCase() : joined;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return full;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

export type FileLockEnv = { root: string; home: string };

function lockDirFor(env: FileLockEnv, file: string): { anchor: string; dir: string } {
  const inside = (base: string): boolean => {
    const rel = path.relative(path.resolve(base), path.resolve(file));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  const anchor = inside(env.root) ? env.root : inside(env.home) ? env.home : env.root;
  return { anchor, dir: path.join(anchor, FILE_LOCK_SUBDIR) };
}

export const fileLockPath = (env: FileLockEnv, file: string): string => path.join(lockDirFor(env, file).dir, `${createHash('sha256').update(canonicalFilePath(file)).digest('hex').slice(0, 32)}.lock`);

export type FileLockSet = { files: string[]; release: () => void };
export type FileLockOptions = { timeoutMs?: number; lock?: LockOptions };

// Takes the lock of every file in `files` (duplicates and files that share a lock count once), in the documented order, within one overall
// time budget. Throws LockTimeoutError (message names the file, says nothing was written) after releasing whatever it had taken.
export function lockClientFiles(env: FileLockEnv, files: string[], options: FileLockOptions = {}): FileLockSet {
  const byLock = new Map<string, string>();
  for (const file of files) byLock.set(fileLockPath(env, file), file);
  const ordered = [...byLock.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const budget = options.timeoutMs ?? lockDefaults.timeoutMs;
  const now = options.lock?.now ?? Date.now;
  const started = now();
  const held: Lock[] = [];
  const releaseAll = (): void => {
    for (const lock of held.splice(0).reverse()) lock.release();
  };
  try {
    for (const [lockPath, file] of ordered) {
      const remaining = Math.max(1, budget - (now() - started));
      // The directory may be missing on a first run; prepareOutputDirectory refuses links and other unsafe components on the way.
      const { anchor, dir } = lockDirFor(env, file);
      prepareOutputDirectory(anchor, dir);
      held.push(acquireLockAt(lockPath, { ...options.lock, timeoutMs: remaining, subject: file }));
    }
  } catch (error) {
    releaseAll();
    throw error;
  }
  let released = false;
  return {
    files: ordered.map(([, file]) => file),
    release: () => {
      if (released) return;
      released = true;
      releaseAll();
    },
  };
}

export function withClientFiles<T>(env: FileLockEnv, files: string[], fn: () => T, options: FileLockOptions = {}): T {
  const set = lockClientFiles(env, files, options);
  try {
    return fn();
  } finally {
    set.release();
  }
}
