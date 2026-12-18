import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from './adapters/index.js';
import { onPath } from './adapters/shared.js';
import { removeCreatedDirectories } from '../core/security/safe-file.js';
import { BACKUP_SUFFIX, ConfigChangedError, deleteConfig, isTrivial, readConfig, writeConfig, type WriteResult } from './config-files.js';
import { lockClientFiles, type FileLockOptions } from './file-lock.js';
import { InputError } from '../utils/errors.js';
import { loadState, updateState, type InstalledEdit, type State, type UpdateResult } from './state.js';
import type { ClientAdapter, Edit, Env, Launcher, SetupOptions } from './types.js';

// Applies an adapter's plan to the real files. All reading, backing up and writing of other tools' files goes through here and through
// config-files.ts, so the safety rules are in one place and the adapters stay descriptions.

export function makeEnv(root: string, cli: string): Env {
  return { platform: process.platform, home: os.homedir(), root, cli, pathEnv: process.env.PATH ?? '', exists: (f) => fs.existsSync(f) };
}

export type Preview = { edit: Edit; action: 'add' | 'update' | 'unchanged' | 'refused'; problem?: string; before: string | null; after: string | null };

export function previewSetup(adapter: ClientAdapter, options: SetupOptions, env: Env): Preview[] {
  return adapter.plan(options, env).map((edit): Preview => {
    try {
      const before = readConfig(edit.file);
      const result = edit.install(before);
      if (!result.ok) return { edit, action: 'refused', problem: result.problem, before, after: null };
      const action = before !== null && result.text === before ? 'unchanged' : before !== null && edit.isInstalled(before) ? 'update' : 'add';
      return { edit, action, before, after: result.text };
    } catch (error) {
      return { edit, action: 'refused', problem: error instanceof Error ? error.message : String(error), before: null, after: null };
    }
  });
}

// A short line diff: lines only in the new text are "+", lines only in the old text are "-". Enough to show what changes.
export function simpleDiff(before: string | null, after: string | null): string[] {
  const a = (before ?? '').split('\n');
  const b = (after ?? '').split('\n');
  const inA = new Set(a);
  const inB = new Set(b);
  return [...a.filter((l) => !inB.has(l)).map((l) => `- ${l}`), ...b.filter((l) => !inA.has(l) && l !== '').map((l) => `+ ${l}`)];
}

// What is on disk at .guardian/integrations.json. A missing file is a normal first run; an invalid one is a record that GuardStack can no
// longer read and must never overwrite, because it is the only account of which client files setup changed.
export type StateCheck = { kind: 'missing' } | { kind: 'valid'; state: State } | { kind: 'invalid'; problem: string };

export function inspectState(root: string): StateCheck {
  const loaded = loadState(root);
  if (loaded === null) return { kind: 'missing' };
  return loaded.ok ? { kind: 'valid', state: loaded.state } : { kind: 'invalid', problem: loaded.problem };
}

export const invalidStateMessage = (problem: string): string =>
  `.guardian/integrations.json is not valid (${problem}), so setup did not change anything. GuardStack never replaces that file: it records which client files setup changed. ` +
  'Recover by repairing it (valid JSON with "schema": 1; "guardian integrations status" shows the problem), or, if you do not need that record, move or delete the file by hand. Then run setup again. ' +
  'Entries already written to client files are recognised by their exact content, so "guardian integrations remove <client>" still works without the record.';

// `backups` lists the unmodified copies this run created next to files it changed (never overwritten, never deleted by GuardStack).
// `stateProblem` is set when the client files were written but the record in .guardian/integrations.json could not be updated (it changed
// repeatedly while setup ran); the files are fine and running setup again records them.
// `rolledBack` lists edits setup had already written that were put back because a later write failed; `rollbackProblems` lists those that could
// not be put back (the file changed meanwhile, or could not be written): they stay installed, are recorded as such, and are reported.
export type ApplyResult = { applied: Preview[]; failed: { preview: Preview; problem: string } | null; blocked?: string; backups: string[]; stateProblem?: string; rolledBack?: Preview[]; rollbackProblems?: string[] };

const problemOf = (error: unknown, again: string): string => (error instanceof ConfigChangedError ? `${error.message} Run "${again}" again to review the current contents.` : error instanceof Error ? error.message : String(error));

// Test seams for the cross-process regression tests (the product never passes them): `fileLock` shortens the lock wait, `afterLocked` runs once,
// while every client-file lock is held and before anything is read again, so a test can hold the locks for as long as it needs.
export type EngineHooks = { fileLock?: FileLockOptions; afterLocked?: () => void };

const lockEnvOf = (env: Env): { root: string; home: string } => ({ root: env.root, home: env.home });

const notWritten = (why: string): string => `${why} No client file and no record was changed.`;

// Cross-process coordination (see file-lock.ts for the lock order): every client file the operation may write is locked FIRST, the whole
// operation (re-read, decide, write, roll back, update the record) runs while those locks are held, and the state lock is taken last, inside
// updateState. A lock that cannot be taken in time means nothing was written.
export function applySetup(adapter: ClientAdapter, options: SetupOptions, env: Env, previews: Preview[], hooks: EngineHooks = {}): ApplyResult {
  const early = inspectState(env.root);
  if (early.kind === 'invalid') return { applied: [], failed: null, blocked: invalidStateMessage(early.problem), backups: [] };
  const files = previews.filter((p) => p.action !== 'refused' && p.after !== null).map((p) => p.edit.file);
  let locks: ReturnType<typeof lockClientFiles>;
  try {
    locks = lockClientFiles(lockEnvOf(env), files, hooks.fileLock);
  } catch (error) {
    if (error instanceof InputError) return { applied: [], failed: null, blocked: notWritten(error.message), backups: [] };
    throw error;
  }
  try {
    hooks.afterLocked?.();
    return applySetupLocked(adapter, options, env, previews);
  } finally {
    locks.release();
  }
}

// A client file may have been changed by ANOTHER GuardStack operation between the preview and now (the shared AGENTS.md block is written by
// Codex and Cursor alike). It is re-read here, under the lock. If it still holds what the preview was based on, nothing changed. If it
// differs, the confirmed result is accepted only when installing again on what is there NOW gives exactly the text the user confirmed (the
// other operation already made this very change: nothing is written). Anything else, in particular any edit by the user or another tool, is
// a ConfigChangedError: the file is never overwritten after it changed under the operation.
function reconcileSetup(p: Preview): Preview {
  const current = readConfig(p.edit.file);
  if (current === p.before) return p;
  const fresh = p.edit.install(current);
  if (fresh.ok && p.action !== 'unchanged' && fresh.text === p.after) return { ...p, action: 'unchanged', before: current, after: current };
  if (fresh.ok && p.action === 'unchanged' && fresh.text === current) return { ...p, before: current, after: current };
  throw new ConfigChangedError(p.edit.file);
}

function applySetupLocked(adapter: ClientAdapter, options: SetupOptions, env: Env, previews: Preview[]): ApplyResult {
  const check = inspectState(env.root);
  if (check.kind === 'invalid') return { applied: [], failed: null, blocked: invalidStateMessage(check.problem), backups: [] };
  const previous = check.kind === 'valid' ? (check.state.clients[adapter.id]?.installed ?? []) : [];
  const installed: InstalledEdit[] = [...previous];
  const applied: Preview[] = [];
  const backups: string[] = [];
  let failed: ApplyResult['failed'] = null;
  const written: Preview[] = [];
  const madeDirs = new Map<Preview, WriteResult['createdDirs']>(); // directories each write created: a rollback removes only those
  for (const original of previews) {
    if (original.action === 'refused' || original.after === null) continue;
    let p = original;
    try {
      p = reconcileSetup(original);
      if (p.after === null) continue; // not reachable: a reconciled preview always has its text
      let created = previous.find((e) => e.file === p.edit.file && e.id === p.edit.id)?.created ?? false;
      // p.before is the text the preview (and the user's confirmation) was based on: the write is refused if the file no longer holds it.
      if (p.action !== 'unchanged') {
        const result = writeConfig(p.edit.file, p.edit.anchor, p.after, p.edit.scope === 'user', p.before);
        created = result.created || created;
        written.push(p);
        madeDirs.set(p, result.createdDirs);
        if (result.backedUp) backups.push(`${p.edit.file}${BACKUP_SUFFIX}`);
      }
      applied.push(p);
      if (!installed.some((e) => e.file === p.edit.file && e.id === p.edit.id)) installed.push({ id: p.edit.id, kind: p.edit.kind, file: p.edit.file, created });
    } catch (error) {
      failed = { preview: original, problem: problemOf(error, `guardian integrations setup ${adapter.id}`) };
      break;
    }
  }
  // All or nothing: when a later write failed, the edits already made are put back (each only while the file still holds exactly what setup
  // wrote, so a change the user made meanwhile is never overwritten), so a failed setup does not leave a half-configured client behind.
  const rolledBack: Preview[] = [];
  const rollbackProblems: string[] = [];
  const undo = (list: Preview[]): void => {
    const done: Preview[] = [];
    for (const p of [...list].reverse()) {
      try {
        if (p.after === null) continue;
        if (p.before === null) {
          deleteConfig(p.edit.file, p.after);
          removeCreatedDirectories(madeDirs.get(p) ?? []); // only directories this setup created, only while empty and still the same directory
        } else writeConfig(p.edit.file, p.edit.anchor, p.before, p.edit.scope === 'user', p.after);
        done.push(p);
      } catch (error) {
        rollbackProblems.push(`${p.edit.file} could not be put back: ${problemOf(error, `guardian integrations remove ${adapter.id}`)}`);
      }
    }
    for (const p of done) {
      rolledBack.push(p);
      const at = applied.indexOf(p);
      if (at >= 0) applied.splice(at, 1);
      const rec = installed.findIndex((e) => e.file === p.edit.file && e.id === p.edit.id);
      if (rec >= 0 && !previous.some((e) => e.file === p.edit.file && e.id === p.edit.id)) installed.splice(rec, 1);
    }
  };
  if (failed && written.length > 0) undo(written);
  // A setup that wrote nothing because its first write was refused does not register the client. The record is updated from the newest
  // state on disk (a change made by another command meanwhile is kept) and refused, not overwritten, if it cannot be updated safely.
  let stateProblem: string | undefined;
  if (!(failed && applied.length === 0)) {
    let saveError: unknown = null;
    let saved: UpdateResult<void> | null = null;
    try {
      saved = updateState(
        env.root,
        (state) => {
          const now = state.clients[adapter.id]?.installed ?? [];
          const merged = [...installed, ...now.filter((o) => !installed.some((e) => e.file === o.file && e.id === o.id))];
          state.clients[adapter.id] = { enabled: true, mode: options.mode, installed: merged };
        },
        { create: true },
      );
    } catch (error) {
      // Saving the record threw (the disk is full or read-only, the directory cannot be created, the state lock could not be taken): the
      // client files setup wrote and the record would now disagree. Put the files back, each only while it still holds what setup wrote.
      saveError = error;
    }
    if (saveError !== null) {
      const reason = saveError instanceof Error ? saveError.message : String(saveError);
      const pending = written.filter((p) => !rolledBack.includes(p));
      undo(pending);
      stateProblem = `.guardian/integrations.json could not be saved (${reason}), so ${rolledBack.length > 0 ? 'the client files written by this setup were put back' : 'no client file was kept'}${rollbackProblems.length > 0 ? ', except those listed below, which stay installed and can be removed with "guardian integrations remove ' + adapter.id + '"' : ''}. Fix the problem and run "guardian integrations setup ${adapter.id}" again.`;
    } else if (saved && !saved.ok) {
      stateProblem = `The client files were written, but .guardian/integrations.json was not updated: ${saved.problem} Run \"guardian integrations setup ${adapter.id}\" again to record them.`;
    }
  }
  return { applied, failed, backups, ...(stateProblem ? { stateProblem } : {}), ...(rolledBack.length > 0 ? { rolledBack } : {}), ...(rollbackProblems.length > 0 ? { rollbackProblems } : {}) };
}

// Things worth knowing before confirming, none of which stops setup.
export function setupWarnings(adapter: ClientAdapter, launcher: Launcher, env: Env, previews: Preview[]): string[] {
  const warnings: string[] = [];
  if (previews.some((p) => p.edit.kind === 'hook' || p.edit.kind === 'mcp')) {
    if (launcher === 'path' && !env.exists(env.cli)) warnings.push(`the launcher ${env.cli} does not exist, so the client could not start GuardStack; run setup from a complete installation`);
    if (launcher === 'bin' && onPath(env, ['guardian']) === null) warnings.push('"guardian" was not found on the PATH of this shell; the client needs it on its own PATH to start GuardStack');
  }
  for (const p of previews) {
    if (p.action === 'refused' || p.edit.kind === 'instructions') continue;
    for (const i of statusOf(adapter, env).installed) {
      if (i.edit.kind === p.edit.kind && i.edit.file !== p.edit.file) warnings.push(`GuardStack is also installed for ${adapter.id} in ${i.edit.file} (${i.edit.scope} scope); both would run. Remove the old one with "guardian integrations remove ${adapter.id}" first if that is not what you want`);
    }
  }
  return warnings;
}

// `deleteFile` is kept so that existing callers still compile, and it is ALWAYS false: uninstall removes GuardStack's exact entries or blocks and
// never deletes a client configuration file. The persisted `created` flag is editable JSON, not proof that GuardStack owns the whole file, so it is
// no longer consulted. `preserved` is set when what remains after the removal holds nothing but whitespace, an empty object or a version field:
// the file is still written (with that remainder) and kept, and this says so in words.
export type RemovalItem = { edit: Edit; action: 'remove' | 'absent' | 'kept-shared' | 'refused'; problem?: string; deleteFile: boolean; preserved?: string; before: string | null; next: string | null };

const preservedNote = (file: string): string =>
  `${path.basename(file)} is kept: after GuardStack's entry is removed it holds nothing else, but GuardStack never deletes a client configuration file on the strength of its own record. Delete it by hand if you do not need it`;

// Other adapters that can write the same file for the same purpose (today: the shared AGENTS.md instruction block).
const sharingAdapters = (adapter: ClientAdapter, edit: Edit, env: Env): ClientAdapter[] =>
  Object.values(ADAPTERS).filter((other) => other.id !== adapter.id && other.candidates(env).some((c) => c.file === edit.file && c.kind === edit.kind));

// Whether another client may still depend on this edit. With a readable record the answer comes from it; without one (missing or
// invalid) it cannot be established, and the shared edit is kept: removing it could silently break another client.
function usedByOthers(adapter: ClientAdapter, edit: Edit, env: Env, check: StateCheck): string | null {
  const sharers = sharingAdapters(adapter, edit, env);
  if (check.kind === 'valid') {
    const recorded = Object.entries(check.state.clients).some(([id, c]) => id !== adapter.id && (c?.installed ?? []).some((o) => o.file === edit.file && o.kind === edit.kind));
    if (recorded) return 'another client still uses it';
    // A client whose record was lost can still be seen by its own entries (a hook or server of its own in its own file).
    const seen = sharers.find((o) => statusOf(o, env).installed.some((i) => !(i.edit.file === edit.file && i.edit.kind === edit.kind)));
    return seen ? `${seen.id} still has GuardStack entries of its own, so it may use it` : null;
  }
  if (sharers.length === 0) return null;
  return check.kind === 'missing'
    ? `ownership by ${sharers.map((o) => o.id).join(', ')} cannot be established because .guardian/integrations.json is missing; the shared block was left in place. Delete the lines between its BEGIN/END GUARDSTACK AI markers by hand, or run setup again for each client to rebuild the record`
    : `ownership by ${sharers.map((o) => o.id).join(', ')} cannot be established because .guardian/integrations.json is not valid (${check.problem}); the shared block was left in place. Repair that file, or delete the block by hand`;
}

// Works from the known locations, not from the state, so a repository whose .guardian directory was deleted can still be cleaned up:
// an entry is removed when it is exactly what GuardStack writes (see config-files.ts), whatever the record says. What the record is
// needed for (is another client using a shared block) defaults to the safe answer when it is unavailable. The record is never used to
// decide that a whole file may be deleted: only exact entries go, and a file left empty (or with only a version field) is kept.
export function previewRemoval(adapter: ClientAdapter, env: Env): RemovalItem[] {
  const check = inspectState(env.root);
  return adapter.candidates(env).map((edit): RemovalItem => {
    try {
      const current = readConfig(edit.file);
      if (current === null || !edit.isInstalled(current)) {
        const doubt = current === null ? null : edit.uncertain(current);
        return doubt ? { edit, action: 'refused', problem: doubt, deleteFile: false, before: current, next: null } : { edit, action: 'absent', deleteFile: false, before: current, next: null };
      }
      const shared = usedByOthers(adapter, edit, env, check);
      if (shared) return { edit, action: 'kept-shared', problem: shared, deleteFile: false, before: current, next: null };
      const result = edit.remove(current);
      if (!result.ok) return { edit, action: 'refused', problem: result.problem, deleteFile: false, before: current, next: null };
      const doubt = edit.uncertain(current);
      return { edit, action: 'remove', ...(doubt ? { problem: `${doubt}; that entry stays` } : {}), deleteFile: false, ...(isTrivial(result.text) ? { preserved: preservedNote(edit.file) } : {}), before: current, next: result.text };
    } catch (error) {
      return { edit, action: 'refused', problem: error instanceof Error ? error.message : String(error), deleteFile: false, before: null, next: null };
    }
  });
}

export type RemovalResult = { done: RemovalItem[]; failed: { item: RemovalItem; problem: string } | null; stateProblem?: string; blocked?: string };

// Same coordination as applySetup. Removal has one more reason to decide under the lock: whether a shared block may go depends on whether
// another client still uses it, and that answer changes while concurrent removals finish. Two clients removed at the same time must not both
// see the other as "still there" (the block would be orphaned), and one must never remove a block the other still needs.
export function applyRemoval(adapter: ClientAdapter, env: Env, items: RemovalItem[], hooks: EngineHooks = {}): RemovalResult {
  const files = items.filter((i) => i.action === 'remove' || i.action === 'kept-shared').map((i) => i.edit.file);
  let locks: ReturnType<typeof lockClientFiles>;
  try {
    locks = lockClientFiles(lockEnvOf(env), files, hooks.fileLock);
  } catch (error) {
    if (error instanceof InputError) return { done: [], failed: null, blocked: notWritten(error.message) };
    throw error;
  }
  try {
    hooks.afterLocked?.();
    return applyRemovalLocked(adapter, env, items);
  } finally {
    locks.release();
  }
}

// The plan is made again from what is on disk and in the record NOW. For an entry whose file still holds what the confirmed preview showed,
// the new decision applies (so a shared block that the other client no longer uses is removed, and one it started using is kept). A file
// that differs from the preview is refused when the entry is still there (a change by the user or another tool is never overwritten) and
// skipped when the entry is already gone (another GuardStack operation removed it).
function replanRemoval(adapter: ClientAdapter, env: Env, items: RemovalItem[]): { plan: RemovalItem[]; refused: { item: RemovalItem; problem: string } | null } {
  const fresh = previewRemoval(adapter, env);
  const plan: RemovalItem[] = [];
  for (const item of items) {
    if (item.action !== 'remove' && item.action !== 'kept-shared') continue;
    const now = fresh.find((f) => f.edit.file === item.edit.file && f.edit.kind === item.edit.kind);
    if (!now) continue;
    if (now.before === item.before) {
      if (now.action === 'remove') plan.push(now);
      continue;
    }
    // The file is not what the confirmed preview showed. Only an entry that was ours to remove matters from here on.
    if (item.action !== 'remove' || now.action === 'kept-shared') continue;
    // The shared block is gone because another GuardStack removal (of a client that shares it) already took it out: nothing left to do.
    // For any other file an entry that vanished together with a change of the file is somebody else's edit, and is refused.
    if (now.action === 'absent' && sharingAdapters(adapter, item.edit, env).length > 0) continue;
    return { plan, refused: { item, problem: problemOf(new ConfigChangedError(item.edit.file), `guardian integrations remove ${adapter.id}`) } };
  }
  return { plan, refused: null };
}

function applyRemovalLocked(adapter: ClientAdapter, env: Env, original: RemovalItem[]): RemovalResult {
  const done: RemovalItem[] = [];
  const replanned = replanRemoval(adapter, env, original);
  if (replanned.refused) return { done, failed: replanned.refused };
  const items = replanned.plan;
  for (const item of items) {
    if (item.action !== 'remove' || item.next === null || item.before === null) continue;
    try {
      // Uninstall only ever rewrites the file without GuardStack's exact entry (a backup, the changed-since-preview check and the shared-file
      // rules all apply as before). It never deletes the file, whatever item.deleteFile says and whatever the record claims.
      writeConfig(item.edit.file, item.edit.anchor, item.next, item.edit.scope === 'user', item.before);
      done.push(item);
    } catch (error) {
      return { done, failed: { item, problem: problemOf(error, `guardian integrations remove ${adapter.id}`) } };
    }
  }
  // Only a record that can be read is edited; a missing or invalid one is left exactly as it is. A change made by another command meanwhile
  // is kept: the client's entry is removed from the newest state, or the update is refused (never overwritten).
  const saved = updateState(env.root, (state) => void delete state.clients[adapter.id]);
  return { done, failed: null, ...(!saved.ok && saved.kind === 'conflict' ? { stateProblem: saved.problem } : {}) };
}

export type ClientStatus = {
  installed: { edit: Edit; launcher: string | null; launcherMissing: boolean }[];
  problems: string[];
};

export function statusOf(adapter: ClientAdapter, env: Env): ClientStatus {
  const installed: ClientStatus['installed'] = [];
  const problems: string[] = [];
  for (const edit of adapter.candidates(env)) {
    try {
      const current = readConfig(edit.file);
      const doubt = current === null ? null : edit.uncertain(current);
      if (doubt) problems.push(`${edit.file}: ${doubt}`);
      if (current === null || !edit.isInstalled(current)) continue;
      const launcher = edit.recordedLauncher(current);
      const launcherMissing = launcher !== null && !env.exists(launcher);
      if (launcherMissing) problems.push(`${edit.file} points to ${launcher}, which no longer exists; run setup again`);
      installed.push({ edit, launcher, launcherMissing });
    } catch (error) {
      problems.push(`${edit.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { installed, problems };
}

export const relativeTo = (root: string, file: string): string => {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
};
