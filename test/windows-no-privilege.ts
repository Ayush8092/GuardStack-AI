import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parseWhoamiPriv, type Privilege } from './windows-acl-diagnostics.js';

// Runs the file-creation probe in a child whose access token has SeBackupPrivilege and SeRestorePrivilege DISABLED.
//
// Why: Node's fs.writeFileSync() (libuv) opens files with FILE_FLAG_BACKUP_SEMANTICS. When the process holds SeBackupPrivilege or SeRestorePrivilege ENABLED (the
// GitHub Actions runner does: it is the built-in Administrator) Windows skips the DACL check for such an open, so a deny entry for the current user does not stop
// the write. The ACL is still the thing under test, so the probe is run in a process whose token cannot take that shortcut.
//
// How (no dependency, no native addon, no change to the parent):
//   1. This module starts powershell.exe. PowerShell calls AdjustTokenPrivileges on ITS OWN process token (attributes 0 = disabled), reads TokenPrivileges back with
//      GetTokenInformation and prints VERIFIED=True only when both privileges are then not enabled. If it cannot show that, it exits 97 without starting anything.
//   2. PowerShell starts node on test/windows-no-privilege-probe.mjs. A new process gets a COPY of its parent's token, so the child holds the disabled state.
//   3. The child asks Windows for its own privileges again (whoami /priv, a child of the child) and probes only if both are disabled or not held.
//   4. This module trusts nothing it was not shown: evaluateRun() re-checks every fact the two verifications and the probe reported.
// The parent's token is never adjusted. Its privileges are snapshotted before and after the child ran; any difference fails the run (there is nothing to restore,
// and a difference would mean the isolation assumption is wrong, which must be loud, not repaired silently).

export const PRIVILEGES = ['SeBackupPrivilege', 'SeRestorePrivilege'] as const;
export const RESULT_PREFIX = 'GUARDIAN_NOPRIV_RESULT ';

type Op = { outcome: 'SUCCEEDED' | 'FAILED'; code?: string; errno?: number; syscall?: string };
export type ProbeReport = {
  node: string;
  platform: string;
  pid: number;
  tokenRowsSeen: number;
  privileges: Array<{ name: string; state: string }>;
  privilegeCheck: string;
  write: Op | null;
  list: Op | null;
  leftover: string;
};
export type LaunchResult = {
  launchFailure: string; // non-empty when powershell could not be run at all
  exitCode: number | null;
  adjusterVerified: boolean | null; // from the PowerShell wrapper: null = it never printed a verdict
  adjusterLines: string[];
  report: ProbeReport | null;
  stderr: string;
  parentBefore: Privilege[];
  parentAfter: Privilege[];
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Pure part (unit-tested on every platform)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export const parseProbeResult = (stdout: string): ProbeReport | null => {
  const lines = stdout.split(/\r?\n/).filter((l) => l.startsWith(RESULT_PREFIX));
  if (lines.length !== 1) return null; // none, or more than one: not a result this code can trust
  try {
    const value = JSON.parse((lines[0] as string).slice(RESULT_PREFIX.length)) as ProbeReport;
    return typeof value === 'object' && value !== null && Array.isArray(value.privileges) ? value : null;
  } catch {
    return null;
  }
};

export const parseAdjusterOutput = (stdout: string): { verified: boolean | null; lines: string[] } => {
  const lines = stdout.split(/\r?\n/).filter((l) => /^(PRIVILEGE |VERIFIED=|FATAL )/.test(l));
  const verdicts = lines.filter((l) => l.startsWith('VERIFIED='));
  if (verdicts.length !== 1) return { verified: null, lines };
  return { verified: verdicts[0] === 'VERIFIED=True', lines };
};

// Differences between two `whoami /priv` snapshots (name -> state). Empty when identical.
export const privilegeChanges = (before: Privilege[], after: Privilege[]): string[] => {
  const out: string[] = [];
  const b = new Map(before.map((p) => [p.name, p.state]));
  const a = new Map(after.map((p) => [p.name, p.state]));
  for (const [name, state] of b) if (a.get(name) !== state) out.push(`${name}: ${state} -> ${a.get(name) ?? 'not listed'}`);
  for (const [name, state] of a) if (!b.has(name)) out.push(`${name}: not listed -> ${state}`);
  return out;
};

const DENIED_CODES = ['EACCES', 'EPERM'];

// Everything that must hold for the run to count as evidence. An empty list is the only success; each entry says exactly what was not shown.
export const evaluateRun = (r: LaunchResult): string[] => {
  const p: string[] = [];
  if (r.launchFailure) p.push(`the launcher could not run powershell.exe: ${r.launchFailure}`);
  if (r.adjusterVerified !== true) {
    p.push(`BLOCKER: the PowerShell wrapper did not verify that ${PRIVILEGES.join(' and ')} are disabled in its token (verified=${String(r.adjusterVerified)}); the child's privilege state is not established, so no probe result is trusted`);
  }
  if (r.parentBefore.length === 0 || r.parentAfter.length === 0) p.push('the parent privilege state could not be read before and after the child, so "the parent was not affected" is not shown');
  for (const c of privilegeChanges(r.parentBefore, r.parentAfter)) p.push(`the parent test runner's privileges changed while the child ran: ${c}`);
  const rep = r.report;
  if (rep === null) {
    p.push(`the child produced no (or no single) result line; exit code ${String(r.exitCode)}`);
    return p;
  }
  if (rep.platform !== 'win32') p.push(`the child reports platform ${rep.platform}`);
  if (rep.privilegeCheck !== 'ok' || rep.tokenRowsSeen === 0) p.push(`the child did not confirm that both privileges are disabled: ${rep.privilegeCheck} (privilege rows read: ${rep.tokenRowsSeen})`);
  for (const row of rep.privileges) if (!/^disabled$/i.test(row.state)) p.push(`${row.name} is "${row.state}" in the child token`);
  if (rep.write === null) p.push('the child did not attempt the file creation');
  else if (rep.write.outcome !== 'FAILED') p.push('fs.writeFileSync SUCCEEDED in the denied directory although both privileges are disabled: the deny entry is not effective for this token, so the privileges are not the (whole) explanation');
  else if (!DENIED_CODES.includes(rep.write.code ?? '')) p.push(`fs.writeFileSync failed with ${String(rep.write.code)} (errno ${String(rep.write.errno)}), not EACCES or EPERM`);
  if (rep.list === null) p.push('the child did not attempt the directory listing');
  else if (rep.list.outcome !== 'FAILED' || !DENIED_CODES.includes(rep.list.code ?? '')) p.push(`fs.readdirSync was not denied with EACCES or EPERM: ${JSON.stringify(rep.list)}`);
  if (rep.leftover !== 'none') p.push(`probe file left in the directory: ${rep.leftover}`);
  if (r.exitCode !== 0) p.push(`the child exited with code ${String(r.exitCode)} (0 = verified, write denied)`);
  return p;
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Windows part
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const system32 = (name: string): string => path.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', name);
export const PROBE_SCRIPT = path.join(import.meta.dirname, 'windows-no-privilege-probe.mjs');

// C# 5 syntax only (Windows PowerShell 5.1 compiles with csc). Adjusts and verifies the token of the process it runs in, and nothing else.
const CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class GuardianPrivilege {
  [StructLayout(LayoutKind.Sequential)] struct LUID { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential)] struct TOKEN_PRIVILEGES_1 { public uint Count; public LUID Luid; public uint Attributes; }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool LookupPrivilegeValueW(string system, string name, out LUID luid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES_1 tp, int len, IntPtr prev, IntPtr retLen);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr buf, int len, out int ret);

  // 0 = not enabled (disabled, or not held), 1 = enabled, 2 = could not be determined. The state is read from TokenPrivileges, not inferred from any return value.
  static int Query(IntPtr tok, LUID want, out string text) {
    int need;
    GetTokenInformation(tok, 3, IntPtr.Zero, 0, out need);
    if (need <= 0) { text = "TokenPrivileges size query failed win32=" + Marshal.GetLastWin32Error(); return 2; }
    IntPtr buf = Marshal.AllocHGlobal(need);
    try {
      int ret;
      if (!GetTokenInformation(tok, 3, buf, need, out ret)) { text = "TokenPrivileges read failed win32=" + Marshal.GetLastWin32Error(); return 2; }
      int count = Marshal.ReadInt32(buf);
      for (int i = 0; i < count; i++) {
        int off = 4 + i * 12;
        uint low = (uint)Marshal.ReadInt32(buf, off);
        int high = Marshal.ReadInt32(buf, off + 4);
        uint attr = (uint)Marshal.ReadInt32(buf, off + 8);
        if (low == want.Low && high == want.High) {
          bool on = (attr & 2) != 0;
          text = "present=True attributes=0x" + attr.ToString("X") + " enabled=" + on;
          return on ? 1 : 0;
        }
      }
      text = "present=False (not held)";
      return 0;
    } finally { Marshal.FreeHGlobal(buf); }
  }

  public static string DisableAndVerify() {
    string[] names = new string[] { "SeBackupPrivilege", "SeRestorePrivilege" };
    IntPtr tok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0028, out tok)) return "FATAL OpenProcessToken win32=" + Marshal.GetLastWin32Error() + "\\nVERIFIED=False";
    try {
      StringBuilder sb = new StringBuilder();
      bool verified = true;
      foreach (string name in names) {
        LUID luid;
        if (!LookupPrivilegeValueW(null, name, out luid)) { sb.AppendLine("PRIVILEGE " + name + " LookupPrivilegeValue FAILED win32=" + Marshal.GetLastWin32Error()); verified = false; continue; }
        string before; string after;
        int b = Query(tok, luid, out before);
        TOKEN_PRIVILEGES_1 tp = new TOKEN_PRIVILEGES_1();
        tp.Count = 1; tp.Luid = luid; tp.Attributes = 0;
        bool ok = AdjustTokenPrivileges(tok, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
        int err = Marshal.GetLastWin32Error();
        int a = Query(tok, luid, out after);
        // The verdict comes from the token read-back (a), never from the return value of AdjustTokenPrivileges (it is TRUE even when the privilege is not held).
        if (a != 0) verified = false;
        sb.AppendLine("PRIVILEGE " + name + " before: " + before + " (code " + b + ") | AdjustTokenPrivileges returned " + ok + ", last error " + err + " | after: " + after + " (code " + a + ")");
      }
      sb.AppendLine("VERIFIED=" + verified);
      return sb.ToString();
    } finally { CloseHandle(tok); }
  }
}
`;

const WRAPPER = [
  "$ErrorActionPreference = 'Stop'",
  "$src = @'",
  CSHARP.trim(),
  "'@",
  'Add-Type -TypeDefinition $src',
  '$r = [GuardianPrivilege]::DisableAndVerify()',
  '$r',
  "if ($r -notmatch 'VERIFIED=True') { exit 97 }",
  "$ErrorActionPreference = 'Continue'",
  '$nodeArgs = @(ConvertFrom-Json -InputObject $env:GUARDIAN_PROBE_ARGS)',
  '& $env:GUARDIAN_PROBE_NODE @nodeArgs $env:GUARDIAN_PROBE_SCRIPT',
  'exit $LASTEXITCODE',
].join('\n');

export const snapshotPrivileges = (): Privilege[] => {
  const r = spawnSync(system32('whoami.exe'), ['/priv', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return r.error || r.status !== 0 ? [] : parseWhoamiPriv(r.stdout ?? '');
};

export type IsolatedRun = {
  launchFailure: string; // non-empty when powershell could not be run, or the child timed out
  timedOut: boolean;
  exitCode: number | null;
  adjusterVerified: boolean | null; // from the PowerShell wrapper: null = it never printed a verdict
  adjusterLines: string[];
  stdout: string;
  stderr: string;
  parentBefore: Privilege[];
  parentAfter: Privilege[];
};
export type IsolatedOptions = { script: string; nodeArgs?: string[]; env?: Record<string, string>; cwd?: string; timeoutMs?: number };

// The file URL of the tsx loader, so a child can run TypeScript from src/ the way `node --import tsx --test` does for the tests themselves.
export const tsxImportSpecifier = (): string => {
  try {
    return import.meta.resolve('tsx');
  } catch {
    return 'tsx';
  }
};

// THE mechanism (the only one): runs `node <nodeArgs> <script>` in a child whose token has SeBackupPrivilege and SeRestorePrivilege disabled and verified, bounded by
// a timeout, and snapshots the privileges of this process before and after. This process's token is never adjusted. The caller decides what the child's output means
// and must treat adjusterVerified !== true as "the child's privilege state is not established".
export const runScriptWithoutBackupPrivileges = (o: IsolatedOptions): IsolatedRun => {
  const result: IsolatedRun = { launchFailure: '', timedOut: false, exitCode: null, adjusterVerified: null, adjusterLines: [], stdout: '', stderr: '', parentBefore: [], parentAfter: [] };
  if (process.platform !== 'win32') {
    result.launchFailure = 'not Windows';
    return result;
  }
  result.parentBefore = snapshotPrivileges();
  const env: NodeJS.ProcessEnv = { ...process.env, ...o.env, GUARDIAN_PROBE_NODE: process.execPath, GUARDIAN_PROBE_SCRIPT: o.script, GUARDIAN_PROBE_ARGS: JSON.stringify(o.nodeArgs ?? []) };
  delete env.NODE_TEST_CONTEXT; // the child is not a node:test child
  const run = spawnSync(system32(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WRAPPER, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: o.timeoutMs ?? 180_000, maxBuffer: 4 << 20, env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.error) {
    result.launchFailure = run.error.message.split('\n')[0] as string;
    result.timedOut = (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    // Best effort: spawnSync stops only the PowerShell process; take its children (the node child) with it while the tree can still be found.
    if (result.timedOut && run.pid) spawnSync(system32('taskkill.exe'), ['/PID', String(run.pid), '/T', '/F'], { windowsHide: true, timeout: 30_000 });
  }
  result.parentAfter = snapshotPrivileges();
  result.exitCode = run.status;
  result.stderr = (run.stderr ?? '').trim().slice(0, 4000);
  result.stdout = run.stdout ?? '';
  const adjusted = parseAdjusterOutput(result.stdout);
  result.adjusterVerified = adjusted.verified;
  result.adjusterLines = adjusted.lines;
  return result;
};

// The privilege-isolation PROOF (test/windows-no-privilege-acl.test.ts): runs the file-creation probe against `dir` (a directory whose DACL denies the current user).
export const runProbeWithoutBackupPrivileges = (dir: string): LaunchResult => {
  const run = runScriptWithoutBackupPrivileges({ script: PROBE_SCRIPT, env: { GUARDIAN_PROBE_DIR: dir } });
  return {
    launchFailure: run.launchFailure,
    exitCode: run.exitCode,
    adjusterVerified: run.adjusterVerified,
    adjusterLines: run.adjusterLines,
    report: parseProbeResult(run.stdout),
    stderr: run.stderr.slice(0, 2000),
    parentBefore: run.parentBefore,
    parentAfter: run.parentAfter,
  };
};
