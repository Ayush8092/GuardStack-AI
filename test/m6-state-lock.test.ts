import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { acquireLock, LOCK_DIR, LockTimeoutError, ownerStatus, lockIsHeldHere, processStartKey, readLockOwner, withLock, type LockOptions, type ReleaseOutcome } from '../src/integrations/lock.js';
import { createFileByHardLink, UnsafeFileError } from '../src/core/security/safe-file.js';
import { resetCleanupWarnings } from '../src/utils/cleanup-warnings.js';
import { defaultState, loadState, saveState, updateState } from '../src/integrations/state.js';

// Cross-process state lock (src/integrations/lock.ts). Staleness is driven by injected clocks and liveness checks so no test sleeps for
// real; the last test starts real child processes.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-lock-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// LOCK WARNINGS. Two tests below make EVERY rename fail with a synthetic EBUSY/EPERM (`transient()` has no syscall or errno, unlike a real
// fs error) to prove that an unsuccessful cleanup is reported and never treated as a release. The default reporter is a process warning, so
// those tests call it for real. `expectLockWarnings` runs such a step with process.emitWarning intercepted for the GUARDSTACK_LOCK_* codes
// only: the expected warnings are collected and asserted on instead of leaking to stderr, where they are indistinguishable from a real
// cleanup failure. Every OTHER lock warning in this file is unexpected, and the `after` guard below fails the file on it.
type LockWarning = { code: string; message: string };
const unexpectedLockWarnings: LockWarning[] = [];
const noteUnexpected = (w: Error & { code?: string }): void => {
  // Every GuardStack cleanup warning is unexpected unless a test collected it on purpose (lock, safe-file and suppression notices alike).
  if (w.code?.startsWith('GUARDSTACK_')) unexpectedLockWarnings.push({ code: w.code, message: w.message });
};
process.on('warning', noteUnexpected);
after(async () => {
  await new Promise((r) => setImmediate(r));
  process.off('warning', noteUnexpected);
  assert.deepEqual(unexpectedLockWarnings, [], 'no lock cleanup warning may occur outside the tests that provoke one on purpose');
});
function expectLockWarnings(step: () => void): LockWarning[] {
  const seen: LockWarning[] = [];
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const code = (rest[0] as { code?: string } | undefined)?.code ?? (warning as { code?: string }).code;
    if (typeof code === 'string' && code.startsWith('GUARDSTACK_LOCK_')) {
      seen.push({ code, message: String(warning) });
      return;
    }
    return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    step();
  } finally {
    process.emitWarning = original;
  }
  return seen;
}

const writeOwner = (dir: string, owner: Record<string, unknown>): void => {
  fs.mkdirSync(path.join(dir, LOCK_DIR));
  fs.writeFileSync(path.join(dir, LOCK_DIR, 'owner.json'), JSON.stringify(owner));
};

test('a lock is exclusive: a second acquire from another holder times out and writes nothing', () => {
  const dir = tmp();
  // A live lock owned by another process on this host (our parent process is alive by definition).
  writeOwner(dir, { pid: process.ppid, host: os.hostname(), token: 'other', createdAt: Date.now() });
  let t = 0;
  assert.throws(() => acquireLock(dir, { timeoutMs: 100, now: () => (t += 40), sleep: () => undefined }), LockTimeoutError);
  assert.ok(fs.existsSync(path.join(dir, LOCK_DIR)), 'a live lock is never removed');
});

test('release removes the lock; withLock releases when the callback throws', () => {
  const dir = tmp();
  const lock = acquireLock(dir);
  assert.ok(fs.existsSync(path.join(dir, LOCK_DIR)));
  lock.release();
  lock.release(); // idempotent
  assert.equal(fs.existsSync(path.join(dir, LOCK_DIR)), false);
  assert.throws(() => withLock(dir, () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(path.join(dir, LOCK_DIR)), false);
  assert.equal(lockIsHeldHere(dir), false);
});

test('a lock whose owner process is gone is stale and is taken over', () => {
  const dir = tmp();
  writeOwner(dir, { pid: 999999, host: os.hostname(), token: 'dead', createdAt: Date.now() });
  const lock = acquireLock(dir, { isAlive: () => false });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid);
  lock.release();
});

test('a lock is never reclaimed because of its age: remote host, live owner, incomplete or unreadable owner all stay locked', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const old = new Date(Date.now() - 3_600_000);
  const attempt = (): unknown => {
    let t = 0;
    try {
      acquireLock(dir, { timeoutMs: 60, now: () => (t += 20), sleep: () => undefined, isAlive: () => false });
      return null;
    } catch (error) {
      return error;
    }
  };
  const reset = (): void => fs.rmSync(lockPath, { recursive: true, force: true });

  // another host, an hour old: its processes cannot be checked from here
  writeOwner(dir, { pid: 1, host: 'some-other-host', token: 'remote', createdAt: Date.now() - 3_600_000 });
  fs.utimesSync(lockPath, old, old);
  const remote = attempt();
  assert.ok(remote instanceof LockTimeoutError, 'an old remote lock is respected');
  assert.match((remote as Error).message, /some-other-host/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).token, 'remote');
  reset();

  // this host, owner alive, lock an hour old (a stalled process is still a live writer)
  writeOwner(dir, { pid: process.pid, host: os.hostname(), token: 'stalled', createdAt: Date.now() - 3_600_000 });
  fs.utimesSync(lockPath, old, old);
  assert.ok(withAlive(dir, true) instanceof LockTimeoutError, 'an old lock with a live owner is respected');
  assert.equal(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).token, 'stalled');
  reset();

  // owner file not JSON / missing fields / missing altogether, directory an hour old
  for (const content of ['not json', '{}', JSON.stringify({ pid: 'x', host: 5 }), JSON.stringify({ pid: 12, host: os.hostname(), token: 'only-three', })]) {
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, 'owner.json'), content);
    fs.utimesSync(lockPath, old, old);
    assert.ok(attempt() instanceof LockTimeoutError, `an incomplete owner record is never judged by age: ${content}`);
    assert.ok(fs.existsSync(lockPath));
    reset();
  }
  fs.mkdirSync(lockPath);
  fs.utimesSync(lockPath, old, old);
  const empty = attempt();
  assert.ok(empty instanceof LockTimeoutError, 'an empty lock directory is never judged by age');
  assert.match((empty as Error).message, /no readable owner record/);
  assert.ok(fs.existsSync(lockPath));
  reset();
});

const withAlive = (dir: string, alive: boolean, extra: Partial<Parameters<typeof acquireLock>[1]> = {}): unknown => {
  let t = 0;
  try {
    acquireLock(dir, { timeoutMs: 60, now: () => (t += 20), sleep: () => undefined, isAlive: () => alive, ...extra });
    return null;
  } catch (error) {
    return error;
  }
};

test('pid reuse: an alive pid is reclaimed only when its recorded start key proves it is a different process', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const owned = (startKey?: string): void => {
    fs.rmSync(lockPath, { recursive: true, force: true });
    writeOwner(dir, { pid: 4242, host: os.hostname(), token: 'old-owner', createdAt: Date.now() - 3_600_000, ...(startKey ? { startKey } : {}) });
  };
  owned('boot:100');
  assert.ok(withAlive(dir, true, { startKeyOf: () => 'boot:100' }) instanceof LockTimeoutError, 'same start key: the same live process');
  owned('boot:100');
  assert.ok(withAlive(dir, true, { startKeyOf: () => null }) instanceof LockTimeoutError, 'start key unreadable now: cannot tell, so it is treated as alive');
  owned();
  assert.ok(withAlive(dir, true, { startKeyOf: () => 'boot:999' }) instanceof LockTimeoutError, 'no start key recorded (older record or non-Linux): treated as alive');
  owned('boot:100');
  const lock = acquireLock(dir, { isAlive: () => true, startKeyOf: (pid) => (pid === 4242 ? 'boot:999' : 'boot:1') });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid, 'different start key: the pid was reused, the lock is stale');
  lock.release();
});

test('the recorded owner carries a start key on Linux, and processStartKey is null for a pid that does not exist', () => {
  assert.equal(processStartKey(2 ** 22 + 12345), null);
  if (process.platform === 'linux') {
    const a = processStartKey(process.pid);
    assert.ok(a && /:\d+$/.test(a), String(a));
    assert.equal(processStartKey(process.pid), a, 'stable for one process');
    const dir = tmp();
    const lock = acquireLock(dir);
    assert.equal(readLockOwner(lock.path)?.startKey, a);
    lock.release();
  }
});

test('a lock never exists without a complete owner record, and no temporary file is left behind', () => {
  const dir = tmp();
  const lock = acquireLock(dir);
  assert.ok(fs.statSync(lock.path).isFile(), 'the lock is a regular file, not a directory that has to be renamed to be removed');
  const record = readLockOwner(lock.path);
  assert.deepEqual([typeof record.pid, typeof record.host, typeof record.token, typeof record.createdAt], ['number', 'string', 'string', 'number']);
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('recovery: a crashed reclaimer (dead owner of the reclaim claim) does not block recovery, a live one does', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  const gone = { pid: 999999, host: os.hostname(), token: 'gone', createdAt: Date.now() - 3_600_000 };
  writeOwner(dir, gone);
  fs.mkdirSync(claim);
  fs.writeFileSync(path.join(claim, 'owner.json'), JSON.stringify({ pid: process.ppid, host: os.hostname(), token: 'busy-reclaimer', createdAt: Date.now() }));
  assert.ok(withAlive(dir, false, { isAlive: (pid) => pid === process.ppid }) instanceof LockTimeoutError, 'a reclaimer that is alive keeps the stale lock in place for now');
  assert.ok(fs.existsSync(lockPath));
  fs.writeFileSync(path.join(claim, 'owner.json'), JSON.stringify({ pid: 999998, host: os.hostname(), token: 'dead-reclaimer', createdAt: Date.now() }));
  const lock = acquireLock(dir, { isAlive: () => false });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid);
  assert.equal(fs.existsSync(claim), false, 'the dead reclaimer claim was cleared and ours released');
  lock.release();
});

test('recovery re-checks under the claim: a lock replaced by a live owner after it was judged stale is not removed', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  writeOwner(dir, { pid: 999999, host: os.hostname(), token: 'stale-one', createdAt: Date.now() - 3_600_000 });
  let calls = 0;
  const flipping = (pid: number): boolean => {
    calls++;
    // First liveness question (judgement): the owner is dead. Between that and the re-check the lock is replaced by a live process.
    if (calls === 1) {
      fs.rmSync(lockPath, { recursive: true, force: true });
      writeOwner(dir, { pid: process.ppid, host: os.hostname(), token: 'live-replacement', createdAt: Date.now() });
      return false;
    }
    return pid === process.ppid;
  };
  assert.ok(withAlive(dir, false, { isAlive: flipping }) instanceof LockTimeoutError);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).token, 'live-replacement');
});

test('temporary directories left by crashed writers are swept; a live writer temporary directory is not', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const deadTemp = `${lockPath}.new-999999-deadbeef`;
  const liveTemp = `${lockPath}.new-${process.ppid}-cafebabe`;
  fs.mkdirSync(deadTemp);
  fs.writeFileSync(path.join(deadTemp, 'owner.json'), JSON.stringify({ pid: 999999, host: os.hostname(), token: 'd', createdAt: Date.now() }));
  fs.mkdirSync(liveTemp);
  fs.writeFileSync(path.join(liveTemp, 'owner.json'), JSON.stringify({ pid: process.ppid, host: os.hostname(), token: 'l', createdAt: Date.now() }));
  writeOwner(dir, { pid: process.ppid, host: os.hostname(), token: 'busy', createdAt: Date.now() });
  assert.ok(withAlive(dir, true, { isAlive: (pid) => pid === process.ppid }) instanceof LockTimeoutError);
  assert.equal(fs.existsSync(deadTemp), false);
  assert.equal(fs.existsSync(liveTemp), true);
});

// Real processes: recovery of one stale lock by several contenders at once must leave exactly one holder at a time.
test('concurrent recovery of a stale lock by several real processes keeps mutual exclusion', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, LOCK_DIR));
  fs.writeFileSync(path.join(dir, LOCK_DIR, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 77, host: os.hostname(), token: 'crashed', createdAt: Date.now() - 3_600_000 }));
  const counter = path.join(dir, 'counter.txt');
  fs.writeFileSync(counter, '0');
  const script = `
    const { withLock } = await import(${JSON.stringify(new URL('../src/integrations/lock.ts', import.meta.url).href)});
    const fs = await import('node:fs');
    for (let i = 0; i < 25; i++) {
      withLock(${JSON.stringify(dir)}, () => {
        const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
      }, { timeoutMs: 20000 });
    }`;
  const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: 'ignore' });
    child.on('exit', (c) => resolve(c ?? 1));
  })));
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  assert.equal(fs.readFileSync(counter, 'utf8'), String(6 * 25), 'no increment was lost: two holders never overlapped');
  assert.equal(fs.existsSync(path.join(dir, LOCK_DIR)), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['counter.txt']);
});

test('release never deletes a lock that is no longer ours', () => {
  const dir = tmp();
  const lock = acquireLock(dir);
  fs.writeFileSync(lock.path, JSON.stringify({ pid: process.ppid, host: os.hostname(), token: 'replacement', createdAt: Date.now() }));
  lock.release();
  assert.ok(fs.existsSync(lock.path), 'the replacement owner keeps its lock');
  assert.equal(readLockOwner(lock.path)?.token, 'replacement');
  assert.equal(lock.outcome()?.status, 'lost');
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR], 'nothing was left behind next to it');
});

test('acquiring again in the same process is re-entrant and the outermost release frees it', () => {
  const dir = tmp();
  const outer = acquireLock(dir);
  const inner = acquireLock(dir, { timeoutMs: 10 });
  inner.release();
  assert.ok(fs.existsSync(outer.path));
  outer.release();
  assert.equal(fs.existsSync(outer.path), false);
});

test('saveState holds the lock while it checks and renames, and leaves none behind', () => {
  const root = tmp();
  const state = defaultState();
  let heldDuringRename = false;
  saveState(root, state, { beforeRenameCall: () => { heldDuringRename = fs.existsSync(path.join(root, '.guardian', LOCK_DIR)); } });
  assert.equal(heldDuringRename, true);
  assert.equal(fs.existsSync(path.join(root, '.guardian', LOCK_DIR)), false);
});

test('saveState fails closed when another process holds the lock: nothing is written', () => {
  const root = tmp();
  saveState(root, defaultState());
  const dir = path.join(root, '.guardian');
  const before = fs.readFileSync(path.join(dir, 'integrations.json'), 'utf8');
  writeOwner(dir, { pid: process.ppid, host: os.hostname(), token: 'busy', createdAt: Date.now() });
  const loaded = loadState(root);
  assert.ok(loaded?.ok);
  loaded.state.enabled = false;
  let t = 0;
  assert.throws(() => saveState(root, loaded.state, { lock: { timeoutMs: 60, now: () => (t += 30), sleep: () => undefined } }), LockTimeoutError);
  assert.equal(fs.readFileSync(path.join(dir, 'integrations.json'), 'utf8'), before);
  const result = (() => { try { return updateState(root, (s) => { s.enabled = false; }, { maxAttempts: 1, hooks: { lock: { timeoutMs: 60 } } }); } catch (e) { return e; } })();
  assert.ok(result instanceof LockTimeoutError || (result as { ok?: boolean }).ok === false);
});

// Runs `script` (an ES module body) in a real child process with stdout and stderr CAPTURED, never discarded, and resolves with everything
// needed to explain a failure: exit code, signal, stdout, stderr and the structured error the script printed.
type ChildReport = { id: string; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; error: { name?: string; code?: string; message?: string; stack?: string } | null };
const runScript = (script: string, id: string, env: Record<string, string> = {}): Promise<ChildReport> => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, id], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('exit', (code, signal) => {
    const line = stderr.split('\n').find((l) => l.startsWith('CHILD_ERROR '));
    resolve({ id, code, signal, stdout, stderr, error: line ? JSON.parse(line.slice('CHILD_ERROR '.length)) : null });
  });
});
const explain = (reports: ChildReport[]): string => JSON.stringify(reports.filter((r) => r.code !== 0).map(({ id, code, signal, error, stdout, stderr }) => ({ id, code, signal, error, stdout: stdout.slice(-1500), stderr: stderr.slice(-1500) })), null, 2);

// The body of every state-update child: 15 updates of its own client. An exception is printed as one structured CHILD_ERROR line (name, code,
// message, stack) and exits 1; a problem result exits 2. `setup` may define `options` (extra updateState options, e.g. fault injection).
const updateScript = (root: string, setup = ''): string => `
  const fs = await import('node:fs');
  const { updateState } = await import(${JSON.stringify(new URL('../src/integrations/state.ts', import.meta.url).href)});
  const id = process.argv[1];
  ${setup}
  try {
    for (let i = 0; i < 15; i++) {
      const r = updateState(${JSON.stringify(root)}, (s) => { s.clients[id] = { enabled: true, mode: 'manual', installed: [] }; }, { maxAttempts: 50, ...(typeof options === 'undefined' ? {} : options) });
      if (!r.ok) { console.error(r.problem); process.exit(2); }
    }
  } catch (e) {
    console.error('CHILD_ERROR ' + JSON.stringify({ name: e && e.name, code: e && e.code, message: e && e.message, stack: e && e.stack }));
    process.exit(1);
  }`;
const CLIENT_IDS = ['claude-code', 'cursor', 'copilot', 'codex'];

// A real race: several processes each add their own client through updateState; every change must survive. Each child's stdout, stderr, exit
// code and error are captured, so a failure names the exception that killed the child instead of just "exit code 1".
test('concurrent processes updating different settings lose no update', async () => {
  const root = tmp();
  saveState(root, defaultState());
  const reports = await Promise.all(CLIENT_IDS.map((id) => runScript(updateScript(root, 'const options = { hooks: { lock: { timeoutMs: 30000 } } };'), id)));
  assert.deepEqual(reports.map((r) => r.code), [0, 0, 0, 0], explain(reports));
  const final = loadState(root);
  assert.ok(final?.ok);
  assert.deepEqual(Object.keys(final.state.clients).sort(), [...CLIENT_IDS].sort());
  assert.equal(fs.existsSync(path.join(root, '.guardian', LOCK_DIR)), false);
});

// Windows-like transient failures injected into real processes: bursts of EBUSY/EPERM (three in a row out of every seven calls) on the lock's
// hard link, the lock's removal rename and the state file's rename. Before the fix a transient error from the lock's link, or from the state
// file's rename, escaped updateState and killed the child with exit code 1; now every burst is absorbed by a bounded retry.
test('real processes survive bursts of transient sharing errors on every lock and state file operation, losing no update', async () => {
  const root = tmp();
  saveState(root, defaultState());
  const faults = `
    const err = (code) => Object.assign(new Error(code), { code });
    const burst = (code, real) => { let n = 0; return (a, b) => { if (n++ % 7 < 3) throw err(code); real(a, b); }; };
    const options = { hooks: {
      rename: burst('EPERM', fs.renameSync),
      lock: { timeoutMs: 60000, hooks: { link: burst('EBUSY', fs.linkSync), rename: burst('EBUSY', fs.renameSync) } },
    } };`;
  const reports = await Promise.all(CLIENT_IDS.map((id) => runScript(updateScript(root, faults), id)));
  assert.deepEqual(reports.map((r) => r.code), [0, 0, 0, 0], explain(reports));
  for (const r of reports) {
    assert.doesNotMatch(r.stderr, /GUARDSTACK_LOCK_RELEASE_FAILED|GUARDSTACK_LOCK_CLAIM_CLEANUP_FAILED/, `no release or claim cleanup failed: ${r.id}`);
  }
  const final = loadState(root);
  assert.ok(final?.ok);
  assert.deepEqual(Object.keys(final.state.clients).sort(), [...CLIENT_IDS].sort());
  assert.deepEqual(fs.readdirSync(path.join(root, '.guardian')), ['integrations.json'], 'no lock, claim, graveyard or staged file left behind');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Windows-safe protocol (a lock is a FILE; only files are ever opened by readers and only files are ever renamed or deleted), explicit
// release outcomes, crash recovery and real-process races. The real-process tests use test/fixtures/lock-worker.mts.
// ---------------------------------------------------------------------------------------------------------------------------------

const WORKER = path.resolve(import.meta.dirname, 'fixtures', 'lock-worker.mts');
type WorkerJob = { mode: 'cycle' | 'read' | 'hold' | 'crash-holding' | 'crash-reclaim'; lockPath: string; sync?: string; name?: string; stop?: string; counter?: string; iterations?: number; holdMs?: number; timeoutMs?: number };
type Finished = { code: number | null; out: string; err: string };
const startWorker = (job: WorkerJob): { child: ReturnType<typeof spawn>; done: Promise<Finished> } => {
  const child = spawn(process.execPath, ['--import', 'tsx', WORKER], { env: { ...process.env, LOCK_WORKER: JSON.stringify(job) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => { out += d; });
  child.stderr?.on('data', (d) => { err += d; });
  const done = new Promise<Finished>((resolve) => child.on('exit', (code) => resolve({ code, out, err })));
  return { child, done };
};
const runWorker = (job: WorkerJob): Promise<Finished> => startWorker(job).done;
const pollFor = async (file: string, maxMs = 60_000): Promise<void> => {
  const end = Date.now() + maxMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const lastJson = (out: string): any => JSON.parse(out.trim().split('\n').filter(Boolean).at(-1) ?? '{}');
const record = (token: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ pid: process.ppid, host: os.hostname(), token, createdAt: Date.now(), ...extra });
const writeFileLock = (lockPath: string, owner: Record<string, unknown>): void => fs.writeFileSync(lockPath, JSON.stringify(owner));
const noWait = (extra: Partial<LockOptions> = {}): LockOptions => {
  let t = 0;
  return { timeoutMs: 60, now: () => (t += 20), sleep: () => undefined, ...extra };
};
const transient = (code: string): Error => Object.assign(new Error(code), { code });
const STALE_PID = 2 ** 22 + 77; // not a running process on any platform this runs on

test('readLockOwner reads a lock file and a legacy lock directory, and refuses everything else', () => {
  const dir = tmp();
  const file = path.join(dir, 'a.lock');
  writeFileLock(file, record('t-file'));
  assert.equal(readLockOwner(file)?.token, 't-file');
  const legacy = path.join(dir, 'b.lock');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'owner.json'), JSON.stringify(record('t-dir')));
  assert.equal(readLockOwner(legacy)?.token, 't-dir');
  assert.equal(readLockOwner(path.join(dir, 'missing.lock')), null);
  const big = path.join(dir, 'c.lock');
  writeFileLock(big, record('t-big', { pad: 'x'.repeat(5000) }));
  assert.equal(readLockOwner(big), null, 'an oversized record is not trusted');
  fs.mkdirSync(path.join(dir, 'd.lock'));
  assert.equal(readLockOwner(path.join(dir, 'd.lock')), null, 'a directory without a record');
});

test('a lock is published as a complete file by hard link; without hard links it falls back to a directory and still works', () => {
  const dir = tmp();
  const lock = acquireLock(dir);
  assert.ok(fs.statSync(lock.path).isFile());
  assert.equal(readLockOwner(lock.path)?.token, lock.token);
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR], 'the private temporary file is gone');
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);

  const fallback = acquireLock(dir, { hooks: { link: () => { throw transient('ENOTSUP'); } } });
  assert.ok(fs.statSync(fallback.path).isDirectory(), 'no hard links: the older directory form is published');
  assert.equal(readLockOwner(fallback.path)?.token, fallback.token);
  fallback.release();
  assert.equal(fallback.outcome()?.status, 'released');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a lock that is being deleted or already exists is lost-the-race, not an error (Windows reports EPERM for it)', () => {
  const dir = tmp();
  writeFileLock(path.join(dir, LOCK_DIR), record('held-by-another'));
  const error = withAlive(dir, true, { hooks: { link: () => { throw transient('EPERM'); } } });
  assert.ok(error instanceof LockTimeoutError, 'EPERM with the lock path occupied means somebody holds it');
  assert.equal(readLockOwner(path.join(dir, LOCK_DIR))?.token, 'held-by-another');
});

test('release says what happened: released, then idempotent; a lock replaced by a newer owner is reported lost and left alone', () => {
  const dir = tmp();
  const lock = acquireLock(dir);
  assert.equal(lock.outcome(), null, 'no outcome before release');
  lock.release();
  assert.deepEqual(lock.outcome(), { status: 'released' });
  lock.release();
  assert.deepEqual(lock.outcome(), { status: 'released' }, 'a second release changes nothing');
  const again = acquireLock(dir);
  assert.notEqual(again.token, lock.token);
  lock.release(); // a stale handle must not release the new holder
  assert.ok(fs.existsSync(again.path), 'a released handle cannot remove a later lock');
  again.release();
});

test('release retries the transient sharing errors Windows reports (EPERM, EBUSY) and still releases', () => {
  const dir = tmp();
  let failures = 6;
  const lock = acquireLock(dir, { sleep: () => undefined, hooks: { rename: (from, to) => { if (failures-- > 0) throw transient(failures % 2 ? 'EPERM' : 'EBUSY'); fs.renameSync(from, to); } } });
  lock.release();
  assert.deepEqual(lock.outcome(), { status: 'released' });
  assert.equal(failures, -1, 'six failures were absorbed and the seventh attempt succeeded');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a release that cannot remove the lock is reported as failed, never as released, and the next acquisition retries its own lock', async () => {
  const dir = tmp();
  const reports: ReleaseOutcome[] = [];
  const lock = acquireLock(dir, { sleep: () => undefined, onReleaseFailure: (o) => reports.push(o), hooks: { rename: () => { throw transient('EPERM'); } } });
  lock.release();
  const outcome = lock.outcome();
  assert.equal(outcome?.status, 'failed');
  assert.equal(reports.length, 1);
  assert.match((outcome as { detail: string }).detail, /could not be moved aside \(EPERM\)/);
  assert.equal(lockIsHeldHere(dir), false, 'the holder is finished');
  assert.equal(readLockOwner(lock.path)?.token, lock.token, 'but the lock is still in place and still ours');
  const next = acquireLock(dir, { timeoutMs: 2000 });
  assert.notEqual(next.token, lock.token);
  next.release();
  assert.deepEqual(next.outcome(), { status: 'released' });
  assert.deepEqual(fs.readdirSync(dir), [], 'the stranded lock was removed by its own process, token-checked');

  // without a handler the failure is a process warning, and release() still does not throw
  // (the synthetic failure is permanent, so all 40 attempts are used; the warning is collected here, not printed)
  const second = acquireLock(dir, { sleep: () => undefined, hooks: { rename: () => { throw transient('EBUSY'); } } });
  const warnings = expectLockWarnings(() => assert.doesNotThrow(() => second.release()));
  assert.equal(second.outcome()?.status, 'failed');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.code, 'GUARDSTACK_LOCK_RELEASE_FAILED');
  assert.match(warnings[0]?.message ?? '', /could not be moved aside \(EBUSY\) after 40 attempts.*not treated as released/);
  assert.equal(readLockOwner(second.path)?.token, second.token, 'the failed release left our lock in place, still ours');
  acquireLock(dir, { timeoutMs: 2000 }).release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('ownership token replaced during cleanup: the newer lock survives (file form, directory form, and when it cannot be put back)', () => {
  const swapFile = (target: string): void => {
    const temp = `${target}.swap`;
    writeFileLock(temp, record('newer'));
    fs.renameSync(temp, target);
  };
  // file form
  let dir = tmp();
  let lock = acquireLock(dir, { hooks: { beforeRemove: swapFile } });
  lock.release();
  assert.equal(lock.outcome()?.status, 'lost');
  assert.equal(readLockOwner(lock.path)?.token, 'newer', 'the newer owner still holds the lock');
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR], 'no graveyard left behind');

  // directory form (older GuardStack or no hard links)
  dir = tmp();
  lock = acquireLock(dir, {
    hooks: {
      link: () => { throw transient('ENOTSUP'); },
      beforeRemove: (target) => {
        fs.rmSync(target, { recursive: true, force: true });
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'owner.json'), JSON.stringify(record('newer-dir')));
      },
    },
  });
  lock.release();
  assert.equal(lock.outcome()?.status, 'lost');
  assert.equal(readLockOwner(lock.path)?.token, 'newer-dir');

  // the path is taken again while we hold the newer owner's lock aside: it is preserved, never deleted, and the failure is explicit
  dir = tmp();
  const reports: ReleaseOutcome[] = [];
  let armed = false;
  lock = acquireLock(dir, {
    onReleaseFailure: (o) => reports.push(o),
    hooks: {
      beforeRemove: (target) => { swapFile(target); armed = true; },
      link: (existing, target) => { if (armed) throw transient('EEXIST'); fs.linkSync(existing, target); },
    },
  });
  lock.release();
  assert.equal(lock.outcome()?.status, 'failed');
  assert.match((lock.outcome() as { detail: string }).detail, /could not be put back/);
  assert.equal(reports.length, 1);
  const graves = fs.readdirSync(dir).filter((n) => n.includes('.gone-'));
  assert.equal(graves.length, 1);
  assert.equal(readLockOwner(path.join(dir, graves[0] as string))?.token, 'newer', 'the displaced lock is preserved intact');
});

test('unknown or incomplete owner records stay fail-closed in the file form too', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const attempt = (): unknown => withAlive(dir, false);
  const bodies = ['', 'not json', '{}', JSON.stringify({ pid: 'x', host: 5 }), JSON.stringify(record('no-created-at', { createdAt: undefined })), JSON.stringify(record('big', { pad: 'x'.repeat(5000) }))];
  for (const body of bodies) {
    fs.writeFileSync(lockPath, body);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lockPath, old, old);
    assert.ok(attempt() instanceof LockTimeoutError, `never judged by age or guessed: ${body.slice(0, 30)}`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), body, 'the record was not touched');
    fs.rmSync(lockPath);
  }
  const elsewhere = path.join(dir, 'elsewhere');
  writeFileLock(elsewhere, record('behind-a-link', { pid: STALE_PID }));
  try {
    fs.symlinkSync(elsewhere, lockPath);
    assert.ok(attempt() instanceof LockTimeoutError, 'a link is never followed or removed');
    assert.ok(fs.lstatSync(lockPath).isSymbolicLink());
    assert.equal(readLockOwner(elsewhere)?.token, 'behind-a-link');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; // Windows without the symlink privilege: the case cannot be built here
  }
});

test('re-entrant acquisition and nested release stay correct in either release order', () => {
  const dir = tmp();
  const a = acquireLock(dir);
  const b = acquireLock(dir, { timeoutMs: 10 });
  const c = acquireLock(dir, { timeoutMs: 10 });
  assert.deepEqual([a.token === b.token, b.token === c.token], [true, true], 're-entry shares the owner token');
  c.release();
  b.release();
  assert.ok(fs.existsSync(a.path), 'inner releases leave the lock');
  assert.deepEqual([c.outcome()?.status, b.outcome()?.status], ['nested', 'nested']);
  assert.equal(lockIsHeldHere(dir), true);
  a.release();
  assert.deepEqual(a.outcome(), { status: 'released' });
  assert.equal(fs.existsSync(a.path), false);
  assert.equal(lockIsHeldHere(dir), false);

  // the outer holder releases first: the LAST release must still remove the lock
  const outer = acquireLock(dir);
  const inner = acquireLock(dir, { timeoutMs: 10 });
  outer.release();
  assert.equal(outer.outcome()?.status, 'nested');
  assert.ok(fs.existsSync(outer.path), 'the inner holder still holds it');
  inner.release();
  assert.deepEqual(inner.outcome(), { status: 'released' });
  assert.equal(fs.existsSync(outer.path), false, 'no lock stranded by releasing in the other order');

  // withLock inside withLock
  let innerRan = false;
  withLock(dir, () => { withLock(dir, () => { innerRan = true; }, { timeoutMs: 10 }); assert.ok(fs.existsSync(path.join(dir, LOCK_DIR))); });
  assert.ok(innerRan);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a live owner is never reclaimed, even when its lock is old (real process holding it)', async () => {
  const dir = tmp();
  const sync = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const stop = path.join(sync, 'stop');
  const worker = startWorker({ mode: 'hold', lockPath, sync, name: 'owner', stop });
  await pollFor(path.join(sync, 'owner.locked'));
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lockPath, old, old);
  assert.throws(() => acquireLock(dir, { timeoutMs: 300 }), LockTimeoutError);
  assert.equal(readLockOwner(lockPath)?.pid, worker.child.pid, 'still the live owner\'s lock');
  fs.writeFileSync(stop, '1');
  const done = await worker.done;
  assert.equal(done.code, 0, done.err);
  assert.equal(lastJson(done.out).outcome.status, 'released');
  assert.equal(fs.existsSync(lockPath), false);
});

test('several real processes repeatedly acquiring and releasing the same lock keep mutual exclusion and release cleanly', async () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const counter = path.join(dir, 'counter.txt');
  fs.writeFileSync(counter, '0');
  const runs = await Promise.all(Array.from({ length: 5 }, () => runWorker({ mode: 'cycle', lockPath, counter, iterations: 30 })));
  for (const run of runs) {
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(lastJson(run.out).bad, [], 'every release ended released');
  }
  assert.equal(fs.readFileSync(counter, 'utf8'), String(5 * 30), 'no increment was lost');
  assert.deepEqual(fs.readdirSync(dir), ['counter.txt']);
});

test('processes that keep reading the owner record while others release the lock never block the release', async () => {
  const dir = tmp();
  const sync = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const counter = path.join(dir, 'counter.txt');
  const stop = path.join(sync, 'stop');
  fs.writeFileSync(counter, '0');
  // the lock file exists before the readers start (a dead owner's, so the workers reclaim it): readers signal ready only after opening it
  writeFileLock(lockPath, record('crashed-before-readers', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  const readers = Array.from({ length: 3 }, (_, i) => startWorker({ mode: 'read', lockPath, sync, name: `reader${i}`, stop, holdMs: 2 }));
  await Promise.all(readers.map((_, i) => pollFor(path.join(sync, `reader${i}.ready`)))); // the workload starts only once every reader is reading
  const cyclers = await Promise.all(Array.from({ length: 3 }, () => runWorker({ mode: 'cycle', lockPath, counter, iterations: 25, timeoutMs: 20_000 })));
  fs.writeFileSync(stop, '1');
  const readerResults = await Promise.all(readers.map((r) => r.done));
  for (const run of cyclers) {
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(lastJson(run.out).bad, [], 'no release failed while readers held handles open');
  }
  for (const r of readerResults) {
    assert.equal(r.code, 0, r.err);
    assert.ok(lastJson(r.out).reads > 0);
    assert.ok(fs.existsSync(path.join(sync, `reader${readerResults.indexOf(r)}.ready`)), 'each reader signalled readiness');
  }
  assert.equal(fs.readFileSync(counter, 'utf8'), String(3 * 25));
  assert.deepEqual(fs.readdirSync(dir), ['counter.txt']);
});

test('concurrent recovery of a stale lock FILE by several real processes, with readers running, keeps mutual exclusion', async () => {
  const dir = tmp();
  const sync = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const counter = path.join(dir, 'counter.txt');
  const stop = path.join(sync, 'stop');
  fs.writeFileSync(counter, '0');
  writeFileLock(lockPath, record('crashed', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  const readers = Array.from({ length: 2 }, (_, i) => startWorker({ mode: 'read', lockPath, sync, name: `reader${i}`, stop, holdMs: 2 }));
  await Promise.all(readers.map((_, i) => pollFor(path.join(sync, `reader${i}.ready`)))); // the workload starts only once every reader is reading
  const cyclers = await Promise.all(Array.from({ length: 6 }, () => runWorker({ mode: 'cycle', lockPath, counter, iterations: 15, timeoutMs: 20_000 })));
  fs.writeFileSync(stop, '1');
  await Promise.all(readers.map((r) => r.done));
  for (const run of cyclers) {
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(lastJson(run.out).bad, []);
  }
  assert.equal(fs.readFileSync(counter, 'utf8'), String(6 * 15), 'one stale lock, recovered once, no overlap afterwards');
  assert.deepEqual(fs.readdirSync(dir), ['counter.txt'], 'no claim, graveyard or temporary file left behind');
});

test('a process that crashes while holding the lock is recovered from: its lock is provably stale', async () => {
  const dir = tmp();
  const sync = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const crashed = await runWorker({ mode: 'crash-holding', lockPath, sync, name: 'victim' });
  assert.equal(crashed.code, 3, crashed.err);
  const left = readLockOwner(lockPath);
  assert.ok(left, 'the crashed process left its lock behind');
  const lock = acquireLock(dir, { timeoutMs: 10_000 });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid);
  assert.notEqual(left?.token, lock.token);
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a process that crashes during stale-lock reclamation does not strand the lock: its claim is provably stale too', async () => {
  const dir = tmp();
  const sync = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  writeFileLock(lockPath, record('crashed-first', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  const crashed = await runWorker({ mode: 'crash-reclaim', lockPath, sync, name: 'reclaimer' });
  assert.equal(crashed.code, 7, crashed.err);
  const claim = `${lockPath}.reclaim`;
  const claimOwner = readLockOwner(claim);
  assert.ok(claimOwner, 'the dead reclaimer left its claim behind');
  assert.equal(String(claimOwner?.pid), fs.readFileSync(path.join(sync, 'reclaimer.claimed'), 'utf8'));
  assert.equal(readLockOwner(lockPath)?.token, 'crashed-first', 'and the stale lock is still in place');
  const lock = acquireLock(dir, { timeoutMs: 10_000 });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid);
  assert.equal(fs.existsSync(claim), false, 'the dead claim was cleared and ours released');
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a live reclaimer\'s claim is respected: the stale lock stays until it finishes or is provably dead', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  writeFileLock(lockPath, record('stale', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  writeFileLock(`${lockPath}.reclaim`, record('busy-reclaimer'));
  const error = withAlive(dir, false, { isAlive: (pid) => pid === process.ppid });
  assert.ok(error instanceof LockTimeoutError);
  assert.equal(readLockOwner(lockPath)?.token, 'stale');
  assert.equal(readLockOwner(`${lockPath}.reclaim`)?.token, 'busy-reclaimer');
});

test('a failed cleanup of the reclaim claim is detected, not reported as removed, and retried (token-checked) by the same process', async () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  writeFileLock(lockPath, record('stale', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  const reports: Array<{ claimPath: string; detail: string }> = [];
  let claimToken: string | undefined;
  const lock = acquireLock(dir, {
    sleep: () => undefined,
    onClaimCleanupFailure: (info) => reports.push(info),
    hooks: {
      afterReclaimClaim: () => { claimToken = readLockOwner(claim)?.token; },
      // persistent transient failure, only for the claim (the stale lock itself is removed normally)
      rename: (from, to) => { if (from === claim) throw transient('EPERM'); fs.renameSync(from, to); },
    },
  });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid, 'the stale lock was recovered');
  assert.equal(reports.length, 1, 'the cleanup failure is reported');
  assert.equal(reports[0]?.claimPath, claim);
  assert.match(reports[0]?.detail ?? '', /could not be moved aside \(EPERM\)/);
  assert.ok(claimToken);
  assert.equal(readLockOwner(claim)?.token, claimToken, 'the claim is still there and still ours: it was not falsely treated as removed');
  lock.release();
  assert.deepEqual(lock.outcome(), { status: 'released' });
  assert.ok(fs.existsSync(claim), 'releasing the lock does not remove the stranded claim');

  // the same process's next lock request retries the removal of exactly that claim (no hooks, so the rename works now)
  const next = acquireLock(dir, { timeoutMs: 2000 });
  assert.equal(fs.existsSync(claim), false, 'the retry removed our stranded claim');
  next.release();
  assert.deepEqual(fs.readdirSync(dir), []);

  // the default reporter is a process warning and never makes acquisition throw
  writeFileLock(lockPath, record('stale-2', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  let again: ReturnType<typeof acquireLock> | undefined;
  const warnings = expectLockWarnings(() => { again = acquireLock(dir, { sleep: () => undefined, hooks: { rename: (from, to) => { if (from === claim) throw transient('EBUSY'); fs.renameSync(from, to); } } }); });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.code, 'GUARDSTACK_LOCK_CLAIM_CLEANUP_FAILED');
  assert.match(warnings[0]?.message ?? '', /could not be moved aside \(EBUSY\) after 40 attempts.*still in place/);
  assert.equal(readLockOwner(lockPath)?.pid, process.pid, 'the stale lock was still recovered');
  assert.ok(fs.existsSync(claim), 'the unremoved claim is still on disk: it was not reported as removed');
  again?.release();
  acquireLock(dir, { timeoutMs: 2000 }).release();
  assert.deepEqual(fs.readdirSync(dir), [], 'the stranded claim was removed by its own process on the next request');
});

test('a stranded claim of a live process is never taken over by age, and a replaced claim is never removed by the retry', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  writeFileLock(lockPath, record('stale', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  writeFileLock(claim, record('live-claim'));
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(claim, old, old);
  const error = withAlive(dir, false, { isAlive: (pid) => pid === process.ppid });
  assert.ok(error instanceof LockTimeoutError, 'an old claim of a live owner is waited for');
  assert.equal(readLockOwner(claim)?.token, 'live-claim');

  // a strand whose claim was meanwhile replaced by another process's claim: the retry leaves the newer claim alone
  fs.rmSync(claim);
  fs.rmSync(lockPath);
  writeFileLock(lockPath, record('stale-3', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  const lock = acquireLock(dir, { sleep: () => undefined, onClaimCleanupFailure: () => undefined, hooks: { rename: (from, to) => { if (from === claim) throw transient('EPERM'); fs.renameSync(from, to); } } });
  lock.release();
  fs.rmSync(claim, { force: true });
  writeFileLock(claim, record('someone-elses-claim'));
  acquireLock(dir, { timeoutMs: 2000 }).release();
  assert.equal(readLockOwner(claim)?.token, 'someone-elses-claim', 'the token check protected the newer claim');
});

test('hard-link fallback only for known unsupported errors; anything else is surfaced and leaves nothing behind', () => {
  for (const code of ['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV']) {
    const dir = tmp();
    const lock = acquireLock(dir, { hooks: { link: () => { throw transient(code); } } });
    assert.ok(fs.statSync(lock.path).isDirectory(), `${code}: unsupported, directory form`);
    lock.release();
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  // EPERM means "no hard links" only under POSIX semantics AND when the probe shows no hard link can be made here at all
  let dir = tmp();
  const posix = acquireLock(dir, { hooks: { platform: 'linux', link: () => { throw transient('EPERM'); } } });
  assert.ok(fs.statSync(posix.path).isDirectory(), 'POSIX EPERM with every link failing: unsupported');
  posix.release();
  // Windows: ERROR_INVALID_FUNCTION arrives as EISDIR and is the "unsupported" answer
  dir = tmp();
  const win = acquireLock(dir, { hooks: { platform: 'win32', link: () => { throw transient('EISDIR'); } } });
  assert.ok(fs.statSync(win.path).isDirectory());
  win.release();
  assert.deepEqual(fs.readdirSync(dir), []);
  for (const code of ['EACCES', 'EROFS', 'ENOSPC', 'EIO', 'EMLINK', 'EBUSY']) {
    dir = tmp();
    assert.throws(() => acquireLock(dir, { sleep: () => undefined, hooks: { platform: 'linux', link: () => { throw transient(code); } } }), (e: NodeJS.ErrnoException) => e.code === code, `${code} is surfaced`);
    assert.deepEqual(fs.readdirSync(dir), [], `${code}: no lock, no temporary file, no silent directory lock`);
  }
});

const burstOf = (code: string, failures: number): ((a: string, b: string) => void) => {
  let left = failures;
  return (a, b) => {
    if (left-- > 0) throw transient(code);
    fs.linkSync(a, b);
  };
};

test('a transient error from the lock\'s hard link is retried; a persistent one is surfaced, and neither silently becomes a directory lock', () => {
  const dir = tmp();
  const lock = acquireLock(dir, { sleep: () => undefined, hooks: { link: burstOf('EBUSY', 6) } });
  assert.ok(fs.statSync(lock.path).isFile(), 'still the regular-file form after six transient failures');
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => acquireLock(dir, { sleep: () => undefined, hooks: { link: burstOf('EBUSY', 10_000) } }), (e: NodeJS.ErrnoException) => e.code === 'EBUSY');
  assert.deepEqual(fs.readdirSync(dir), [], 'a persistent failure leaves nothing behind and no directory lock');
  // Windows: EPERM with the path free is a sharing error, not "no hard links": retried, never a silent fall back to the directory form
  const win = acquireLock(dir, { sleep: () => undefined, hooks: { platform: 'win32', link: burstOf('EPERM', 4) } });
  assert.ok(fs.statSync(win.path).isFile());
  win.release();
  assert.throws(() => acquireLock(dir, { sleep: () => undefined, hooks: { platform: 'win32', link: burstOf('EPERM', 10_000) } }), (e: NodeJS.ErrnoException) => e.code === 'EPERM');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the state file rename absorbs transient sharing errors; a persistent one fails closed, keeps the old state and releases the lock', () => {
  const root = tmp();
  saveState(root, defaultState());
  const before = fs.readFileSync(path.join(root, '.guardian', 'integrations.json'), 'utf8');
  let failures = 6;
  const flaky = (from: string, to: string): void => {
    if (failures-- > 0) throw transient(failures % 2 ? 'EPERM' : 'EBUSY');
    fs.renameSync(from, to);
  };
  const ok = updateState(root, (s) => { s.clients['cursor'] = { enabled: true, mode: 'manual', installed: [] }; }, { hooks: { rename: flaky } });
  assert.ok(ok.ok);
  assert.ok(loadState(root)?.ok);
  assert.deepEqual(fs.readdirSync(path.join(root, '.guardian')), ['integrations.json']);

  const kept = fs.readFileSync(path.join(root, '.guardian', 'integrations.json'), 'utf8');
  assert.notEqual(kept, before);
  assert.throws(
    () => updateState(root, (s) => { s.clients['codex'] = { enabled: true, mode: 'manual', installed: [] }; }, { hooks: { rename: () => { throw transient('EBUSY'); } } }),
    (e: unknown) => e instanceof UnsafeFileError && /could not be replaced \(EBUSY\)/.test(e.message),
  );
  assert.equal(fs.readFileSync(path.join(root, '.guardian', 'integrations.json'), 'utf8'), kept, 'the existing state was not changed');
  assert.deepEqual(fs.readdirSync(path.join(root, '.guardian')), ['integrations.json'], 'lock released, staged file removed');
});

test('createFileByHardLink (the Windows staging path) retries a transient link error and removes its staging area when it finally fails', () => {
  const dir = tmp();
  let failures = 4;
  const created = createFileByHardLink(dir, 'a.txt', 'hello', 0o600, { link: (existing, target) => { if (failures-- > 0) throw transient('EBUSY'); fs.linkSync(existing, target); } });
  assert.equal(created, true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'hello');
  assert.deepEqual(fs.readdirSync(dir), ['a.txt']);
  assert.throws(() => createFileByHardLink(dir, 'b.txt', 'x', 0o600, { link: () => { throw transient('EBUSY'); } }), UnsafeFileError);
  assert.deepEqual(fs.readdirSync(dir), ['a.txt'], 'nothing created, no staging directory left');
});

test('GUARDSTACK_LOCK_TRACE records each retried operation with its code and attempt, and is silent when unset', () => {
  const dir = tmp();
  const file = path.join(tmp(), 'trace.jsonl');
  const previous = process.env.GUARDSTACK_LOCK_TRACE;
  try {
    delete process.env.GUARDSTACK_LOCK_TRACE;
    acquireLock(dir, { sleep: () => undefined, hooks: { link: burstOf('EBUSY', 2) } }).release();
    assert.equal(fs.existsSync(file), false);
    process.env.GUARDSTACK_LOCK_TRACE = file;
    let failures = 3;
    const lock = acquireLock(dir, { sleep: () => undefined, hooks: { link: burstOf('EBUSY', 2), rename: (from, to) => { if (failures-- > 0) throw transient('EBUSY'); fs.renameSync(from, to); } } });
    lock.release();
  } finally {
    if (previous === undefined) delete process.env.GUARDSTACK_LOCK_TRACE;
    else process.env.GUARDSTACK_LOCK_TRACE = previous;
  }
  const events = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events.filter((e) => e.what?.startsWith('link|')).map((e) => [e.event, e.code, e.attempt]), [['retry', 'EBUSY', 1], ['retry', 'EBUSY', 2]]);
  assert.deepEqual(events.filter((e) => e.what?.startsWith('rename|')).map((e) => [e.event, e.code, e.attempt]), [['retry', 'EBUSY', 1], ['retry', 'EBUSY', 2], ['retry', 'EBUSY', 3]]);
  assert.ok(events.every((e) => e.pid === process.pid && typeof e.t === 'number'));
});

// ---- Windows EPERM: lost race vs unsupported vs permission/sharing (platform: 'win32' / 'linux' is injected, so these run on any host) ----

const linkCalls = (fail: (n: number, existing: string, target: string) => Error | null): { calls: () => number; hook: (a: string, b: string) => void } => {
  let n = 0;
  return { calls: () => n, hook: (a, b) => { const e = fail(++n, a, b); if (e) throw e; fs.linkSync(a, b); } };
};

test('Windows EPERM because another process just published the lock is a lost race: no retry, no fallback, the winner\'s lock is untouched', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const spy = linkCalls((n) => { if (n === 1) writeFileLock(lockPath, record('winner')); return n === 1 ? transient('EPERM') : null; });
  const error = withAlive(dir, true, { hooks: { platform: 'win32', link: spy.hook } });
  assert.ok(error instanceof LockTimeoutError, 'the winner holds the lock; we wait and time out');
  assert.equal(spy.calls(), 1, 'link was not retried: the path was occupied');
  assert.ok(fs.statSync(lockPath).isFile(), 'no directory fallback');
  assert.equal(readLockOwner(lockPath)?.token, 'winner', 'the newer owner was neither overwritten nor removed');
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR], 'our temporary file is gone');
});

test('Windows EPERM with the lock path free is a permission or sharing error: retried a bounded number of times, then the ORIGINAL error is thrown, never a directory lock', () => {
  const dir = tmp();
  const original = transient('EPERM');
  const spy = linkCalls(() => original);
  assert.throws(() => acquireLock(dir, { sleep: () => undefined, hooks: { platform: 'win32', link: spy.hook } }), (e: unknown) => e === original, 'the same error object, not a wrapper');
  assert.equal(spy.calls(), 8, 'a short, bounded budget: a permission denial does not go away by waiting');
  assert.deepEqual(fs.readdirSync(dir), [], 'no lock of any form, no temporary file');
  // a sharing error that clears is absorbed
  const brief = linkCalls((n) => (n <= 3 ? transient('EPERM') : null));
  const lock = acquireLock(dir, { sleep: () => undefined, hooks: { platform: 'win32', link: brief.hook } });
  assert.ok(fs.statSync(lock.path).isFile());
  lock.release();
});

test('POSIX EPERM specific to this file (other hard links work here) is a permission error: surfaced at once, never a directory lock', () => {
  const dir = tmp();
  const original = transient('EPERM');
  const spy = linkCalls((n) => (n === 1 ? original : null)); // only the lock\'s own link fails; the probe link succeeds
  assert.throws(() => acquireLock(dir, { hooks: { platform: 'linux', link: spy.hook } }), (e: unknown) => e === original);
  assert.equal(spy.calls(), 2, 'one real attempt and one probe, no retry');
  assert.deepEqual(fs.readdirSync(dir), [], 'the probe left nothing behind');
});

test('a newer owner is never removed when cleanup cannot put it back, including when Windows answers EPERM to the put-back link', () => {
  const dir = tmp();
  const reports: ReleaseOutcome[] = [];
  let armed = false;
  const lock = acquireLock(dir, {
    onReleaseFailure: (o) => reports.push(o),
    hooks: {
      platform: 'win32',
      beforeRemove: (target) => {
        const temp = `${target}.swap`;
        writeFileLock(temp, record('newer'));
        fs.renameSync(temp, target);
        armed = true;
      },
      link: (existing, target) => { if (armed) throw transient('EPERM'); fs.linkSync(existing, target); },
    },
  });
  lock.release();
  assert.equal(lock.outcome()?.status, 'failed', 'reported, not treated as released');
  assert.equal(reports.length, 1);
  const graves = fs.readdirSync(dir).filter((n) => n.includes('.gone-'));
  assert.equal(graves.length, 1);
  assert.equal(readLockOwner(path.join(dir, graves[0] as string))?.token, 'newer', 'the newer owner\'s record is preserved intact');
});

test('createFileByHardLink: a transient error removing the staged name is retried; if it never clears the creation fails closed and leaves no file', () => {
  const dir = tmp();
  let failures = 3;
  const ok = createFileByHardLink(dir, 'a.txt', 'hello', 0o600, { unlink: (f) => { if (failures-- > 0) throw transient('EBUSY'); fs.unlinkSync(f); } });
  assert.equal(ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'hello');
  assert.equal(fs.statSync(path.join(dir, 'a.txt')).nlink, 1, 'the staged name really was removed');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== 'a.txt' && !n.startsWith('.guardian-stage-')), []);

  // The staged name can never be removed. That cleanup failure is reported through the diagnostic (it used to be silent), and the
  // creation still fails closed.
  const reported: Array<{ operation: string; name: string; code: string }> = [];
  const never = { unlink: () => { throw transient('EBUSY'); }, diagnostic: (d: { operation: string; name: string; code: string }) => reported.push(d) };
  assert.throws(() => createFileByHardLink(dir, 'b.txt', 'x', 0o600, never), UnsafeFileError);
  assert.equal(fs.existsSync(path.join(dir, 'b.txt')), false, 'a hard-linked (link count 2) file is never left in place as a success');
  assert.ok(reported.some((d) => d.operation === 'remove the staged file' && d.code === 'EBUSY'), 'the staged name that could not be removed is reported');
});

test('the trace names the exact operation: syscall, errno, paths and the verdict', () => {
  const dir = tmp();
  const file = path.join(tmp(), 'trace.jsonl');
  const previous = process.env.GUARDSTACK_LOCK_TRACE;
  process.env.GUARDSTACK_LOCK_TRACE = file;
  try {
    let n = 0;
    const lock = acquireLock(dir, { sleep: () => undefined, hooks: { platform: 'win32', link: (a, b) => { if (n++ < 2) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM', errno: -4048, syscall: 'link', path: a, dest: b }); fs.linkSync(a, b); } } });
    lock.release();
  } finally {
    if (previous === undefined) delete process.env.GUARDSTACK_LOCK_TRACE;
    else process.env.GUARDSTACK_LOCK_TRACE = previous;
  }
  const events = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.length, 2);
  for (const e of events) {
    assert.equal(e.event, 'retry');
    assert.equal(e.syscall, 'link');
    assert.equal(e.errno, -4048);
    assert.equal(e.verdict, 'retry-short');
    assert.match(e.errDest, new RegExp(LOCK_DIR));
  }
  assert.deepEqual(events.map((e) => e.attempt), [1, 2]);
});

// ---- Cleanup under real open handles, token ownership and transient errors (runs on Windows and POSIX) ----
// A reader that has the lock file open is what Windows reports as a sharing violation on rename/delete of anything that is not opened with
// FILE_SHARE_DELETE. Node opens files with it, and the lock is a regular file that is renamed (never a directory holding what readers open),
// so cleanup must succeed while a REAL handle is open. These tests hold real descriptors; nothing is mocked. On POSIX they prove the
// sequence and the final directory state; on Windows they additionally exercise the sharing rule the design relies on.

test('release succeeds while another reader holds the lock file open: no warning, the lock path is free at once, nothing is left behind', () => {
  const dir = tmp();
  const lock = acquireLock(dir);
  const reader = fs.openSync(lock.path, 'r'); // a real handle, as every waiting process has while it judges the owner
  try {
    const warnings = expectLockWarnings(() => lock.release());
    assert.deepEqual(warnings, [], 'cleanup completed normally');
    assert.deepEqual(lock.outcome(), { status: 'released' });
    assert.equal(fs.existsSync(lock.path), false, 'the lock path is free immediately, whoever still has the file open');
    assert.equal(JSON.parse(fs.readFileSync(reader, 'utf8')).token, lock.token, 'the open handle still reads the record it opened');
  } finally {
    fs.closeSync(reader);
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'no graveyard or temporary file remains once the reader is gone');
  const next = acquireLock(dir, { timeoutMs: 2000 }); // and the path can be taken again
  next.release();
  assert.deepEqual(next.outcome(), { status: 'released' });
});

test('reclaim claim cleanup succeeds while another reader holds the claim open: no warning, no stranded claim, the stale lock was recovered', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  writeFileLock(lockPath, record('stale-open', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  let reader: number | undefined;
  let lock: ReturnType<typeof acquireLock> | undefined;
  try {
    const warnings = expectLockWarnings(() => {
      lock = acquireLock(dir, { hooks: { afterReclaimClaim: () => { reader = fs.openSync(claim, 'r'); } } });
    });
    assert.deepEqual(warnings, [], 'the claim was removed although a reader had it open');
    assert.ok(reader !== undefined, 'the claim existed and was opened by the reader');
    assert.equal(fs.existsSync(claim), false, 'the claim path is free');
    assert.equal(readLockOwner(lockPath)?.pid, process.pid, 'the stale lock was recovered and is ours');
    assert.equal(readLockOwner(lockPath)?.token, lock?.token);
  } finally {
    if (reader !== undefined) fs.closeSync(reader);
    lock?.release();
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing stranded once the reader and the lock are gone');
});

test('a claim replaced by another process during its cleanup is never deleted, and that is not reported as a failure', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  writeFileLock(lockPath, record('stale-swap', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  const foreign = JSON.stringify(record('foreign-claim', { pid: process.ppid, createdAt: Date.now() })); // a live owner
  let swapped = false;
  let lock: ReturnType<typeof acquireLock> | undefined;
  const warnings = expectLockWarnings(() => {
    lock = acquireLock(dir, {
      sleep: () => undefined,
      hooks: {
        // runs after the claim's token was verified and just before it is moved: the instant in which it can be replaced
        beforeRemove: (target) => {
          if (target !== claim || swapped) return;
          swapped = true;
          fs.rmSync(claim);
          fs.writeFileSync(claim, foreign);
        },
      },
    });
  });
  assert.ok(swapped, 'the replacement happened during claim cleanup');
  assert.equal(fs.readFileSync(claim, 'utf8'), foreign, 'the other process\'s claim is untouched, byte for byte');
  assert.deepEqual(warnings, [], 'finding a foreign claim is not a cleanup failure of ours');
  assert.equal(readLockOwner(lockPath)?.token, lock?.token, 'the lock is ours');
  lock?.release();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['integrations.lock.reclaim'], 'only the other process\'s claim remains');
});

test('a transient error removing the reclaim claim is absorbed by the bounded retry: no warning, claim gone, nothing stranded', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  writeFileLock(lockPath, record('stale-flaky', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  let failures = 3;
  let lock: ReturnType<typeof acquireLock> | undefined;
  const warnings = expectLockWarnings(() => {
    lock = acquireLock(dir, {
      sleep: () => undefined,
      hooks: { rename: (from, to) => { if (from === claim && failures-- > 0) throw transient(failures % 2 ? 'EPERM' : 'EBUSY'); fs.renameSync(from, to); } },
    });
  });
  assert.ok(failures < 0, 'the transient failures were really hit');
  assert.deepEqual(warnings, []);
  assert.equal(fs.existsSync(claim), false);
  lock?.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an unsuccessful claim cleanup is never a false success: the claim stays, the warning says so, and another process does not take a live process\'s claim', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const claim = `${lockPath}.reclaim`;
  writeFileLock(lockPath, record('stale-stuck', { pid: STALE_PID, createdAt: Date.now() - 3_600_000 }));
  let lock: ReturnType<typeof acquireLock> | undefined;
  const warnings = expectLockWarnings(() => {
    lock = acquireLock(dir, { sleep: () => undefined, hooks: { rename: (from, to) => { if (from === claim) throw transient('EBUSY'); fs.renameSync(from, to); } } });
  });
  assert.deepEqual(warnings.map((w) => w.code), ['GUARDSTACK_LOCK_CLAIM_CLEANUP_FAILED']);
  assert.ok(readLockOwner(claim), 'the claim is still on disk and still readable as ours');
  const ownerOfClaim = readLockOwner(claim);
  assert.equal(ownerOfClaim?.pid, process.pid);
  // the process is alive, so nobody else may take its claim (ownerStatus 'alive'); only the token-checked retry by this process removes it
  assert.equal(ownerStatus(ownerOfClaim ?? null, { isAlive: () => true, startKeyOf: () => null, host: os.hostname(), pidNs: ownerOfClaim?.pidNs ?? null }), 'alive');
  lock?.release();
  assert.equal(readLockOwner(claim)?.token, ownerOfClaim?.token, 'releasing the lock does not remove or replace the stranded claim');
  acquireLock(dir, { timeoutMs: 2000 }).release(); // the next request of this process retries exactly that claim
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ---- Hardening pass: graveyard sweep (.gone-*) and exclusive directory publication -----------------------------------------------------

// A lock held by a live process (so every acquisition ends in LockTimeoutError after running the sweep), with a clock that is two hours
// ahead of every file's mtime, so "old" is true for anything the tests create.
let contendWarnings: LockWarning[] = [];
function contendWithOldClock(dir: string, extra: Partial<LockOptions> = {}): unknown {
  const lockPath = path.join(dir, LOCK_DIR);
  if (!fs.existsSync(lockPath)) writeFileLock(lockPath, record('busy'));
  let t = Date.now() + 2 * 3_600_000;
  let result: unknown = null;
  resetCleanupWarnings(); // each staged scenario counts its own warnings against the per-process cap
  // a graveyard entry that cannot be judged is reported (GUARDSTACK_LOCK_GRAVE_PRESERVED); the tests below that stage one collect it here
  contendWarnings = expectLockWarnings(() => {
    try {
      acquireLock(dir, { timeoutMs: 60, now: () => (t += 20), sleep: () => undefined, isAlive: (pid) => pid === process.ppid, ...extra });
    } catch (error) {
      result = error;
    }
  });
  return result;
}
const ageOf = (p: string): void => {
  const old = new Date(Date.now() - 3 * 3_600_000);
  fs.utimesSync(p, old, old);
};
const graveName = (dir: string, n: number): string => path.join(dir, `${LOCK_DIR}.gone-${4000 + n}-${n.toString(16).padStart(8, '0')}`);
const tempName = (dir: string, n: number): string => path.join(dir, `${LOCK_DIR}.new-${5000 + n}-${n.toString(16).padStart(8, '0')}`);

test('an old unreadable .gone-* file is NEVER swept on age; the same entry named .new-* still is', () => {
  const dir = tmp();
  const bodies: Record<string, string> = { empty: '', garbage: 'not json', incomplete: '{}', oversized: JSON.stringify(record('big', { pad: 'x'.repeat(5000) })) };
  const graves: Array<[string, string]> = [];
  let n = 0;
  for (const [label, body] of Object.entries(bodies)) {
    const grave = graveName(dir, ++n);
    fs.writeFileSync(grave, body);
    ageOf(grave);
    graves.push([label, grave]);
  }
  const oldTemp = tempName(dir, 90);
  fs.writeFileSync(oldTemp, 'half written');
  ageOf(oldTemp);
  assert.ok(contendWithOldClock(dir) instanceof LockTimeoutError);
  for (const [label, grave] of graves) {
    assert.equal(fs.readFileSync(grave, 'utf8'), bodies[label], `the old unreadable graveyard file (${label}) is preserved, byte for byte`);
  }
  assert.equal(fs.existsSync(oldTemp), false, 'an old unreadable temporary is still removed: it was never a lock');
  assert.equal(readLockOwner(path.join(dir, LOCK_DIR))?.token, 'busy', 'the live lock was not touched');
  // keeping them is visible, once per entry, and says what to do
  assert.equal(contendWarnings.filter((w) => w.code === 'GUARDSTACK_LOCK_GRAVE_PRESERVED').length, graves.length);
  assert.ok(contendWarnings.every((w) => /delete it by hand/.test(w.message)));
  assert.ok(contendWarnings.every((w) => !w.message.includes('not json')), 'no record content in the message');
});

test('an old unreadable .gone-* directory is NEVER swept on age (empty, garbage record, oversized record, no record)', () => {
  const dir = tmp();
  const variants: Array<[string, (d: string) => void]> = [
    ['empty directory', () => undefined],
    ['garbage owner.json', (d) => fs.writeFileSync(path.join(d, 'owner.json'), 'not json')],
    ['oversized owner.json', (d) => fs.writeFileSync(path.join(d, 'owner.json'), JSON.stringify(record('big', { pad: 'x'.repeat(5000) })))],
    ['record-less directory with another file', (d) => fs.writeFileSync(path.join(d, 'something-else'), 'keep me')],
    ['owner.json is a directory', (d) => fs.mkdirSync(path.join(d, 'owner.json'))],
  ];
  const made: Array<[string, string]> = [];
  variants.forEach(([label, build], i) => {
    const grave = graveName(dir, i + 1);
    fs.mkdirSync(grave);
    build(grave);
    ageOf(grave);
    made.push([label, grave]);
  });
  const oldTemp = tempName(dir, 91);
  fs.mkdirSync(oldTemp);
  ageOf(oldTemp);
  assert.ok(contendWithOldClock(dir) instanceof LockTimeoutError);
  for (const [label, grave] of made) assert.ok(fs.statSync(grave).isDirectory(), `the old unreadable graveyard directory (${label}) is preserved`);
  assert.equal(fs.readFileSync(path.join(made[3]?.[1] as string, 'something-else'), 'utf8'), 'keep me');
  assert.equal(fs.existsSync(oldTemp), false, 'an old unreadable temporary directory is still removed');
});

test('a readable .gone-* entry is kept unless its owner is PROVABLY dead: alive, other host, other PID namespace, live-looking pid', () => {
  const cases: Array<[string, Record<string, unknown>, Partial<LockOptions>]> = [
    ['alive owner', record('alive'), {}],
    ['another host', record('elsewhere', { pid: STALE_PID, host: 'some-other-host' }), {}],
    ['another PID namespace', record('other-ns', { pid: STALE_PID, pidNs: 'pid:[111]' }), { pidNamespaceOf: () => 'pid:[222]' }],
    ['namespace recorded but unreadable here', record('no-ns-here', { pid: STALE_PID, pidNs: 'pid:[111]' }), { pidNamespaceOf: () => null }],
  ];
  cases.forEach(([label, owner, extra], i) => {
    const dir = tmp(); // one directory per case, so each stays within the per-process warning cap
    const file = graveName(dir, i + 1);
    const folder = graveName(dir, i + 21);
    writeFileLock(file, owner);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'owner.json'), JSON.stringify(owner));
    ageOf(file);
    ageOf(folder);
    assert.ok(contendWithOldClock(dir, extra) instanceof LockTimeoutError, label);
    assert.ok(fs.existsSync(file), `${label}: file graveyard entry preserved`);
    assert.ok(fs.existsSync(path.join(folder, 'owner.json')), `${label}: directory graveyard entry preserved`);
  });
});

test('a .gone-* entry whose owner is provably dead is still cleaned up (file and directory); a live one beside it is not', () => {
  const dir = tmp();
  const deadFile = graveName(dir, 1);
  const deadDir = graveName(dir, 2);
  const liveFile = graveName(dir, 3);
  const pidReused = graveName(dir, 4);
  writeFileLock(deadFile, record('dead-file', { pid: STALE_PID }));
  fs.mkdirSync(deadDir);
  fs.writeFileSync(path.join(deadDir, 'owner.json'), JSON.stringify(record('dead-dir', { pid: STALE_PID })));
  writeFileLock(liveFile, record('live'));
  writeFileLock(pidReused, record('reused', { startKey: 'boot:1' }));
  assert.ok(contendWithOldClock(dir, { startKeyOf: () => 'boot:2' }) instanceof LockTimeoutError);
  assert.equal(fs.existsSync(deadFile), false, 'dead owner (pid gone): removed');
  assert.equal(fs.existsSync(deadDir), false, 'dead owner (directory form): removed');
  assert.equal(fs.existsSync(pidReused), false, 'dead owner (pid reused by another process): removed');
  assert.equal(readLockOwner(liveFile)?.token, 'live', 'a live owner is preserved');
  assert.equal(readLockOwner(path.join(dir, LOCK_DIR))?.token, 'busy');
});

test('a .gone-* symbolic link is never followed or removed, whatever its age', () => {
  const dir = tmp();
  const elsewhere = path.join(dir, 'elsewhere');
  writeFileLock(elsewhere, record('behind-a-link', { pid: STALE_PID }));
  const grave = graveName(dir, 1);
  try {
    fs.symlinkSync(elsewhere, grave);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without the symlink privilege
    throw error;
  }
  assert.ok(contendWithOldClock(dir) instanceof LockTimeoutError);
  assert.ok(fs.lstatSync(grave).isSymbolicLink());
  assert.equal(readLockOwner(elsewhere)?.token, 'behind-a-link');
});

test('the hard-link probe names its throwaway files .new-*, so a crashed probe is swept like any temporary and never lands in the graveyard', () => {
  const dir = tmp();
  const seen: string[] = [];
  const error = withAlive(dir, true, { hooks: { platform: 'linux', link: (existing, target) => { seen.push(path.basename(target)); throw transient('EPERM'); } } });
  assert.ok(error instanceof LockTimeoutError === false, 'EPERM on POSIX with no link working here selects the directory fallback, which then succeeds');
  assert.ok(seen.length >= 2, 'the probe made its own link attempt');
  assert.equal(seen.filter((n) => n.includes('.gone-')).length, 0);
  assert.ok(seen.slice(1).every((n) => n.includes('.new-')));
});

// ---- exclusive directory publication ------------------------------------------------------------------------------------------------

const fallbackLink = (): void => { throw transient('ENOTSUP'); };
const inodeOf = (p: string): bigint => fs.lstatSync(p, { bigint: true }).ino;

test('directory fallback: an EMPTY directory that appears between the existence check and publication is never replaced', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  let planted: bigint | null = null;
  const result = withAlive(dir, true, {
    hooks: {
      link: fallbackLink,
      beforePublishDirectory: (target) => {
        if (planted !== null) return;
        fs.mkdirSync(target);
        planted = inodeOf(target);
      },
    },
  });
  assert.ok(planted !== null, 'the race was staged');
  assert.ok(result instanceof LockTimeoutError, 'the lock was not acquired over it');
  assert.ok(fs.statSync(lockPath).isDirectory());
  assert.equal(inodeOf(lockPath), planted, 'it is the very directory that was planted, not a replacement');
  assert.deepEqual(fs.readdirSync(lockPath), [], 'nothing was moved into it');
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR], 'no temporary is left behind');
});

test('directory fallback: files, non-empty directories, symlinks and newer locks that appear in that window are never overwritten', () => {
  const plant: Array<[string, (target: string) => void, (target: string) => void]> = [
    ['regular file', (t) => fs.writeFileSync(t, 'user data'), (t) => assert.equal(fs.readFileSync(t, 'utf8'), 'user data')],
    ['non-empty directory', (t) => { fs.mkdirSync(t); fs.writeFileSync(path.join(t, 'keep'), 'k'); }, (t) => assert.equal(fs.readFileSync(path.join(t, 'keep'), 'utf8'), 'k')],
    ['newer file lock', (t) => writeFileLock(t, record('newer-file')), (t) => assert.equal(readLockOwner(t)?.token, 'newer-file')],
    ['newer directory lock', (t) => { fs.mkdirSync(t); fs.writeFileSync(path.join(t, 'owner.json'), JSON.stringify(record('newer-dir'))); }, (t) => assert.equal(readLockOwner(t)?.token, 'newer-dir')],
  ];
  for (const [label, make, check] of plant) {
    const dir = tmp();
    const lockPath = path.join(dir, LOCK_DIR);
    const result = withAlive(dir, true, { hooks: { link: fallbackLink, beforePublishDirectory: (t) => { if (!fs.existsSync(t)) make(t); } } });
    assert.ok(result instanceof LockTimeoutError, label);
    check(lockPath);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== LOCK_DIR), [], `${label}: no temporary left behind`);
  }
  // a symbolic link (dangling and live)
  for (const dangling of [true, false]) {
    const dir = tmp();
    const lockPath = path.join(dir, LOCK_DIR);
    const aim = path.join(dir, 'aim');
    if (!dangling) fs.writeFileSync(aim, 'aim stays');
    let linked = true;
    const result = withAlive(dir, true, { hooks: { link: fallbackLink, beforePublishDirectory: (t) => { try { fs.symlinkSync(aim, t); } catch (error) { linked = false; if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; } } } });
    if (!linked) return; // Windows without the symlink privilege
    assert.ok(result instanceof LockTimeoutError);
    assert.ok(fs.lstatSync(lockPath).isSymbolicLink(), 'the link is still there');
    assert.equal(fs.existsSync(aim), !dangling, 'nothing was created through it');
    if (!dangling) assert.equal(fs.readFileSync(aim, 'utf8'), 'aim stays');
  }
});

test('directory fallback: the complete owner record is what becomes visible, and the lock works end to end', () => {
  const dir = tmp();
  let renamed: { from: string; to: string; body: string } | null = null;
  const lock = acquireLock(dir, {
    hooks: {
      link: fallbackLink,
      rename: (from, to) => { if (path.basename(to) === 'owner.json') renamed = { from, to, body: fs.readFileSync(from, 'utf8') }; fs.renameSync(from, to); },
    },
  });
  assert.ok(fs.statSync(lock.path).isDirectory());
  const seen = renamed as { from: string; to: string; body: string } | null;
  assert.ok(seen, 'the record was moved into the new directory');
  assert.equal(JSON.parse((seen as { body: string }).body).token, lock.token, 'the record was complete before it was moved');
  assert.equal(path.basename((seen as { to: string }).to), 'owner.json');
  assert.equal(readLockOwner(lock.path)?.token, lock.token);
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR]);
  lock.release();
  assert.equal(lock.outcome()?.status, 'released');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('directory fallback: a failure after the directory was made removes that (still empty) directory and says so; a foreign entry inside it is kept and reported', () => {
  // the record cannot be moved in: our empty directory is removed again, the original error surfaces
  let dir = tmp();
  assert.throws(
    () => acquireLock(dir, { sleep: () => undefined, hooks: { link: fallbackLink, rename: () => { throw Object.assign(new Error('boom'), { code: 'EIO' }); } } }),
    (e: NodeJS.ErrnoException) => e.code === 'EIO',
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'neither the directory nor the temporary file is left');

  // somebody put something into the directory meanwhile: rmdir refuses, the entry survives, and the leftover is reported (never silent)
  dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  const warnings = expectLockWarnings(() => {
    assert.throws(
      () => acquireLock(dir, {
        sleep: () => undefined,
        hooks: { link: fallbackLink, rename: () => { fs.writeFileSync(path.join(lockPath, 'foreign'), 'f'); throw Object.assign(new Error('boom'), { code: 'EIO' }); } },
      }),
      (e: NodeJS.ErrnoException) => e.code === 'EIO',
    );
  });
  assert.equal(fs.readFileSync(path.join(lockPath, 'foreign'), 'utf8'), 'f', 'the foreign entry was not removed');
  assert.deepEqual(warnings.map((w) => w.code), ['GUARDSTACK_LOCK_CLEANUP_FAILED']);
  assert.match(warnings[0]?.message ?? '', /could not be removed/);
});

test('putting a displaced directory lock back never replaces an empty directory that appeared meanwhile', () => {
  const dir = tmp();
  const lockPath = path.join(dir, LOCK_DIR);
  let armed = false;
  let planted: bigint | null = null;
  const reports: ReleaseOutcome[] = [];
  const lock = acquireLock(dir, {
    onReleaseFailure: (o) => reports.push(o),
    hooks: {
      link: fallbackLink,
      beforeRemove: (target) => {
        // somebody else's newer lock directory takes the path just before we move ours aside
        fs.rmSync(target, { recursive: true, force: true });
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'owner.json'), JSON.stringify(record('newer-dir')));
        armed = true;
      },
      mkdir: (target) => {
        // the instant between "the path is free" and putting the lock back: an empty directory appears there
        if (armed && planted === null) { fs.mkdirSync(target); planted = inodeOf(target); }
        fs.mkdirSync(target, { mode: 0o700 });
      },
    },
  });
  lock.release();
  assert.ok(planted !== null, 'the race was staged');
  assert.equal(lock.outcome()?.status, 'failed', 'it could not be put back, and that is reported, not hidden');
  assert.equal(reports.length, 1);
  assert.equal(inodeOf(lockPath), planted, 'the empty directory that appeared was not replaced');
  const graves = fs.readdirSync(dir).filter((n) => n.includes('.gone-'));
  assert.equal(graves.length, 1);
  assert.equal(readLockOwner(path.join(dir, graves[0] as string))?.token, 'newer-dir', 'the displaced lock is preserved intact in the graveyard');
});

// ---- Orphaned empty lock directory (directory fallback): recovery only on proof ---------------------------------------------------------

const pendingName = (dir: string, n: number): string => path.join(dir, `${LOCK_DIR}.pending-${6000 + n}-${n.toString(16).padStart(8, '0')}`);
const lockDirPath = (dir: string): string => path.join(dir, LOCK_DIR);
const ORPHAN_OPTS = { timeoutMs: 60, sleep: () => undefined, isAlive: (pid: number) => pid === process.ppid } as const;
const stage = (dir: string, declarations: Array<Record<string, unknown> | string>): string => {
  fs.mkdirSync(lockDirPath(dir));
  declarations.forEach((d, i) => fs.writeFileSync(pendingName(dir, i + 1), typeof d === 'string' ? d : JSON.stringify(d)));
  return lockDirPath(dir);
};

test('an empty lock directory with a provably dead publisher declaration is recovered, and the consumed declaration is removed', () => {
  const dir = tmp();
  stage(dir, [record('crashed-publisher', { pid: STALE_PID })]);
  const lock = acquireLock(dir, ORPHAN_OPTS);
  assert.equal(readLockOwner(lock.path)?.token, lock.token, 'the lock was acquired');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.pending-')), [], 'the dead declaration was removed with the directory it vouched for');
  lock.release();
});

test('an empty lock directory is NOT recovered without proof: no declaration, a live one, an unreadable one, or a live one beside a dead one', () => {
  const cases: Array<[string, Array<Record<string, unknown> | string>]> = [
    ['no declaration', []],
    ['a live publisher', [record('live-publisher')]],
    ['an unreadable declaration', ['not json']],
    ['an empty declaration', ['']],
    ['another host', [record('elsewhere', { pid: STALE_PID, host: 'some-other-host' })]],
    ['a dead one beside a live one', [record('dead', { pid: STALE_PID }), record('alive')]],
    ['a dead one beside an unreadable one', [record('dead', { pid: STALE_PID }), 'garbage']],
  ];
  for (const [label, declarations] of cases) {
    const dir = tmp();
    const empty = stage(dir, declarations);
    const before = fs.lstatSync(empty, { bigint: true }).ino;
    assert.throws(() => acquireLock(dir, ORPHAN_OPTS), LockTimeoutError, label);
    assert.equal(fs.lstatSync(empty, { bigint: true }).ino, before, `${label}: the empty directory was left alone`);
    assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.pending-')).length, declarations.length, `${label}: no declaration was removed while it could still be the proof`);
  }
});

test('a directory that is not empty is never treated as an orphan, whatever declarations exist', () => {
  const dir = tmp();
  const lockPath = stage(dir, [record('crashed-publisher', { pid: STALE_PID })]);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(record('live-holder')));
  assert.throws(() => acquireLock(dir, ORPHAN_OPTS), LockTimeoutError);
  assert.equal(readLockOwner(lockPath)?.token, 'live-holder');
  const unreadable = tmp();
  const bad = stage(unreadable, [record('crashed-publisher', { pid: STALE_PID })]);
  fs.writeFileSync(path.join(bad, 'owner.json'), 'not json');
  assert.throws(() => acquireLock(unreadable, ORPHAN_OPTS), LockTimeoutError);
  assert.equal(fs.readFileSync(path.join(bad, 'owner.json'), 'utf8'), 'not json', 'a record-less lock with an unreadable record is still left alone');
});

test('a record that appears in the empty directory while it is being reclaimed is never lost (rmdir refuses a directory that holds anything)', () => {
  const dir = tmp();
  const lockPath = stage(dir, [record('crashed-publisher', { pid: STALE_PID })]);
  let planted = false;
  assert.throws(
    () => acquireLock(dir, { ...ORPHAN_OPTS, hooks: { afterReclaimClaim: () => { if (!planted) { planted = true; fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify(record('late-owner'))); } } } }),
    LockTimeoutError,
  );
  assert.ok(planted);
  assert.equal(readLockOwner(lockPath)?.token, 'late-owner');
});

test('the directory fallback writes its declaration before it makes the directory, and removes it once the lock is published', () => {
  const dir = tmp();
  let atMkdir: { declarations: string[]; token: unknown } | null = null;
  const lock = acquireLock(dir, {
    hooks: {
      link: fallbackLink,
      mkdir: (target) => {
        const declarations = fs.readdirSync(dir).filter((n) => n.includes('.pending-'));
        atMkdir = { declarations, token: declarations[0] ? JSON.parse(fs.readFileSync(path.join(dir, declarations[0]), 'utf8')).token : null };
        fs.mkdirSync(target, { mode: 0o700 });
      },
    },
  });
  const seen = atMkdir as { declarations: string[]; token: unknown } | null;
  assert.equal(seen?.declarations.length, 1, 'the declaration existed before the directory');
  assert.equal(seen?.token, lock.token, 'and it names this publisher');
  assert.deepEqual(fs.readdirSync(dir), [LOCK_DIR], 'nothing but the lock is left once it is published');
  lock.release();
});

test('when the empty directory made for the lock cannot be removed after a failure, its declaration is kept as the proof', () => {
  const dir = tmp();
  const lockPath = lockDirPath(dir);
  expectLockWarnings(() => {
    assert.throws(
      () => acquireLock(dir, { sleep: () => undefined, hooks: { link: fallbackLink, rename: () => { fs.writeFileSync(path.join(lockPath, 'foreign'), 'f'); throw Object.assign(new Error('boom'), { code: 'EIO' }); } } }),
      (e: NodeJS.ErrnoException) => e.code === 'EIO',
    );
  });
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.pending-')).length, 1);
});

// The module a child process imports. An ES module import needs a file: URL: a raw Windows path such as D:\x\lock.ts is read as a URL with the
// scheme "d:" and fails with ERR_UNSUPPORTED_ESM_URL_SCHEME before any code runs. Resolved from this file, not from the working directory.
const LOCK_MODULE_URL = pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', 'integrations', 'lock.ts')).href;

test('END TO END: a publisher killed between making the lock directory and writing its record leaves an orphan that the next process recovers', () => {
  const dir = tmp();
  const markers = tmp(); // outside `dir`, so the markers can never look like lock debris
  const reached = path.join(markers, 'reached-crash-point.json');
  const survived = path.join(markers, 'survived-the-kill');
  const completed = path.join(markers, 'acquire-returned');
  const lockPath = lockDirPath(dir);
  const script = `
    import fs from 'node:fs';
    import { acquireLock } from ${JSON.stringify(LOCK_MODULE_URL)};
    const dir = ${JSON.stringify(dir)};
    const lockPath = ${JSON.stringify(lockPath)};
    acquireLock(dir, { hooks: {
      link: () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); },
      // This hook runs in publishDirectory AFTER mkdir made the lock directory and BEFORE the record is moved into it. The marker is written
      // from inside it, so it exists only if the child really got there, and it records what the child saw at that instant.
      rename: (from, to) => {
        fs.writeFileSync(${JSON.stringify(reached)}, JSON.stringify({
          pid: process.pid,
          from,
          to,
          lockIsDirectory: fs.lstatSync(lockPath).isDirectory(),
          lockEntries: fs.readdirSync(lockPath),
          recordStillStaged: fs.existsSync(from),
          pending: fs.readdirSync(dir).filter((n) => n.includes('.pending-')),
        }));
        process.kill(process.pid, 'SIGKILL');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); // termination can lag on Windows: never run on after a kill
        fs.writeFileSync(${JSON.stringify(survived)}, 'still running after SIGKILL');
      },
    } });
    fs.writeFileSync(${JSON.stringify(completed)}, 'acquireLock returned');
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  const why = (): string => JSON.stringify({ status: child.status, signal: child.signal, pid: child.pid, spawnError: child.error?.message ?? null, stdout: child.stdout.slice(-2000), stderr: child.stderr.slice(-2000) }, null, 2);

  // 1. the child reached the intended crash point (a module-loading or syntax failure would leave no marker, and is reported with its stderr)
  assert.equal(child.error, undefined, `the child could not be run to completion:\n${why()}`);
  assert.ok(fs.existsSync(reached), `the child never reached the crash point (it failed earlier, e.g. while loading the module):\n${why()}`);
  const seen = JSON.parse(fs.readFileSync(reached, 'utf8')) as { pid: number; from: string; to: string; lockIsDirectory: boolean; lockEntries: string[]; recordStillStaged: boolean; pending: string[] };
  assert.equal(seen.pid, child.pid, `the marker was written by the child process itself:\n${why()}`);
  assert.equal(seen.to, path.join(lockPath, 'owner.json'), 'the crash point is the move of the record into the lock directory');
  assert.equal(path.dirname(seen.from), dir, 'from the staging file beside the lock');
  assert.ok(path.basename(seen.from).startsWith(`${LOCK_DIR}.new-`), 'which is the private temporary record');
  assert.equal(seen.lockIsDirectory, true, 'at that instant the lock directory already existed');
  assert.deepEqual(seen.lockEntries, [], 'and was empty: the owner record was not yet published');
  assert.equal(seen.recordStillStaged, true, 'with the record still waiting in its temporary file');
  assert.equal(seen.pending.length, 1, 'and the publisher had already declared itself');

  // 2. the child was terminated there: it neither ran on after the kill nor returned from acquireLock, and its exit says it was killed
  assert.equal(fs.existsSync(survived), false, `the child kept running after SIGKILL:\n${why()}`);
  assert.equal(fs.existsSync(completed), false, `acquireLock returned in the child:\n${why()}`);
  const killed = child.signal === 'SIGKILL' || (process.platform === 'win32' && child.status !== null && child.status !== 0); // Windows has no signals: TerminateProcess gives a non-zero exit code
  assert.ok(killed, `the child was terminated abnormally:\n${why()}`);

  // 3. what the dead publisher left: the empty orphan and its declaration, which names that very process
  assert.ok(fs.lstatSync(lockPath).isDirectory(), `it left the lock directory behind:\n${why()}`);
  assert.deepEqual(fs.readdirSync(lockPath), [], 'empty');
  const declarations = fs.readdirSync(dir).filter((n) => n.includes('.pending-'));
  assert.equal(declarations.length, 1, 'with its declaration beside it');
  const declared = JSON.parse(fs.readFileSync(path.join(dir, declarations[0] as string), 'utf8')) as { pid: number };
  assert.equal(declared.pid, child.pid, 'and the declaration names the killed child');

  // 4. the next process recovers it. The real liveness check, no test doubles: the child is gone
  const lock = acquireLock(dir, { timeoutMs: 5_000 });
  try {
    assert.equal(readLockOwner(lock.path)?.token, lock.token, 'the next process recovered it');
    assert.equal(readLockOwner(lock.path)?.pid, process.pid, 'and the lock is now ours, not the dead child');
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.pending-')), [], 'the dead declaration was consumed with the orphan it vouched for');
  } finally {
    lock.release();
  }
});

// ---- Unreadable moved-aside lock that is provably ours -----------------------------------------------------------------------------------

test('a lock moved aside whose record became unreadable is removed when it is the very inode that was verified as ours', () => {
  const dir = tmp();
  const lock = acquireLock(dir, {
    hooks: {
      // a scanner or sharing violation: after the move the record can no longer be read (same inode, content now unreadable)
      rename: (from, to) => { fs.renameSync(from, to); if (to.includes('.gone-')) fs.writeFileSync(to, 'unreadable now'); },
    },
  });
  lock.release();
  assert.equal(lock.outcome()?.status, 'released', 'released, not stranded');
  assert.deepEqual(fs.readdirSync(dir), [], 'no graveyard entry is left behind');
});

test('an unreadable moved-aside lock that is a DIFFERENT inode than the one verified is never removed', () => {
  const dir = tmp();
  const lockPath = lockDirPath(dir);
  const reports: ReleaseOutcome[] = [];
  const lock = acquireLock(dir, {
    onReleaseFailure: (o) => reports.push(o),
    hooks: {
      // the moved-aside entry is replaced by another file (a different inode) whose record is unreadable
      rename: (from, to) => {
        fs.renameSync(from, to);
        if (to.includes('.gone-')) { fs.rmSync(to); fs.writeFileSync(to, 'somebody else'); }
      },
    },
  });
  lock.release();
  assert.equal(lock.outcome()?.status, 'failed', 'it cannot be proven ours, so it is not a success');
  assert.equal(reports.length, 1, 'and the failure is reported');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'somebody else', 'the unverifiable file was put back, not deleted');
});

// ---- Audit pass: declaration integrity, orphaned claim, restoration declares itself ---------------------------------------------------------

const claimPendingName = (dir: string, n: number): string => path.join(dir, `${LOCK_DIR}.reclaim.pending-${7000 + n}-${n.toString(16).padStart(8, '0')}`);
const deadDeclaration = (token: string): string => JSON.stringify(record(token, { pid: STALE_PID }));

test('a declaration that is not a plain file proves nothing: a symbolic link, or a directory holding a forged record', () => {
  // directory "declaration" with a forged dead owner.json inside
  let dir = tmp();
  const emptyA = stage(dir, []);
  fs.mkdirSync(pendingName(dir, 1));
  fs.writeFileSync(path.join(pendingName(dir, 1), 'owner.json'), deadDeclaration('forged'));
  const inoA = fs.lstatSync(emptyA, { bigint: true }).ino;
  assert.throws(() => acquireLock(dir, ORPHAN_OPTS), LockTimeoutError);
  assert.equal(fs.lstatSync(emptyA, { bigint: true }).ino, inoA, 'the empty directory is left alone');
  assert.ok(fs.statSync(pendingName(dir, 1)).isDirectory(), 'and the forged declaration is not consumed');

  // symbolic link to a file that holds a dead record
  dir = tmp();
  const emptyB = stage(dir, []);
  const target = path.join(dir, 'elsewhere.json');
  const forged = deadDeclaration('behind-a-link');
  fs.writeFileSync(target, forged);
  try {
    fs.symlinkSync(target, pendingName(dir, 1));
  } catch (error) {
    if (['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) return; // symlinks unavailable here
    throw error;
  }
  assert.throws(() => acquireLock(dir, ORPHAN_OPTS), LockTimeoutError);
  assert.ok(fs.statSync(emptyB).isDirectory());
  assert.ok(fs.lstatSync(pendingName(dir, 1)).isSymbolicLink(), 'the link is not followed, consumed or removed');
  assert.equal(fs.readFileSync(target, 'utf8'), forged);
});

test('a dead declaration written for the reclaim CLAIM is not a declaration for the lock', () => {
  const dir = tmp();
  const empty = stage(dir, []);
  fs.writeFileSync(claimPendingName(dir, 1), deadDeclaration('claim-publisher'));
  assert.throws(() => acquireLock(dir, ORPHAN_OPTS), LockTimeoutError);
  assert.ok(fs.statSync(empty).isDirectory(), 'the lock directory is not taken for an orphan on a claim declaration');
  assert.equal(fs.existsSync(claimPendingName(dir, 1)), false, 'a dead declaration with no empty directory to vouch for is just swept');
});

test('only the declarations that made up the proof are discarded: one written by a live publisher meanwhile survives', () => {
  const dir = tmp();
  stage(dir, [record('crashed-publisher', { pid: STALE_PID })]);
  const live = pendingName(dir, 9);
  const lock = acquireLock(dir, {
    ...ORPHAN_OPTS,
    hooks: { afterOrphanRemoved: () => fs.writeFileSync(live, JSON.stringify(record('live-publisher'))) },
  });
  assert.equal(readLockOwner(lock.path)?.token, lock.token, 'the orphan was recovered and the lock acquired');
  assert.equal(fs.existsSync(pendingName(dir, 1)), false, 'the declaration that proved it was consumed');
  assert.equal(JSON.parse(fs.readFileSync(live, 'utf8')).token, 'live-publisher', 'the live publisher declaration was not discarded');
  lock.release();
});

test('an orphaned reclaim claim (empty directory + dead declaration) no longer blocks recovery of a dead lock; without the proof it still does', () => {
  // proof present: a dead lock FILE and an orphaned claim directory
  let dir = tmp();
  writeFileLock(lockDirPath(dir), record('dead-holder', { pid: STALE_PID }));
  fs.mkdirSync(`${lockDirPath(dir)}.reclaim`);
  fs.writeFileSync(claimPendingName(dir, 1), deadDeclaration('crashed-claimer'));
  const lock = acquireLock(dir, ORPHAN_OPTS);
  assert.equal(readLockOwner(lock.path)?.token, lock.token, 'the dead lock was recovered');
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), [], 'the orphaned claim and its declaration are gone');

  // no proof: no declaration, or a live one
  for (const declarations of [[], [JSON.stringify(record('live-claimer'))]]) {
    dir = tmp();
    writeFileLock(lockDirPath(dir), record('dead-holder', { pid: STALE_PID }));
    fs.mkdirSync(`${lockDirPath(dir)}.reclaim`);
    declarations.forEach((d, i) => fs.writeFileSync(claimPendingName(dir, i + 1), d));
    assert.throws(() => acquireLock(dir, ORPHAN_OPTS), LockTimeoutError);
    assert.ok(fs.statSync(`${lockDirPath(dir)}.reclaim`).isDirectory(), 'the claim directory is left alone');
    assert.equal(readLockOwner(lockDirPath(dir))?.token, 'dead-holder', 'and the dead lock is not touched behind it');
  }
});

test('restoring a displaced directory lock declares itself: a stale dead declaration cannot make that live, briefly empty directory look orphaned', () => {
  const dir = tmp();
  const lockPath = lockDirPath(dir);
  fs.writeFileSync(pendingName(dir, 1), deadDeclaration('some-crashed-publisher')); // stale evidence from an unrelated dead publisher
  let armed = false;
  let competitor: unknown = 'not run';
  let emptyInode: bigint | null = null;
  let declaredDuringRestore = 0;
  const reports: ReleaseOutcome[] = [];
  const lock = acquireLock(dir, {
    onReleaseFailure: (o) => reports.push(o),
    hooks: {
      link: fallbackLink,
      beforeRemove: (target) => {
        fs.rmSync(target, { recursive: true, force: true }); // somebody else's newer lock directory takes the path
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'owner.json'), JSON.stringify(record('newer-dir')));
        armed = true;
      },
      rename: (from, to) => {
        if (armed && path.basename(to) === 'owner.json') {
          // the restoring process is mid-restoration: the directory exists and is EMPTY. Another process contends right now.
          emptyInode = fs.lstatSync(lockPath, { bigint: true }).ino;
          declaredDuringRestore = fs.readdirSync(dir).filter((n) => n.includes('.pending-')).length;
          try {
            acquireLock(dir, { timeoutMs: 40, sleep: () => undefined });
            competitor = 'ACQUIRED';
          } catch (error) {
            competitor = error;
          }
          assert.equal(fs.lstatSync(lockPath, { bigint: true }).ino, emptyInode, 'the empty directory was not removed under the restorer');
        }
        fs.renameSync(from, to);
      },
    },
  });
  lock.release();
  assert.ok(competitor instanceof LockTimeoutError, 'the competitor could not acquire or reclaim the directory while it was being restored');
  assert.equal(declaredDuringRestore, 2, 'the stale declaration AND the restorer own declaration were there');
  assert.equal(readLockOwner(lockPath)?.token, 'newer-dir', 'the displaced lock was restored intact');
  assert.equal(lock.outcome()?.status, 'lost');
  assert.deepEqual(reports, []);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.pending-') && n !== path.basename(pendingName(dir, 1))), [], 'the restorer declaration is removed once it is done');
});
