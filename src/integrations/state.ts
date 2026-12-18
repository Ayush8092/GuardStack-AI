import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { InputError } from '../utils/errors.js';
import { appendToRegularFile, createFileExclusive, FileChangedWhileReadingError, FileTooLargeError, prepareOutputDirectory, readRegularFileBounded, regularFileIdentity, removeCreatedDirectories, replaceRegularFile, type ReadHooks } from '../core/security/safe-file.js';
import { CLIENT_IDS } from './capabilities.js';
import { withLock, type LockOptions } from './lock.js';
import type { ClientId, EditKind, Mode } from './types.js';

// Per-repository settings and the record of what setup changed. They live in <repo>/.guardian/integrations.json, next to the cache and
// never in .guardianrc. The hook that clients run reads this file first, so enabling, disabling, manual mode and every limit take effect
// without touching any client configuration. A file that does not validate makes the automation inert (it never widens anything).

export const STATE_FILE = 'integrations.json';
export const LOG_FILE = 'integrations.log';
export const STATE_DIR = '.guardian';
const MAX_STATE_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 256 * 1024;
const LOG_KEEP_LINES = 200;
const MAX_INSTALLED = 40;
// Another process may replace the record (atomic rename) while it is being read. The verified read then reports "changed while being read"; that is
// retried a few times from the start, so a normal concurrent update is never mistaken for a damaged file. Links, wrong types and oversize are never retried.
const READ_ATTEMPTS = 5;
// The log is capped at MAX_LOG_BYTES by the writer, so anything much larger was put there by something else. It is never loaded whole: past this
// bound the reader shows nothing and the writer starts the log again (see appendLog).
const MAX_LOG_READ_BYTES = 8 * 1024 * 1024;

export type Limits = { maxContextTokens: number; maxPromptChars: number; minPromptChars: number; timeoutMs: number };
export type Privacy = { level: 'full' | 'paths-only'; log: 'off' | 'metadata' };
export type InstalledEdit = { id: string; kind: EditKind; file: string; created: boolean };
export type ClientState = { enabled: boolean; mode: Mode; installed: InstalledEdit[] };
export type State = { schema: 1; enabled: boolean; clients: Partial<Record<ClientId, ClientState>>; limits: Limits; privacy: Privacy };

export const DEFAULT_LIMITS: Limits = { maxContextTokens: 1200, maxPromptChars: 4000, minPromptChars: 20, timeoutMs: 8000 };
// Hard bounds: nothing in a state file, however it got there, can make the hook larger or slower than this. 2400 tokens is about 9600
// bytes, under the 10,000 character limit Claude Code puts on hook output.
export const LIMIT_RANGES: { [K in keyof Limits]: [number, number] } = {
  maxContextTokens: [100, 2400],
  maxPromptChars: [200, 8000],
  minPromptChars: [0, 500],
  timeoutMs: [500, 25000],
};
export const DEFAULT_PRIVACY: Privacy = { level: 'full', log: 'metadata' };

export const defaultState = (): State => ({ schema: 1, enabled: true, clients: {}, limits: { ...DEFAULT_LIMITS }, privacy: { ...DEFAULT_PRIVACY } });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateLimits(raw: unknown): { ok: true; limits: Limits } | { ok: false; problem: string } {
  if (!isObject(raw)) return { ok: false, problem: 'limits is not an object' };
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(LIMIT_RANGES) as (keyof Limits)[]) {
    const value = raw[key];
    if (value === undefined) continue; // absent: the default. Anything present (null, NaN, a string, a fraction, out of range) is rejected below.
    const [min, max] = LIMIT_RANGES[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return { ok: false, problem: `limits.${key} must be a whole number from ${min} to ${max}` };
    limits[key] = value;
  }
  return { ok: true, limits };
}

export function validateState(raw: unknown): { ok: true; state: State } | { ok: false; problem: string } {
  if (!isObject(raw) || raw.schema !== 1) return { ok: false, problem: 'not a GuardStack integrations file (schema 1)' };
  if (typeof raw.enabled !== 'boolean') return { ok: false, problem: '"enabled" must be true or false' };
  // Defaults apply ONLY when "limits" is absent. An explicit null, list, string, number or boolean is a damaged or tampered setting and is
  // rejected (validateLimits rejects every non-object), never read as "use the defaults".
  const limits = raw.limits === undefined ? validateLimits({}) : validateLimits(raw.limits);
  if (!limits.ok) return limits;
  // Defaults apply ONLY when "privacy" is absent. A "privacy" that is present but is not an object (null, a list, a string, a number, a boolean)
  // is a damaged or tampered setting, never "use the defaults": the defaults are the most permissive values, so silently falling back to
  // them could weaken what the user chose. It is rejected, and the state file is then treated as invalid (the automation stays inert).
  let p: Record<string, unknown> = {};
  if (raw.privacy !== undefined) {
    if (!isObject(raw.privacy)) return { ok: false, problem: '"privacy" must be an object (or left out to use the defaults)' };
    p = raw.privacy;
  }
  if ((p.level !== undefined && p.level !== 'full' && p.level !== 'paths-only') || (p.log !== undefined && p.log !== 'off' && p.log !== 'metadata')) return { ok: false, problem: 'privacy.level must be full or paths-only, privacy.log off or metadata' };
  const clients: State['clients'] = {};
  const unknownClients: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (raw.clients !== undefined && !isObject(raw.clients)) return { ok: false, problem: '"clients" is not an object' };
  for (const [id, value] of Object.entries(isObject(raw.clients) ? raw.clients : {})) {
    if (!(CLIENT_IDS as string[]).includes(id)) {
      // A client this version does not know (written by a newer GuardStack, or a client added later): kept verbatim and written back
      // unchanged on every save, never validated, interpreted or dropped. It cannot be used to claim ownership of anything here.
      unknownClients[id] = value;
      continue;
    }
    if (!isObject(value) || typeof value.enabled !== 'boolean' || (value.mode !== 'manual' && value.mode !== 'automatic')) return { ok: false, problem: `clients.${id} is malformed` };
    // Fail closed: `installed` is the record of which client files setup changed, and of which clients share a block such as AGENTS.md.
    // A missing, null or non-list value is damaged ownership data, never "this client owns nothing"; it is not turned into an empty list.
    // (No migration exists or is needed: every state file GuardStack has written carries a list for every client.)
    if (!Array.isArray(value.installed)) return { ok: false, problem: `clients.${id}.installed is missing or is not a list` };
    const installed: unknown[] = value.installed;
    if (installed.length > MAX_INSTALLED) return { ok: false, problem: `clients.${id}.installed is too long` };
    const edits: InstalledEdit[] = [];
    for (const e of installed) {
      if (!isObject(e) || typeof e.id !== 'string' || e.id === '' || typeof e.file !== 'string' || e.file === '' || typeof e.created !== 'boolean' || (e.kind !== 'hook' && e.kind !== 'mcp' && e.kind !== 'instructions')) return { ok: false, problem: `clients.${id}.installed is malformed` };
      edits.push({ id: e.id, kind: e.kind, file: e.file, created: e.created });
    }
    clients[id as ClientId] = { enabled: value.enabled, mode: value.mode, installed: edits };
  }
  const state: State = { schema: 1, enabled: raw.enabled, clients, limits: limits.limits, privacy: { level: p.level === 'paths-only' ? 'paths-only' : 'full', log: p.log === 'off' ? 'off' : 'metadata' } };
  if (Object.keys(unknownClients).length > 0) unknownOf.set(state, unknownClients);
  return { ok: true, state };
}

// Records of clients this version does not know, by the State they were read with (kept out of the State type so existing code is unchanged).
const unknownOf = new WeakMap<State, Record<string, unknown>>();
export const unknownClientIds = (state: State): string[] => Object.keys(unknownOf.get(state) ?? {});

// The text written to disk: the known state, plus every unknown client record exactly as it was read.
function serialize(state: State): string {
  const unknown = unknownOf.get(state);
  const out = unknown ? { ...state, clients: { ...state.clients, ...unknown } } : state;
  return `${JSON.stringify(out, null, 2)}\n`;
}

const stateFile = (root: string): string => path.join(root, STATE_DIR, STATE_FILE);

// ---- versioned, refuse-if-stale writes ----------------------------------------------------------------------------------------------
//
// Several commands (enable, disable, mode, configure, setup, remove) read the state, change one part of it and write it back. Two of them
// running at the same time used to be last-writer-wins: the slower one wrote its stale copy over the other's change. Now every state that
// is loaded remembers the version of the file it came from (a SHA-256 of the file's bytes, or "missing"), and a save is refused when the
// file no longer has that version. The version is checked when the save starts and again as the very last step before the staged copy
// is renamed over the file. The instant between that last check and the rename is closed by a cross-process lock (lock.ts): saveState
// holds `.guardian/integrations.lock` from before its first check until after the rename, so two GuardStack processes can no longer both
// pass the check. A writer that cannot get the lock within its timeout throws LockTimeoutError and writes nothing; a lock left by a crashed
// process is recognised as stale and removed. The lock is advisory: an editor or a tool that ignores it can still replace the file, which
// the version check detects at the next save. updateState() retries from a fresh copy, so independent changes to different settings are
// merged rather than lost.

export const MISSING_VERSION = 'missing';

export class StateConflictError extends InputError {
  constructor() {
    super('.guardian/integrations.json was changed by another command after this one read it, so nothing was written and the newer state was kept.', 'state_conflict');
    this.name = 'StateConflictError';
  }
}

// The version each loaded State object came from. A State that was not loaded (defaultState()) is expected to have no file yet.
const versions = new WeakMap<State, string>();

const versionOf = (text: string): string => createHash('sha256').update(text).digest('hex');

// One verified read, retried only when the file changed under the read (the record is replaced by rename, the log is appended to by every hook run,
// so a concurrent writer is normal, not damage). Exhausted retries rethrow the last error; every other refusal (link, wrong type, hard link,
// oversize) is thrown at once and never retried.
function readBoundedRetrying(file: string, maxBytes: number, hooks: ReadHooks = {}): string | null {
  for (let attempt = 1; ; attempt++) {
    try {
      return readRegularFileBounded(file, maxBytes, hooks, { plainDirectory: true }); // the record and the log live in .guardian, which must be a real directory
    } catch (error) {
      if (!(error instanceof FileChangedWhileReadingError) || attempt >= READ_ATTEMPTS) throw error;
    }
  }
}

const readStateText = (root: string, hooks: ReadHooks): string | null => readBoundedRetrying(stateFile(root), MAX_STATE_BYTES, hooks);

// The version of what is on disk now. Read through ONE verified descriptor (readRegularFileBounded), never "stat the path, then read the path".
// Throws (like loadState's reads) for a link, device or hard-linked file, which are never written over. An oversized file gets a version of its
// own (`oversized:<size>`) so that a change to it is still noticed without reading it.
function currentVersion(root: string, hooks: ReadHooks = {}): string {
  try {
    const text = readStateText(root, hooks);
    return text === null ? MISSING_VERSION : versionOf(text);
  } catch (error) {
    if (error instanceof FileTooLargeError) return `oversized:${error.size}`;
    throw error;
  }
}

// null: no file. Throws nothing for a damaged file: the problem is returned so callers can show it and stay inert.
// The file is read through one verified descriptor (see readRegularFileBounded): there is no separate stat of the path before the read, so a file
// that is swapped, grown or rewritten between "check" and "read" can no longer be parsed as if it had passed the checks. `hooks` are test seams.
export function loadState(root: string, hooks: ReadHooks = {}): { ok: true; state: State } | { ok: false; problem: string } | null {
  try {
    const text = readStateText(root, hooks);
    if (text === null) return null;
    const checked = validateState(JSON.parse(text) as unknown);
    if (checked.ok) versions.set(checked.state, versionOf(text));
    return checked;
  } catch (error) {
    if (error instanceof FileTooLargeError) return { ok: false, problem: 'the integrations file is too large' };
    return { ok: false, problem: error instanceof SyntaxError ? 'the integrations file is not valid JSON' : `the integrations file cannot be read safely: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// rename and link are test seams for the transient sharing errors Windows reports; nothing in the product sets them.
export type SaveHooks = { beforeRenameCall?: () => void; rename?: (from: string, to: string) => void; link?: (existing: string, target: string) => void; lock?: LockOptions };

// Writes `state` atomically (a staged copy renamed over the file) if, and only if, the file still has the version `state` was loaded from
// (or still does not exist, for a state that was never loaded). Otherwise throws StateConflictError and writes nothing. An existing file
// keeps its permission bits; a new one is created 0600.
export function saveState(root: string, state: State, hooks: SaveHooks = {}): void {
  const expected = versions.get(state) ?? MISSING_VERSION;
  const file = stateFile(root);
  const stale = (): void => {
    if (currentVersion(root) !== expected) throw new StateConflictError();
  };
  const dir = path.join(root, STATE_DIR);
  const plan = prepareOutputDirectory(root, dir);
  try {
    withLock(plan.dir, () => {
      stale();
      const existing = regularFileIdentity(file) !== null;
      const mode = existing && process.platform !== 'win32' ? fs.lstatSync(file).mode & 0o777 : 0o600; // lstat: never the mode of whatever a link points at
      const text = serialize(state);
      replaceRegularFile(plan.dir, STATE_FILE, text, mode, plan, {
        ...(hooks.rename ? { rename: hooks.rename } : {}),
        ...(hooks.link ? { link: hooks.link } : {}),
        beforeRenameCall: () => {
          hooks.beforeRenameCall?.();
          stale();
        },
      });
      versions.set(state, versionOf(text));
    }, hooks.lock);
  } catch (error) {
    removeCreatedDirectories(plan.created);
    throw error;
  }
}

export type UpdateOptions = { create?: boolean; maxAttempts?: number; beforeSave?: (attempt: number) => void; hooks?: SaveHooks };
export type UpdateResult<T> = { ok: true; state: State; result: T; attempts: number } | { ok: false; kind: 'missing' | 'invalid' | 'conflict'; problem: string };

// Read-modify-write that is safe against other writers: loads the newest state, applies `mutate` to it and saves; if somebody else saved in
// between, starts again from their state (so their change is kept and this one is applied on top of it). `mutate` may run more than once
// and must not have side effects other than changing the state it is given. An invalid file is never replaced; a missing one is created
// only when options.create is set.
export function updateState<T>(root: string, mutate: (state: State) => T, options: UpdateOptions = {}): UpdateResult<T> {
  const attempts = Math.max(1, options.maxAttempts ?? 5);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const loaded = loadState(root);
    if (loaded === null && !options.create) return { ok: false, kind: 'missing', problem: 'Integrations are not set up in this repository.' };
    if (loaded !== null && !loaded.ok) return { ok: false, kind: 'invalid', problem: loaded.problem };
    const state = loaded === null ? defaultState() : loaded.state;
    const result = mutate(state);
    options.beforeSave?.(attempt);
    try {
      saveState(root, state, options.hooks);
      return { ok: true, state, result, attempts: attempt };
    } catch (error) {
      if (!(error instanceof StateConflictError)) throw error;
    }
  }
  return { ok: false, kind: 'conflict', problem: new StateConflictError().message + ` It was retried ${attempts} times; run the command again.` };
}

// The nearest ancestor of `start` that holds a state file. The hook uses it so that a hook installed for all projects does nothing in a
// repository where integrations were never set up.
export function findStateRoot(start: string, maxUp = 12): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i <= maxUp; i++) {
    try {
      // A .guardian that is a link (to a directory anywhere) is not a state directory: the writers refuse it, so the readers must not honour it. This is
      // only a quick look to skip such a level; loadState and readLog verify the directory again, atomically, as part of the read (plainDirectory).
      const holder = fs.lstatSync(path.join(dir, STATE_DIR));
      const stat = fs.lstatSync(stateFile(dir));
      if (holder.isDirectory() && !holder.isSymbolicLink() && stat.isFile() && !stat.isSymbolicLink()) return dir;
    } catch {
      // keep looking upwards
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export type LogEntry = { ts: string; client: ClientId | 'cli'; event: string; action: string; reason?: string; tokens?: number; sections?: number; ms?: number };

// Metadata only. A prompt, a path from the repository or any source text is never written here, and the file is capped (the oldest
// lines go first). Failing to log never fails the caller.
export function appendLog(root: string, privacy: Privacy, entry: LogEntry): boolean {
  if (privacy.log === 'off') return false;
  try {
    const dir = path.join(root, STATE_DIR);
    const plan = prepareOutputDirectory(root, dir);
    const line = `${JSON.stringify(entry)}\n`;
    createFileExclusive(plan.dir, LOG_FILE, '', 0o600);
    const file = path.join(plan.dir, LOG_FILE);
    if (fs.lstatSync(file).size > MAX_LOG_BYTES) {
      // Read through ONE verified descriptor, bounded (readRegularFileBounded): a link, a hard-linked file or a file that changes while it is read is
      // an error (nothing is trimmed, nothing is logged); a file far beyond anything GuardStack writes is not loaded and the log starts again.
      let keep: string[] = [];
      try {
        keep = (readBoundedRetrying(file, MAX_LOG_READ_BYTES) ?? '').split('\n').filter((l) => l !== '').slice(-LOG_KEEP_LINES);
      } catch (error) {
        if (!(error instanceof FileTooLargeError)) throw error;
      }
      replaceRegularFile(plan.dir, LOG_FILE, `${[...keep, line.trimEnd()].join('\n')}\n`, 0o600, plan);
    } else {
      appendToRegularFile(plan.dir, LOG_FILE, MAX_LOG_BYTES * 2, () => line);
    }
    return true;
  } catch {
    return false;
  }
}

// `hooks` are test seams; the product never passes them.
export function readLog(root: string, tail: number, hooks: ReadHooks = {}): string[] {
  try {
    // One verified descriptor, bounded; links and oversize are errors. A log that grows while it is read (a hook appending) is read again, not shown as empty.
    const text = readBoundedRetrying(path.join(root, STATE_DIR, LOG_FILE), MAX_LOG_READ_BYTES, hooks);
    if (text === null) return [];
    return text.split('\n').filter((l) => l !== '').slice(-Math.max(1, Math.min(tail, 500)));
  } catch {
    return [];
  }
}
