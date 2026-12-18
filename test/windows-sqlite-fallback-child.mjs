// Child process of test/windows-sqlite-fallback.ts: the SQLite fallback scenario of test/cache-state-dir-windows-acl.test.ts, run in a process whose token has
// SeBackupPrivilege and SeRestorePrivilege NOT ENABLED (disabled, or not held at all). It is started by test/windows-no-privilege.ts (PowerShell disables and verifies
// the privileges in its own token; this process inherits that token) with `--import tsx`, so it can load the real production code from src/ exactly as the tests do.
//
// Order, each step a precondition of the next (a failed step reports and stops; nothing after it runs):
//   1. Ask Windows for this process's privileges (whoami /priv, a child of this process) and judge them with readPrivilegeGate() of test/windows-no-privilege-probe.mjs,
//      the SAME gate, with the SAME meaning, as the independent isolation proof (test/windows-no-privilege-acl.test.ts): each of SeBackupPrivilege and SeRestorePrivilege
//      is accepted when it is listed and Disabled, or when it is not listed (not held by this token, so it cannot take the DACL-bypass shortcut). It is rejected when
//      Enabled. Any other state, a failed whoami and output that cannot be read stop here with exit 3: the scenario is never run with privileges that are not shown
//      to be not enabled. (That the PowerShell wrapper verified its own token, VERIFIED=True, and that the parent's token did not change are judged by the parent.)
//   2. The two assertions of the original test, run here where they can mean something: fs.writeFileSync() into the denied .guardian and fs.readdirSync() of it must
//      both FAIL. If either succeeds the ACL is not effective for this token; the probe file is removed and the scenario stops with exit 4 (openDb is not called).
//   3. The REAL openDb() of src/db/client.ts, nothing mocked. What it returned is observed, not assumed: db.memory, PRAGMA database_list and a query.
//   4. The cache file names that must not exist (cache.db and its -wal, -shm, -journal) are looked up one by one. The denied directory cannot be listed from here
//      (that is the point), so the complete listing is checked by the parent after the ACL is back.
//
// The result is one ASCII JSON line, "GUARDIAN_SQLITE_RESULT {...}", written synchronously. It contains no file system path: EVERY text that can reach it (the error
// message, the database file reported by PRAGMA database_list, the privilege check text and states) goes through redactText(), which replaces the known directories and
// then any absolute path it can recognize (drive letter, UNC, file: URL, POSIX), and only then cuts the text. An unexpected failure (the outer catch) is reported the same
// way: it fills the SAME complete report (never a reduced one), so test/windows-sqlite-fallback.ts parses it and says "openDb threw in the child". Exit codes: 0 scenario ran and nothing contradicted the expectation; 2 bad usage; 3 privileges not shown to be disabled or not held;
// 4 the denial assertions failed; 5 openDb threw; 6 not Windows.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPrivilegeGate } from './windows-no-privilege-probe.mjs';

const SQLITE_RESULT_PREFIX = 'GUARDIAN_SQLITE_RESULT ';
const CACHE_FILE_NAMES = ['cache.db', 'cache.db-wal', 'cache.db-shm', 'cache.db-journal'];

// Only values of the right type reach the report (a numeric error code would make the result line invalid for the parent, which validates every field).
const failure = (e) => ({
  outcome: 'FAILED',
  code: e && typeof e.code === 'string' ? e.code : undefined,
  errno: e && typeof e.errno === 'number' ? e.errno : undefined,
  syscall: e && typeof e.syscall === 'string' ? e.syscall : undefined,
});

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const forms = (dir) => [...new Set([dir, dir.replaceAll('\\', '/'), dir.replaceAll('/', '\\')])];

// No path may reach the report. Order matters: the directories this test knows (the workspace, its parent, the key directory) first, each replaced up to where it ends so
// the file name below it stays readable; then the broad locations of this machine (home, temp, working and repository directory) together with everything below them; then
// any absolute path that is still recognizable. The text is cut only AFTER that (a path cut in half could no longer be recognized). Pure: `dirs` can be given.
export const knownDirs = (env = process.env) => {
  const root = env.GUARDIAN_SQLITE_ROOT;
  return {
    specific: [root, root ? path.dirname(root) : undefined, env.GUARDIAN_STATE_HOME].filter(Boolean),
    broad: [os.homedir(), os.tmpdir(), process.cwd(), path.resolve(import.meta.dirname, '..'), env.USERPROFILE, env.HOME, env.TEMP, env.TMP, env.SystemRoot, env.windir].filter(Boolean),
  };
};
export const redactText = (value, dirs = knownDirs()) => {
  let text = String(value);
  for (const dir of [...dirs.specific].sort((a, b) => b.length - a.length)) for (const form of forms(dir)) text = text.replace(new RegExp(escapeRegExp(form), 'gi'), '<dir>');
  for (const dir of [...dirs.broad].sort((a, b) => b.length - a.length)) for (const form of forms(dir)) text = text.replace(new RegExp(`${escapeRegExp(form)}(?:[\\\\/][^\\s'"\`<>|*?)]*)?`, 'gi'), '<path>');
  return text
    .replace(/file:\/\/\/?[^\s'"`<>)]+/gi, '<path>')
    .replace(/(['"`])(?:[A-Za-z]:[\\/]|\\\\[^\\\s'"`]+\\|\/[^\s'"`/]+\/).*?\1/g, '$1<path>$1') // a quoted path, spaces included
    .replace(/\\\\[^\s'"`<>\\)]+\\[^\s'"`<>)]*/g, '<path>') // UNC: \\host\share\...
    .replace(/[A-Za-z]:[\\/][^\s'"`<>|*?)]*/g, '<path>') // drive letter: C:\... or C:/...
    .replace(/(^|[\s'"`(=,])\/[^\s'"`/)]+(?:\/[^\s'"`)]+)+/g, '$1<path>'); // POSIX: /a/b...
};
const hide = (value, dirs) => redactText(value, dirs).slice(0, 300);

export const newReport = () => ({
  node: process.version, platform: process.platform, pid: process.pid, tokenRowsSeen: 0, privileges: [], privilegeCheck: 'not run',
  write: null, list: null, probeLeftover: 'none', openDb: null, files: null, error: null,
});

// What the outer catch does: the failure goes into the SAME report that main() was filling, as its error text, redacted and cut. Whatever main() had observed so far stays.
export const recordCrash = (report, e, dirs) => {
  const message = e && typeof e === 'object' && 'message' in e ? e.message : e;
  report.error = `unexpected failure: ${hide(message, dirs)}`.slice(0, 320);
  return report;
};

const main = async (report, emit) => {
  const root = process.env.GUARDIAN_SQLITE_ROOT;
  if (!root) {
    report.privilegeCheck = 'usage: GUARDIAN_SQLITE_ROOT is not set';
    return emit(2);
  }
  if (process.platform !== 'win32') {
    report.privilegeCheck = 'not Windows: the privilege state cannot be established';
    return emit(6);
  }

  const gate = readPrivilegeGate(); // the shared default: Disabled or not held passes, Enabled or anything unrecognized fails closed
  report.tokenRowsSeen = gate.tokenRowsSeen;
  report.privileges = gate.rows.map((r) => ({ name: r.name, state: redactText(r.state) })); // the state is text from whoami.exe: as untrusted as any other
  report.privilegeCheck = redactText(gate.check);
  if (gate.check !== 'ok') return emit(3);

  const guardian = path.join(root, '.guardian');
  const probe = path.join(guardian, 'probe.tmp');
  try {
    fs.writeFileSync(probe, 'x');
    report.write = { outcome: 'SUCCEEDED' };
  } catch (e) {
    report.write = failure(e);
  }
  try {
    fs.lstatSync(probe);
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // verified below
    }
    try {
      fs.lstatSync(probe);
      report.probeLeftover = 'STILL PRESENT';
    } catch (e) {
      report.probeLeftover = e && e.code === 'ENOENT' ? 'removed' : `UNKNOWN (${e && e.code})`;
    }
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) report.probeLeftover = `UNKNOWN (${e && e.code})`;
  }
  try {
    fs.readdirSync(guardian);
    report.list = { outcome: 'SUCCEEDED' };
  } catch (e) {
    report.list = failure(e);
  }
  const denied = (op) => op.outcome === 'FAILED' && (op.code === 'EACCES' || op.code === 'EPERM');
  if (!denied(report.write) || !denied(report.list)) return emit(4);

  // The real production code. Loaded only now, after the privileges and the denial have been shown.
  const { openDb, closeDb } = await import('../src/db/client.js');
  let db;
  try {
    db = openDb(root);
    const file = db.prepare('PRAGMA database_list').get().file;
    report.openDb = { databaseListFile: hide(file), memoryProperty: db.memory === true, selectOne: db.prepare('SELECT 1 AS one').get().one };
  } catch (e) {
    report.error = hide(e && e.message);
    return emit(5);
  } finally {
    if (db) closeDb(db);
  }
  // lstat of a name needs only traverse access on the directory, which the deny entry leaves alone: ENOENT is a real "does not exist".
  report.files = {};
  for (const name of CACHE_FILE_NAMES) {
    try {
      fs.lstatSync(path.join(guardian, name));
      report.files[name] = 'exists';
    } catch (e) {
      report.files[name] = e && e.code === 'ENOENT' ? 'absent' : `unknown (${e && e.code})`;
    }
  }
  return emit(0);
};

// Runs the scenario once and writes exactly one result line, whatever happens. Not run when this file is imported (the unit tests import redactText and recordCrash).
const run = () => {
  const report = newReport();
  let emitted = false;
  const emit = (code) => {
    process.exitCode = code;
    if (emitted) return;
    emitted = true;
    fs.writeSync(1, `${SQLITE_RESULT_PREFIX}${JSON.stringify(report)}\n`);
  };
  main(report, emit).catch((e) => {
    recordCrash(report, e);
    try {
      emit(5);
    } catch {
      process.exitCode = 5; // the result line itself could not be written: the parent sees no result and fails closed
    }
  });
};

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(path.resolve(process.argv[1]), path.resolve(fileURLToPath(import.meta.url)))) run();
