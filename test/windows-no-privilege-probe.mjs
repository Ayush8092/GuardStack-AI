// Child process of test/windows-no-privilege.ts. Plain ESM JavaScript with no imports from the repository, so it starts fast and needs no loader.
//
// It is started by a PowerShell process that has just disabled SeBackupPrivilege and SeRestorePrivilege in ITS OWN token and verified that; this process inherits
// that token. It does not trust that: it asks Windows for its own privileges again (whoami.exe is a child of THIS process, so it reports a copy of this token) and
// only when both privileges are disabled (or not held at all) does it try the file creation. If the state cannot be established it does NOT probe: it reports why and
// exits with a non-zero code. It never runs the probe with privileges it could not show to be disabled.
//
// What it probes: fs.writeFileSync() and fs.readdirSync() on the directory in GUARDIAN_PROBE_DIR (a directory whose DACL denies the current user). A file that
// does get created is removed and the removal is verified and reported. The result is one ASCII JSON line, "GUARDIAN_NOPRIV_RESULT {...}", written synchronously.
//
// Exit codes: 0 probe ran, privileges verified disabled, write denied with EACCES/EPERM; 2 bad usage; 3 privileges not shown to be disabled (no probe run);
// 4 the write SUCCEEDED; 5 the write failed with another code; 6 not Windows (no probe run).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RESULT_PREFIX = 'GUARDIAN_NOPRIV_RESULT ';
export const WATCHED = ['SeBackupPrivilege', 'SeRestorePrivilege'];

// `whoami /priv /fo csv /nh` -> { check, rows, tokenRowsSeen }. check === 'ok' only when whoami worked, at least one privilege row was read (every token has some,
// so zero rows means the output was not understood) and each watched privilege is "Disabled" (or, unless requirePresent is set, not listed because it is not held). Anything else, including a state in
// another language and a row of a watched privilege that cannot be read, is NOT ok: the gate fails closed.
export const evaluatePrivilegeRows = (whoamiOk, stdout, requirePresent = false) => {
  if (!whoamiOk) return { check: 'whoami /priv failed: the privilege state cannot be established', rows: [], tokenRowsSeen: 0 };
  const all = [];
  const malformed = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = /^"(Se\w+Privilege)","[^"]*","([^"]*)"\s*$/.exec(line);
    if (m) all.push({ name: m[1], state: m[2] });
    // A line that names a watched privilege but is not a well-formed row must not be skipped: skipping it would read as "not held", which passes.
    else for (const name of WATCHED) if (line.includes(name)) malformed.push(name);
  }
  if (all.length === 0) return { check: 'no privilege rows could be read from whoami /priv: the privilege state cannot be established', rows: [], tokenRowsSeen: 0 };
  const rows = all.filter((r) => WATCHED.includes(r.name));
  const problems = [];
  for (const name of new Set(malformed)) problems.push(`${name} has a row that cannot be read (malformed whoami /priv output)`);
  // requirePresent: a watched privilege that is not listed at all is not accepted either (the caller wants proof that it was held AND is now disabled).
  if (requirePresent) for (const name of WATCHED) if (!rows.some((r) => r.name === name)) problems.push(`${name} is not present in the token (it must be present and disabled)`);
  for (const r of rows) {
    if (/^enabled$/i.test(r.state)) problems.push(`${r.name} is ENABLED`);
    else if (!/^disabled$/i.test(r.state)) problems.push(`${r.name} has the unrecognized state "${r.state}"`);
  }
  return { check: problems.length === 0 ? 'ok' : problems.join('; '), rows, tokenRowsSeen: all.length };
};

// Asks Windows for THIS process's privileges (whoami.exe is a child of this process, so it reports a copy of this token) and judges them with evaluatePrivilegeRows.
export const readPrivilegeGate = (requirePresent = false) => {
  const whoami = path.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', 'whoami.exe');
  const r = spawnSync(whoami, ['/priv', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return evaluatePrivilegeRows(!r.error && r.status === 0, r.stdout ?? '', requirePresent);
};

const failure = (e) => ({ outcome: 'FAILED', code: e && e.code, errno: e && e.errno, syscall: e && e.syscall });

export const main = () => {
  const report = { node: process.version, platform: process.platform, pid: process.pid, tokenRowsSeen: 0, privileges: [], privilegeCheck: 'not run', write: null, list: null, leftover: 'none' };
  const emit = (code) => {
    fs.writeSync(1, `${RESULT_PREFIX}${JSON.stringify(report)}\n`);
    process.exitCode = code;
  };
  const dir = process.env.GUARDIAN_PROBE_DIR;
  if (!dir) {
    report.privilegeCheck = 'usage: GUARDIAN_PROBE_DIR is not set';
    return emit(2);
  }
  if (process.platform !== 'win32') {
    report.privilegeCheck = 'not Windows: the privilege state cannot be established';
    return emit(6);
  }
  const gate = readPrivilegeGate();
  report.tokenRowsSeen = gate.tokenRowsSeen;
  report.privileges = gate.rows;
  report.privilegeCheck = gate.check;
  if (gate.check !== 'ok') return emit(3);

  const file = path.join(dir, `acl-nopriv-probe-${process.pid}.tmp`);
  try {
    fs.writeFileSync(file, 'x');
    report.write = { outcome: 'SUCCEEDED' };
  } catch (e) {
    report.write = failure(e);
  }
  // A file that exists now must go, and its removal must be verified (ENOENT), whatever the outcome above says.
  try {
    fs.lstatSync(file);
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // verified below
    }
    try {
      fs.lstatSync(file);
      report.leftover = `STILL PRESENT: ${file}`;
    } catch (e) {
      report.leftover = e && e.code === 'ENOENT' ? 'removed' : `UNKNOWN (${e && e.code}): ${file}`;
    }
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) report.leftover = `UNKNOWN (${e && e.code}): ${file}`;
  }
  try {
    fs.readdirSync(dir);
    report.list = { outcome: 'SUCCEEDED' };
  } catch (e) {
    report.list = failure(e);
  }
  if (report.write.outcome === 'SUCCEEDED') return emit(4);
  return emit(report.write.code === 'EACCES' || report.write.code === 'EPERM' ? 0 : 5);
};

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
