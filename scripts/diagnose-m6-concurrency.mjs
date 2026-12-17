// Diagnostic for the intermittent Windows failure of test/m6-state-lock.test.ts "concurrent processes updating different settings lose no
// update". Runs the same four-process scenario `rounds` times with every child's stdout, stderr, exit code and error CAPTURED (never
// stdio: 'ignore') and with the lock trace on, then prints which exception killed which child and which file operation kept failing.
//
//   node --import tsx scripts/diagnose-m6-concurrency.mjs [rounds=20]
//   (Windows PowerShell)  $env:GUARDSTACK_LOCK_TRACE_HANDLES='1'; node --import tsx scripts/diagnose-m6-concurrency.mjs 20
//
// With GUARDSTACK_LOCK_TRACE_HANDLES=1 on Windows an exhausted retry also records which processes have the file open
// (scripts/windows/who-has-handle.ps1). The full report is written to diagnose-m6-report.json in the current directory.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const rounds = Number(process.argv[2] ?? 20);
const ids = ['claude-code', 'cursor', 'copilot', 'codex'];
const stateUrl = new URL('../src/integrations/state.ts', import.meta.url).href;
const { saveState, defaultState, loadState } = await import(stateUrl);

const script = (root) => `
  const { updateState } = await import(${JSON.stringify(stateUrl)});
  const id = process.argv[1];
  try {
    for (let i = 0; i < 15; i++) {
      const r = updateState(${JSON.stringify(root)}, (s) => { s.clients[id] = { enabled: true, mode: 'manual', installed: [] }; }, { maxAttempts: 50 });
      if (!r.ok) { console.error(r.problem); process.exit(2); }
    }
  } catch (e) {
    console.error('CHILD_ERROR ' + JSON.stringify({ name: e && e.name, code: e && e.code, message: e && e.message, stack: e && e.stack }));
    process.exit(1);
  }`;

const run = (root, id, traceFile) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script(root), id], {
    env: { ...process.env, GUARDSTACK_LOCK_TRACE: traceFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('exit', (code, signal) => {
    const line = stderr.split('\n').find((l) => l.startsWith('CHILD_ERROR '));
    resolve({ id, pid: child.pid, code, signal, stdout, stderr, error: line ? JSON.parse(line.slice('CHILD_ERROR '.length)) : null });
  });
});

const report = [];
const tally = new Map();
let failedRounds = 0;
for (let round = 1; round <= rounds; round++) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-diag-')));
  const traceFile = path.join(root, 'lock-trace.jsonl');
  saveState(root, defaultState());
  const children = await Promise.all(ids.map((id) => run(root, id, traceFile)));
  const trace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const final = loadState(root);
  const missing = final?.ok ? ids.filter((id) => !(id in final.state.clients)) : ids;
  const ok = children.every((c) => c.code === 0) && missing.length === 0;
  if (!ok) failedRounds++;
  for (const e of trace) {
    const target = String(e.what ?? '').split('|')[1] ?? '';
    const role = target.includes('.reclaim') ? 'claim' : target.includes('.new-') ? 'temp' : target.includes('.gone-') ? 'graveyard' : target.includes('integrations.lock') ? 'lock' : target ? 'other' : '';
    const key = `${e.event} ${String(e.what ?? '').split('|')[0]} ${role} ${e.syscall ?? ''} ${e.code ?? ''}`.replace(/\s+/g, ' ').trim();
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  report.push({ round, ok, missing, children: children.map(({ id, pid, code, signal, error, stdout, stderr }) => ({ id, pid, code, signal, error, stdout, stderr })), trace });
  console.log(`round ${round}/${rounds}: ${ok ? 'ok' : 'FAILED'} exit codes ${JSON.stringify(children.map((c) => c.code))}`);
  for (const c of children.filter((c) => c.code !== 0)) {
    console.log(`  child ${c.id} (pid ${c.pid}) exit=${c.code} signal=${c.signal}`);
    console.log(`    error: ${c.error ? `${c.error.name} ${c.error.code ?? ''} ${c.error.message}` : '(none printed)'}`);
    if (c.error?.stack) console.log(c.error.stack.split('\n').slice(0, 8).map((l) => `      ${l}`).join('\n'));
    if (c.stderr.trim() && !c.error) console.log(`    stderr: ${c.stderr.trim().slice(-800)}`);
    if (c.stdout.trim()) console.log(`    stdout: ${c.stdout.trim().slice(-800)}`);
  }
  for (const e of trace.filter((t) => t.event === 'exhausted' || t.event === 'handles' || t.event === 'release-failed' || t.event === 'claim-cleanup-failed')) console.log(`  trace: ${JSON.stringify(e)}`);
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\n${rounds} rounds, ${failedRounds} failed. Platform ${process.platform}, Node ${process.version}.`);
console.log('Trace events (event / operation / code: count):');
for (const [k, n] of [...tally].sort()) console.log(`  ${k}: ${n}`);
fs.writeFileSync('diagnose-m6-report.json', JSON.stringify({ platform: process.platform, node: process.version, rounds, failedRounds, report }, null, 2));
console.log('Full report: diagnose-m6-report.json');
process.exitCode = failedRounds === 0 ? 0 : 1;
