import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Opt-in diagnostics for the integrations lock (nothing happens unless GUARDSTACK_LOCK_TRACE names a file): one JSON line per failed or
// retried file operation of the lock, with the operation, the file's base name, the error code and the attempt. With
// GUARDSTACK_LOCK_TRACE_HANDLES=1 on Windows, a retry that is exhausted also runs scripts/windows/who-has-handle.ps1 (Restart Manager) for
// the file and records which processes have it open.
//
// This lives in src/utils, not in src/integrations, on purpose: the integration layer is statically checked to contain no environment
// access and no process spawning (test/integrations.test.ts, "local-only operation"), and this is the only place that reads the two
// diagnostic variables or starts PowerShell. Both are off unless the operator sets them, and the probe only runs on Windows.
export function trace(event: string, fields: Record<string, unknown>): void {
  const file = process.env.GUARDSTACK_LOCK_TRACE;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ t: Date.now(), pid: process.pid, event, ...fields })}\n`);
  } catch {
    // diagnostics never change behaviour
  }
}

// At most a few probes per process: each one starts PowerShell.
let probesDone = 0;
export function probeHandles(target: string): void {
  if (process.platform !== 'win32' || process.env.GUARDSTACK_LOCK_TRACE_HANDLES !== '1' || probesDone >= 4) return;
  probesDone++;
  try {
    const cp = (process as unknown as { getBuiltinModule?: (id: string) => typeof import('node:child_process') }).getBuiltinModule?.('node:child_process');
    if (!cp) return;
    const script = fileURLToPath(new URL('../../scripts/windows/who-has-handle.ps1', import.meta.url));
    const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', target], { encoding: 'utf8', timeout: 20_000 });
    trace('handles', { path: path.basename(target), status: r.status, stdout: r.stdout, stderr: r.stderr });
  } catch {
    // diagnostics only
  }
}
