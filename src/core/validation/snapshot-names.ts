import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Validation of the names written into a staged snapshot, and the snapshot directory's lifecycle (naming, stale sweep, cleanup).
//
// A staged snapshot is a private temporary copy of what the index would commit. Every file name comes from git, i.e. from whoever
// made the commit, so a name must never be able to leave the snapshot directory, collide with another name on the platform's
// filesystem or hit a device. All checks here are pure (no filesystem access) except the sweep and the cleanup.

export const SNAPSHOT_PREFIX = 'guardian-staged-';
export const MAX_SNAPSHOT_PATH_BYTES = 1024;
export const MAX_SNAPSHOT_SEGMENT_BYTES = 255;
// A snapshot directory older than this cannot belong to a running validation (the longest deadline is far below it).
export const STALE_SNAPSHOT_MS = 6 * 60 * 60 * 1000;

const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

export type NameProblem = 'empty' | 'absolute' | 'traversal' | 'control-character' | 'too-long' | 'windows-reserved' | 'windows-character' | 'windows-trailing';

// Why `rel` (a git path, always '/'-separated) cannot be written under a snapshot root on this platform, or null if it can.
export function snapshotNameProblem(rel: string, windows: boolean = process.platform === 'win32'): NameProblem | null {
  if (rel === '') return 'empty';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rel)) return 'control-character';
  if (rel.startsWith('/') || (windows && /^[A-Za-z]:/.test(rel))) return 'absolute';
  if (Buffer.byteLength(rel, 'utf8') > MAX_SNAPSHOT_PATH_BYTES) return 'too-long';
  const parts = rel.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return 'traversal';
    if (Buffer.byteLength(part, 'utf8') > MAX_SNAPSHOT_SEGMENT_BYTES) return 'too-long';
    if (windows) {
      // Backslash and drive colon would leave the directory; the other characters are not valid in a Windows file name, and `name:stream`
      // writes an alternate data stream rather than a file.
      if (/[\\:<>"|?*]/.test(part)) return 'windows-character';
      if (WINDOWS_DEVICE.test(part)) return 'windows-reserved';
      // Windows silently drops a trailing dot or space, so `a.ts.` and `a.ts` would be the same file.
      if (/[. ]$/.test(part)) return 'windows-trailing';
    }
  }
  return null;
}

export const isUsableSnapshotName = (rel: string, windows?: boolean): boolean => snapshotNameProblem(rel, windows) === null;

// The absolute path for `rel` inside `root`, or null when it would not stay inside it (checked after joining, not only on the text).
export function containedSnapshotPath(root: string, rel: string, windows?: boolean): string | null {
  if (snapshotNameProblem(rel, windows) !== null) return null;
  const target = path.join(root, ...rel.split('/'));
  const inside = path.relative(root, target);
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  return target;
}

// A directory name this module created (and therefore may remove during a sweep).
export const isSnapshotDirName = (name: string): boolean => /^guardian-staged-[A-Za-z0-9]{6}$/.test(name);

// Never throws: a cleanup that fails (a file held open on Windows, a permission change) is retried a few times and then reported by
// the return value, so cleanup can run in a `finally` without hiding the real error.
export function removeSnapshot(root: string, attempts = 4): boolean {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
      if (!fs.existsSync(root)) return true;
    } catch {
      // try again
    }
  }
  return !fs.existsSync(root);
}

export type SweepResult = { removed: number; kept: number; failed: number };

// Removes snapshot directories that an earlier process left behind (a crash or a kill between creating and cleaning up). Only a real
// directory (never a link) directly inside `tmp`, with exactly the name this module generates, owned by the current user where the
// platform reports owners, and older than `olderThanMs` is touched. Never throws.
export function sweepStaleSnapshots(tmp: string = os.tmpdir(), olderThanMs: number = STALE_SNAPSHOT_MS, now: number = Date.now()): SweepResult {
  const result: SweepResult = { removed: 0, kept: 0, failed: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(tmp).filter(isSnapshotDirName);
  } catch {
    return result;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const name of names) {
    const dir = path.join(tmp, name);
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== null && stat.uid !== uid) || now - stat.mtimeMs < olderThanMs) {
        result.kept++;
        continue;
      }
      if (removeSnapshot(dir)) result.removed++;
      else result.failed++;
    } catch {
      result.failed++;
    }
  }
  return result;
}

// Snapshots that exist right now in this process, removed by the exit handler if a validation was interrupted before its `finally`.
const live = new Set<string>();
let exitHandlerInstalled = false;

export function trackSnapshot(root: string): () => void {
  live.add(root);
  if (!exitHandlerInstalled) {
    exitHandlerInstalled = true;
    process.on('exit', () => {
      for (const dir of live) removeSnapshot(dir, 1);
    });
  }
  return () => {
    live.delete(root);
  };
}

export const liveSnapshotCount = (): number => live.size;
