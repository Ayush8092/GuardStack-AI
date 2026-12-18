import path from 'node:path';
import { privilegeChanges, runScriptWithoutBackupPrivileges, tsxImportSpecifier, type IsolatedRun } from './windows-no-privilege.js';

// Runs the SQLite fallback scenario (test/windows-sqlite-fallback-child.mjs) in a child with SeBackupPrivilege and SeRestorePrivilege disabled, through the ONE
// isolation mechanism of test/windows-no-privilege.ts, and judges what came back. evaluateSqliteRun() is pure and unit-tested on every platform; whether the
// scenario really behaves so is observed only by test/cache-state-dir-windows-acl.test.ts, on Windows.

export const SQLITE_PREFIX = 'GUARDIAN_SQLITE_RESULT ';
export const CACHE_FILE_NAMES = ['cache.db', 'cache.db-wal', 'cache.db-shm', 'cache.db-journal'] as const;
const WATCHED = ['SeBackupPrivilege', 'SeRestorePrivilege'] as const;
const DENIED_CODES = ['EACCES', 'EPERM'];
export const CHILD_SCRIPT = path.join(import.meta.dirname, 'windows-sqlite-fallback-child.mjs');
export const CHILD_TIMEOUT_MS = 150_000;

type Op = { outcome: 'SUCCEEDED' | 'FAILED'; code?: string; errno?: number; syscall?: string };
export type SqliteReport = {
  node: string;
  platform: string;
  tokenRowsSeen: number;
  privileges: Array<{ name: string; state: string }>;
  privilegeCheck: string;
  write: Op | null;
  list: Op | null;
  probeLeftover: string;
  openDb: { databaseListFile: string; memoryProperty: boolean; selectOne: number } | null;
  files: Record<string, string> | null;
  error: string | null;
};
export type SqliteRun = IsolatedRun & { report: SqliteReport | null };

// Field-by-field validation of what evaluateSqliteRun() reads. A field that is MISSING gets its documented default (a child that stopped early has not observed it); a
// field that is PRESENT with a wrong type, an unknown value or an unexpected shape makes the whole result untrustworthy. Nothing is repaired or coerced.
const INVALID: unique symbol = Symbol('invalid');
type Checked<T> = T | typeof INVALID;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const checkText = (v: unknown, fallback: string): Checked<string> => (v === undefined ? fallback : typeof v === 'string' ? v : INVALID);
const checkCount = (v: unknown, fallback: number): Checked<number> => (v === undefined ? fallback : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : INVALID);
const checkNullable = <T>(v: unknown, check: (x: unknown) => Checked<T>): Checked<T | null> => (v === undefined || v === null ? null : check(v));

// One entry of `whoami /priv` as the child's gate reports it: a privilege name (Se...Privilege) and a state text. Which states are acceptable is judged by evaluateSqliteRun().
const checkPrivileges = (v: unknown): Checked<SqliteReport['privileges']> => {
  if (!Array.isArray(v)) return INVALID;
  const out: SqliteReport['privileges'] = [];
  for (const e of v as unknown[]) {
    if (!isRecord(e) || typeof e.name !== 'string' || !/^Se\w+Privilege$/.test(e.name) || typeof e.state !== 'string') return INVALID;
    out.push({ name: e.name, state: e.state });
  }
  return out;
};

const checkOp = (v: unknown): Checked<Op> => {
  if (!isRecord(v) || (v.outcome !== 'SUCCEEDED' && v.outcome !== 'FAILED')) return INVALID;
  const { code, errno, syscall } = v;
  if (code !== undefined && typeof code !== 'string') return INVALID;
  if (errno !== undefined && !(typeof errno === 'number' && Number.isInteger(errno))) return INVALID;
  if (syscall !== undefined && typeof syscall !== 'string') return INVALID;
  return { outcome: v.outcome, ...(code !== undefined ? { code } : {}), ...(errno !== undefined ? { errno } : {}), ...(syscall !== undefined ? { syscall } : {}) };
};

const checkOpenDb = (v: unknown): Checked<NonNullable<SqliteReport['openDb']>> => {
  if (!isRecord(v) || typeof v.databaseListFile !== 'string' || typeof v.memoryProperty !== 'boolean' || typeof v.selectOne !== 'number' || !Number.isFinite(v.selectOne)) return INVALID;
  return { databaseListFile: v.databaseListFile, memoryProperty: v.memoryProperty, selectOne: v.selectOne };
};

// Exactly the four cache file names, each in one of the three states the child can observe: 'exists', 'absent' (ENOENT) or 'unknown (<code>)'.
const FILE_STATE = /^(?:exists|absent|unknown \([^()\r\n]*\))$/;
const checkFiles = (v: unknown): Checked<Record<string, string>> => {
  if (!isRecord(v)) return INVALID;
  const keys = Object.keys(v);
  if (keys.length !== CACHE_FILE_NAMES.length || !CACHE_FILE_NAMES.every((n) => keys.includes(n))) return INVALID;
  const out: Record<string, string> = {};
  for (const n of CACHE_FILE_NAMES) {
    const state = v[n];
    if (typeof state !== 'string' || !FILE_STATE.test(state)) return INVALID;
    out[n] = state;
  }
  return out;
};

// Exactly one result line, valid JSON, and the shape this module reads. Anything else is "no result", never a partial one.
export const parseSqliteResult = (stdout: string): SqliteReport | null => {
  const lines = stdout.split(/\r?\n/).filter((l) => l.startsWith(SQLITE_PREFIX));
  if (lines.length !== 1) return null;
  let v: unknown;
  try {
    v = JSON.parse((lines[0] as string).slice(SQLITE_PREFIX.length));
  } catch {
    return null;
  }
  // privileges and privilegeCheck are what every child report has, even one that stopped at its first step: without them this is not a report of this child.
  if (!isRecord(v) || !Array.isArray(v.privileges) || typeof v.privilegeCheck !== 'string') return null;
  const node = checkText(v.node, '');
  const platform = checkText(v.platform, '');
  const tokenRowsSeen = checkCount(v.tokenRowsSeen, 0);
  const privileges = checkPrivileges(v.privileges);
  const probeLeftover = checkText(v.probeLeftover, 'none');
  const write = checkNullable(v.write, checkOp);
  const list = checkNullable(v.list, checkOp);
  const openDb = checkNullable(v.openDb, checkOpenDb);
  const files = checkNullable(v.files, checkFiles);
  const error = checkNullable(v.error, (x) => (typeof x === 'string' ? x : INVALID));
  if ([node, platform, tokenRowsSeen, privileges, probeLeftover, write, list, openDb, files, error].includes(INVALID as never)) return null;
  return { node, platform, tokenRowsSeen, privileges, privilegeCheck: v.privilegeCheck, write, list, probeLeftover, openDb, files, error } as SqliteReport;
};

// Replaces each given path (and its forward-slash form, any letter case) by a placeholder, so logs and messages carry no machine-specific location.
export const redactPaths = (text: string, paths: string[], placeholder = '<dir>'): string => {
  let out = text;
  for (const p of [...paths].filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const form of new Set([p, p.replaceAll('\\', '/')])) out = out.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), placeholder);
  }
  return out;
};

// Everything that must hold for the run to count as evidence. An empty list is the only success. Every entry says exactly what was not shown, and carries no path.
export const evaluateSqliteRun = (r: SqliteRun): string[] => {
  const p: string[] = [];
  if (r.timedOut) p.push(`the child did not finish within ${CHILD_TIMEOUT_MS / 1000} s and was stopped`);
  else if (r.launchFailure) p.push(`the launcher could not run powershell.exe: ${r.launchFailure}`);
  if (r.adjusterVerified !== true) {
    p.push(`BLOCKER: the PowerShell wrapper did not verify that ${WATCHED.join(' and ')} are disabled in its token (verified=${String(r.adjusterVerified)}); the child's privilege state is not established, so no result is trusted`);
  }
  if (r.parentBefore.length === 0 || r.parentAfter.length === 0) p.push('the privilege state of the parent test runner could not be read before and after the child, so "the parent was not affected" is not shown');
  for (const c of privilegeChanges(r.parentBefore, r.parentAfter)) p.push(`the parent test runner's privileges changed while the child ran: ${c}`);
  const rep = r.report;
  if (rep === null) {
    p.push(`the child produced no (or no single, valid) result line; exit code ${String(r.exitCode)}`);
    return p;
  }
  if (rep.platform !== 'win32') p.push(`the child reports platform ${rep.platform}`);
  if (rep.privilegeCheck !== 'ok' || rep.tokenRowsSeen === 0) p.push(`the child did not confirm that both privileges are disabled or not held: ${rep.privilegeCheck} (privilege rows read: ${rep.tokenRowsSeen})`);
  // The meaning is that of the independent proof (evaluatePrivilegeRows in windows-no-privilege-probe.mjs, and evaluateRun in windows-no-privilege.ts): a watched privilege
  // that is not reported is not held by the token and is accepted; one that IS reported must be Disabled, whatever else it says (Enabled, an unknown or empty state). Every
  // reported row of a watched name is judged, so a second row cannot hide an Enabled one. The child's own gate has already said the same; this is the parent not trusting it.
  for (const row of rep.privileges) if (WATCHED.some((name) => name === row.name) && !/^disabled$/i.test(row.state)) p.push(`${row.name} is "${row.state}" in the child token`);
  // The two assertions of the original test, now judged where the privileges are off.
  if (rep.write === null) p.push('the child did not attempt the write into the denied .guardian');
  else if (rep.write.outcome !== 'FAILED') p.push('writing into the denied .guardian must fail: it SUCCEEDED although both privileges are disabled');
  else if (!DENIED_CODES.includes(rep.write.code ?? '')) p.push(`writing into the denied .guardian must fail with EACCES or EPERM, not ${String(rep.write.code)} (errno ${String(rep.write.errno)})`);
  if (rep.list === null) p.push('the child did not attempt the listing of the denied .guardian');
  else if (rep.list.outcome !== 'FAILED' || !DENIED_CODES.includes(rep.list.code ?? '')) p.push(`listing the denied .guardian must fail with EACCES or EPERM: ${JSON.stringify(rep.list)}`);
  if (rep.probeLeftover !== 'none' && rep.probeLeftover !== 'removed') p.push(`the child's probe file is ${rep.probeLeftover}`);
  if (rep.error) p.push(`openDb threw in the child: ${rep.error}`);
  const db = rep.openDb;
  if (db === null) {
    if (!rep.error && rep.write?.outcome === 'FAILED' && rep.list?.outcome === 'FAILED') p.push('openDb was not observed in the child');
  } else {
    if (db.databaseListFile !== '') p.push('a denied .guardian must give an in-memory cache: PRAGMA database_list reports a database file');
    if (db.memoryProperty !== true) p.push('a denied .guardian must give an in-memory cache: the database object is not an in-memory database');
    if (db.selectOne !== 1) p.push('and the in-memory database must work: SELECT 1 did not return 1');
  }
  if (rep.files === null) {
    if (db !== null) p.push('the cache file names were not checked');
  } else {
    // 'absent' is ENOENT; 'unknown (EACCES|EPERM)' means the denied directory would not even answer a lookup by name, which is not evidence either way and is tolerated
    // HERE only because the parent lists the complete directory after the ACL is back (nothing may be in it): that is the authoritative check. 'exists' and any
    // other uncertainty fail.
    for (const name of CACHE_FILE_NAMES) {
      const state = rep.files[name];
      if (state === 'absent' || (typeof state === 'string' && /^unknown \((EACCES|EPERM)\)$/.test(state))) continue;
      p.push(`${name} must not exist in the denied .guardian: ${String(state)}`);
    }
  }
  if (r.exitCode !== 0) p.push(`the child exited with code ${String(r.exitCode)} (0 = scenario completed as expected)`);
  return p;
};

// Runs the scenario for `root` (the workspace whose .guardian is ACL-denied). GUARDIAN_STATE_HOME of this process is passed on, so the child's machine key directory is
// the one the test prepared.
export const runSqliteFallbackWithoutBackupPrivileges = (root: string): SqliteRun => {
  const run = runScriptWithoutBackupPrivileges({
    script: CHILD_SCRIPT,
    nodeArgs: ['--import', tsxImportSpecifier()],
    env: { GUARDIAN_SQLITE_ROOT: root, ...(process.env.GUARDIAN_STATE_HOME ? { GUARDIAN_STATE_HOME: process.env.GUARDIAN_STATE_HOME } : {}) },
    cwd: path.resolve(import.meta.dirname, '..'),
    timeoutMs: CHILD_TIMEOUT_MS,
  });
  return { ...run, report: parseSqliteResult(run.stdout) };
};
