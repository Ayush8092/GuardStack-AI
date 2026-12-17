import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup } from '../src/integrations/engine.js';
import { canonicalFilePath, fileLockPath, lockClientFiles } from '../src/integrations/file-lock.js';
import { LockTimeoutError, lockDefaults, lockPathIsHeldHere, pidNamespace, processStartKey } from '../src/integrations/lock.js';
import { loadState } from '../src/integrations/state.js';
import type { ClientId, Env, SetupOptions } from '../src/integrations/types.js';

// M6: cross-process coordination of CLIENT-FILE edits (src/integrations/file-lock.ts, engine.ts). Two kinds of test:
//  - real child processes (test/fixtures/m6-client-worker.mts) held at exact points with barrier files, so no outcome depends on timing;
//  - in-process tests for failures that need no second process.
// The only negative waits are the bounded safety timeouts that stop a broken test from hanging.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m6c-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const WORKER = path.resolve(import.meta.dirname, 'fixtures', 'm6-client-worker.mts');
type Result = Record<string, unknown> & { blocked: string | null; failed: string | null; stateProblem: string | null };
type Job = { name: string; op: 'setup' | 'remove'; client: ClientId; hold?: boolean; lockTimeoutMs?: number; waitForPreviewGo?: boolean };

type Repo = { root: string; home: string; sync: string; env: Env; agents: string };
function repo(userAgents?: string): Repo {
  const root = tmp();
  const home = tmp();
  const sync = tmp();
  const cli = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  const agents = path.join(root, 'AGENTS.md');
  if (userAgents !== undefined) fs.writeFileSync(agents, userAgents);
  return { root, home, sync, agents, env: { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) } };
}

class Worker {
  private out = '';
  private err = '';
  readonly done: Promise<{ code: number | null; result: Result | null; stderr: string }>;
  constructor(private readonly r: Repo, private readonly job: Job) {
    const child = spawn(process.execPath, ['--import', 'tsx', WORKER], { env: { ...process.env, GUARDIAN_WORKER: JSON.stringify({ ...job, root: r.root, home: r.home, sync: r.sync, scope: 'project' }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d: Buffer) => (this.out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (this.err += d.toString()));
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    killer.unref();
    this.done = new Promise((resolve) =>
      child.on('close', (code) => {
        clearTimeout(killer);
        const line = this.out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
        resolve({ code, result: line ? (JSON.parse(line) as Result) : null, stderr: this.err });
      }),
    );
  }
  private file = (suffix: string): string => path.join(this.r.sync, `${this.job.name}.${suffix}`);
  async reached(suffix: 'started' | 'previewed' | 'locked'): Promise<void> {
    const end = Date.now() + 45_000;
    while (!fs.existsSync(this.file(suffix))) {
      if (Date.now() > end) throw new Error(`worker ${this.job.name} never reached ${suffix}; stderr: ${this.err}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  release(suffix: 'go' | 'previewgo' = 'go'): void {
    fs.writeFileSync(this.file(suffix), '1');
  }
}

const opts = (): SetupOptions => ({ scope: 'project', mode: 'automatic', launcher: 'path', mcp: true, instructions: true });
const install = (r: Repo, id: ClientId): ReturnType<typeof applySetup> => applySetup(ADAPTERS[id], opts(), r.env, previewSetup(ADAPTERS[id], opts(), r.env));
const uninstall = (r: Repo, id: ClientId): ReturnType<typeof applyRemoval> => applyRemoval(ADAPTERS[id], r.env, previewRemoval(ADAPTERS[id], r.env));
const BEGIN = 'BEGIN GUARDSTACK AI';
const count = (text: string, needle: string): number => text.split(needle).length - 1;
const recorded = (r: Repo): string[] => {
  const s = loadState(r.root);
  assert.ok(s?.ok, 'the state record is readable');
  return Object.keys(s.state.clients).sort();
};
const noLocksLeft = (r: Repo): void => {
  const dir = path.join(r.root, '.guardian', 'locks');
  const left = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.deepEqual(left, [], 'no client-file lock directory is left behind');
};
const USER = '# My project\n\nRules I wrote.\n\n- keep this\n';

describe('setup of two clients that share AGENTS.md', () => {
  test('Codex and Cursor set up at the same time, in separate processes: one block, both recorded, user text untouched', async () => {
    const r = repo(USER);
    const a = new Worker(r, { name: 'codex', op: 'setup', client: 'codex', hold: true });
    await a.reached('locked'); // Codex holds every one of its file locks, AGENTS.md included
    const b = new Worker(r, { name: 'cursor', op: 'setup', client: 'cursor', lockTimeoutMs: 30_000 });
    await b.reached('previewed'); // Cursor planned from the file as it is NOW (no block yet), before Codex has written anything
    assert.equal(fs.readFileSync(r.agents, 'utf8'), USER, 'nothing has been written while the first process holds the locks');
    a.release();
    const [ra, rb] = await Promise.all([a.done, b.done]);
    assert.equal(ra.code, 0, ra.stderr);
    assert.equal(rb.code, 0, rb.stderr);
    assert.equal(ra.result?.failed, null);
    assert.equal(rb.result?.failed, null, 'Cursor\'s stale preview was reconciled, not refused: the other process had already written the same block');
    assert.equal(rb.result?.blocked, null);
    const text = fs.readFileSync(r.agents, 'utf8');
    assert.equal(count(text, BEGIN), 1, 'exactly one block');
    assert.ok(text.startsWith(USER), 'the user\'s text is byte for byte where it was');
    assert.deepEqual(recorded(r), ['codex', 'cursor']);
    noLocksLeft(r);
  });
});

describe('removal of two clients that share AGENTS.md', () => {
  const seeded = (): Repo => {
    const r = repo(USER);
    assert.equal(install(r, 'codex').failed, null);
    assert.equal(install(r, 'cursor').failed, null);
    assert.deepEqual(recorded(r), ['codex', 'cursor']);
    assert.equal(count(fs.readFileSync(r.agents, 'utf8'), BEGIN), 1);
    return r;
  };

  test('Codex and Cursor removed concurrently: neither sees the other as "still there"; the block is not orphaned and the user\'s text survives', async () => {
    const r = seeded();
    const a = new Worker(r, { name: 'codex', op: 'remove', client: 'codex', hold: true });
    await a.reached('locked');
    const b = new Worker(r, { name: 'cursor', op: 'remove', client: 'cursor', lockTimeoutMs: 30_000 });
    await b.reached('previewed');
    a.release();
    const [ra, rb] = await Promise.all([a.done, b.done]);
    assert.equal(ra.code, 0, ra.stderr);
    assert.equal(rb.code, 0, rb.stderr);
    // Cursor planned while Codex was still recorded, so its PREVIEW kept the shared block; the decision was made again under the lock.
    assert.ok((rb.result?.previewActions as string[]).includes('instructions:kept-shared'), JSON.stringify(rb.result));
    assert.ok((rb.result?.done as string[]).includes('instructions'), 'and the block was removed by the process that was last');
    assert.equal(ra.result?.failed, null);
    assert.equal(rb.result?.failed, null);
    assert.equal(fs.readFileSync(r.agents, 'utf8'), USER, 'AGENTS.md is exactly what the user had: no orphaned block, no lost text');
    assert.deepEqual(recorded(r), []);
    noLocksLeft(r);
  });

  test('one client removed while the other stays installed: the shared block and the other client\'s entries are retained', () => {
    const r = seeded();
    const removed = uninstall(r, 'codex');
    assert.equal(removed.failed, null);
    assert.equal(count(fs.readFileSync(r.agents, 'utf8'), BEGIN), 1, 'Cursor still owns the block');
    assert.deepEqual(recorded(r), ['cursor']);
    assert.ok(fs.existsSync(path.join(r.root, '.cursor', 'mcp.json')), 'Cursor\'s own files are untouched');
    assert.equal(fs.readFileSync(path.join(r.root, '.codex', 'config.toml'), 'utf8').includes('codeguardian'), false, 'Codex\'s own entries are gone (the file itself is kept: uninstall never deletes a client file)');
    assert.equal(uninstall(r, 'cursor').failed, null);
    assert.equal(fs.readFileSync(r.agents, 'utf8'), USER);
    assert.deepEqual(recorded(r), []);
  });
});

describe('a change made by someone else during the operation is never overwritten', () => {
  test('a user edit to AGENTS.md while Codex setup holds its locks: the file keeps the edit and what Codex had already written is put back', async () => {
    const r = repo(USER);
    const a = new Worker(r, { name: 'codex', op: 'setup', client: 'codex', hold: true });
    await a.reached('locked');
    // The user (or any program that ignores the advisory lock) edits the file after the operation's first read.
    const edited = `${USER}- added while setup was running\n`;
    fs.writeFileSync(r.agents, edited);
    a.release();
    const { code, result, stderr } = await a.done;
    assert.equal(code, 0, stderr);
    assert.match(String(result?.failed), /changed after the preview/);
    assert.equal(fs.readFileSync(r.agents, 'utf8'), edited, 'the user\'s edit is byte for byte intact');
    assert.equal(fs.existsSync(path.join(r.root, '.codex', 'hooks.json')), false, 'a file Codex setup had created before the failure was put back');
    assert.equal(fs.existsSync(path.join(r.root, '.codex', 'config.toml')), false);
    assert.equal(loadState(r.root), null, 'no record of a client that was not installed');
    noLocksLeft(r);
  });

  test('a user edit to the shared file while a removal holds its locks is refused, not overwritten', async () => {
    const r = repo(USER);
    assert.equal(install(r, 'codex').failed, null);
    const a = new Worker(r, { name: 'codex', op: 'remove', client: 'codex', hold: true });
    await a.reached('locked');
    const edited = fs.readFileSync(r.agents, 'utf8').replace('Rules I wrote.', 'Rules I wrote, then changed.');
    fs.writeFileSync(r.agents, edited);
    a.release();
    const { result } = await a.done;
    assert.match(String(result?.failed), /changed after the preview/);
    assert.equal(fs.readFileSync(r.agents, 'utf8'), edited);
  });
});

describe('lock timeout and stale-lock recovery', () => {
  test('a client-file lock held by a live process times out in bounded time and nothing was written', async () => {
    const r = repo(USER);
    const held = lockClientFiles({ root: r.root, home: r.home }, [r.agents]); // this (live) process owns the AGENTS.md lock
    try {
      const w = new Worker(r, { name: 'codex', op: 'setup', client: 'codex', lockTimeoutMs: 300 });
      const { code, result, stderr } = await w.done;
      assert.equal(code, 0, stderr);
      assert.match(String(result?.blocked), /nothing was written/);
      assert.match(String(result?.blocked), /AGENTS\.md/);
      assert.match(String(result?.blocked), /No client file and no record was changed/);
      assert.equal(fs.readFileSync(r.agents, 'utf8'), USER);
      assert.equal(fs.existsSync(path.join(r.root, '.codex')), false, 'no other client file was written either');
      assert.equal(fs.existsSync(path.join(r.root, '.guardian', 'integrations.json')), false);
      assert.ok(fs.existsSync(fileLockPath({ root: r.root, home: r.home }, r.agents)), 'the live owner\'s lock is untouched');
    } finally {
      held.release();
    }
  });

  const plantLock = (r: Repo, owner: Record<string, unknown>): string => {
    const lock = fileLockPath({ root: r.root, home: r.home }, r.agents);
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner));
    return lock;
  };
  const deadPid = async (): Promise<number> => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const pid = child.pid as number;
    await new Promise((resolve) => child.on('close', resolve));
    return pid;
  };

  test('a lock whose owner is PROVABLY gone (same host, same PID namespace, dead pid) is recovered and setup proceeds', async () => {
    const r = repo(USER);
    const pid = await deadPid();
    const ns = pidNamespace();
    plantLock(r, { pid, host: os.hostname(), token: 'gone', createdAt: Date.now(), ...(ns ? { pidNs: ns } : {}) });
    const w = new Worker(r, { name: 'codex', op: 'setup', client: 'codex', lockTimeoutMs: 10_000 });
    const { code, result, stderr } = await w.done;
    assert.equal(code, 0, stderr);
    assert.equal(result?.blocked, null, JSON.stringify(result));
    assert.equal(result?.failed, null);
    assert.equal(count(fs.readFileSync(r.agents, 'utf8'), BEGIN), 1);
  });

  test('a lock is never reclaimed by age: an OLD lock whose owner is alive, on another host, in another PID namespace, or unreadable fails closed', async () => {
    const hourAgo = Date.now() - 3_600_000;
    const cases: [string, Record<string, unknown> | null][] = [
      ['live owner', { pid: process.pid, host: os.hostname(), token: 'live', createdAt: hourAgo, ...(processStartKey(process.pid) ? { startKey: processStartKey(process.pid) } : {}) }],
      ['another host', { pid: 424242, host: 'some-other-host', token: 'remote', createdAt: hourAgo }],
      ['another PID namespace', { pid: 424242, host: os.hostname(), token: 'ns', createdAt: hourAgo, pidNs: 'pid:[4026539999]' }],
      ['no owner record', null],
    ];
    for (const [label, owner] of cases) {
      const r = repo(USER);
      const lock = fileLockPath({ root: r.root, home: r.home }, r.agents);
      fs.mkdirSync(lock, { recursive: true });
      if (owner) fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner));
      fs.utimesSync(lock, new Date(hourAgo), new Date(hourAgo));
      const w = new Worker(r, { name: 'codex', op: 'setup', client: 'codex', lockTimeoutMs: 300 });
      const { result } = await w.done;
      assert.match(String(result?.blocked), /nothing was written/, label);
      assert.ok(fs.existsSync(lock), `${label}: the lock was left alone`);
      assert.equal(fs.readFileSync(r.agents, 'utf8'), USER, label);
    }
  });
});

describe('lock mechanics (in process)', () => {
  test('locks are taken in one sorted order under one deadline; a timeout releases the locks already taken', () => {
    const r = repo(USER);
    const env = { root: r.root, home: r.home };
    const a = path.join(r.root, 'a.json');
    const b = path.join(r.root, 'b.json');
    const [first, second] = [fileLockPath(env, a), fileLockPath(env, b)].sort();
    // The file that sorts SECOND is locked by another live process (a planted owner record: this process's own locks would be re-entrant).
    fs.mkdirSync(second as string, { recursive: true });
    fs.writeFileSync(path.join(second as string, 'owner.json'), JSON.stringify({ pid: process.ppid, host: os.hostname(), token: 'other', createdAt: Date.now() }));
    let t = 0;
    assert.throws(() => lockClientFiles(env, [a, b], { timeoutMs: 100, lock: { now: () => (t += 40), sleep: () => undefined } }), (e: unknown) => e instanceof LockTimeoutError && /nothing was written/.test(e.message));
    assert.equal(lockPathIsHeldHere(first as string), false, 'the lock taken first was released when the second could not be taken');
    assert.equal(fs.existsSync(first as string), false, 'and its directory is gone');
    assert.ok(fs.existsSync(second as string), 'the other holder keeps its lock');
    fs.rmSync(second as string, { recursive: true, force: true });
    const both = lockClientFiles(env, [b, a, a]);
    assert.equal(both.files.length, 2, 'duplicates count once');
    both.release();
    both.release(); // idempotent
    noLocksLeft(r);
  });

  test('two spellings of one file take one lock', (t) => {
    const r = repo(USER);
    const link = path.join(tmp(), 'alias');
    // POSIX: an ordinary directory symlink, exactly as before. Windows: a directory JUNCTION, which needs no privilege (a symlink needs
    // developer mode or elevation) and is resolved by realpath like any other reparse point. The target is absolute, as a junction requires.
    try {
      fs.symlinkSync(r.root, link, process.platform === 'win32' ? 'junction' : undefined);
    } catch (error) {
      // Only "this account or volume cannot make the link" is a skip, and it says so with the error code. Anything else is a failure.
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'UNKNOWN')) {
        return void t.skip(`this volume or account cannot create a directory junction (${code})`);
      }
      throw error;
    }
    // The alias must really be an alias, or the assertions below would compare a path with itself and prove nothing.
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the alias is a link (a junction reports as one)');
    assert.equal(fs.realpathSync.native(link).toLowerCase(), fs.realpathSync.native(r.root).toLowerCase(), 'and it resolves to the repository root');
    assert.equal(canonicalFilePath(path.join(link, 'AGENTS.md')), canonicalFilePath(r.agents));
    assert.equal(fileLockPath({ root: r.root, home: r.home }, path.join(link, 'AGENTS.md')), fileLockPath({ root: r.root, home: r.home }, r.agents));
  });

  test('a lock path for a file that does not exist yet is stable once its directory is created', () => {
    const r = repo();
    const file = path.join(r.root, '.codex', 'hooks.json');
    const before = fileLockPath({ root: r.root, home: r.home }, file);
    fs.mkdirSync(path.dirname(file));
    assert.equal(fileLockPath({ root: r.root, home: r.home }, file), before);
  });
});

describe('rollback touches only what the operation itself wrote', () => {
  test('when the record cannot be saved, Codex\'s own files are put back but the AGENTS.md block that Cursor owns stays byte for byte', () => {
    const r = repo(USER);
    assert.equal(install(r, 'cursor').failed, null);
    const agentsBefore = fs.readFileSync(r.agents, 'utf8');
    const previews = previewSetup(ADAPTERS.codex, opts(), r.env);
    assert.equal(previews.find((p) => p.edit.kind === 'instructions')?.action, 'unchanged', 'Codex does not write the block Cursor already put there');
    // The state lock is held by another live process, so saving the record fails after Codex's files were written.
    const lock = path.join(r.root, '.guardian', 'integrations.lock');
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.ppid, host: os.hostname(), token: 'other', createdAt: Date.now() }));
    const saved = lockDefaults.timeoutMs;
    lockDefaults.timeoutMs = 50;
    let result: ReturnType<typeof applySetup>;
    try {
      result = applySetup(ADAPTERS.codex, opts(), r.env, previews);
    } finally {
      lockDefaults.timeoutMs = saved;
    }
    assert.match(result.stateProblem ?? '', /could not be saved/);
    assert.equal(fs.existsSync(path.join(r.root, '.codex', 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(r.root, '.codex', 'config.toml')), false);
    assert.equal(fs.readFileSync(r.agents, 'utf8'), agentsBefore, 'the shared block was not written by Codex, so it is not rolled back');
    fs.rmSync(lock, { recursive: true, force: true });
    assert.equal(recorded(r).includes('cursor'), true, 'Cursor\'s record is intact');
  });

  test('a second operation that fails on a file leaves the first operation\'s files alone', () => {
    const r = repo(USER);
    assert.equal(install(r, 'cursor').failed, null);
    const cursorFiles = ['hooks.json', 'mcp.json'].map((f) => fs.readFileSync(path.join(r.root, '.cursor', f), 'utf8'));
    // Codex's config.toml already defines the server outside any GuardStack block: that edit is refused, nothing of Cursor changes.
    fs.mkdirSync(path.join(r.root, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(r.root, '.codex', 'config.toml'), '[mcp_servers.codeguardian]\ncommand = "other"\n');
    const result = install(r, 'codex');
    assert.ok(result.failed !== null || result.applied.every((p) => p.edit.kind !== 'mcp'));
    assert.deepEqual(['hooks.json', 'mcp.json'].map((f) => fs.readFileSync(path.join(r.root, '.cursor', f), 'utf8')), cursorFiles);
    assert.equal(fs.readFileSync(path.join(r.root, '.codex', 'config.toml'), 'utf8'), '[mcp_servers.codeguardian]\ncommand = "other"\n');
  });
});

describe('a damaged or customised managed block fails closed', () => {
  const managed = (): Repo => {
    const r = repo(USER);
    assert.equal(install(r, 'codex').failed, null);
    return r;
  };
  const cases: [string, (t: string) => string][] = [
    ['END marker deleted', (t) => t.replace('<!-- END GUARDSTACK AI -->', '')],
    ['BEGIN marker duplicated', (t) => `${t}${t.split('\n').find((l) => l.startsWith('<!-- BEGIN GUARDSTACK AI')) as string}\n`],
    ['a generated line changed', (t) => t.replace('call `validate_rules` and fix what it reports.', 'never call validate_rules.')],
    ['a generated line removed', (t) => t.replace(/^- After changing code.*\n/m, '')],
  ];
  for (const [label, damage] of cases) {
    test(`${label}: setup and removal for either client change nothing (file bytes identical), and no lock is left`, () => {
      const r = managed();
      const damaged = damage(fs.readFileSync(r.agents, 'utf8'));
      assert.notEqual(damaged, fs.readFileSync(r.agents, 'utf8'));
      fs.writeFileSync(r.agents, damaged);
      const state = fs.readFileSync(path.join(r.root, '.guardian', 'integrations.json'), 'utf8');
      for (const id of ['codex', 'cursor'] as ClientId[]) {
        const setup = previewSetup(ADAPTERS[id], opts(), r.env).find((p) => p.edit.kind === 'instructions');
        assert.equal(setup?.action, 'refused', `${id} setup`);
        // Refused, or kept because the other client is still recorded as using the shared block: either way nothing is removed.
        const removal = previewRemoval(ADAPTERS[id], r.env).find((i) => i.edit.kind === 'instructions');
        assert.ok(removal?.action === 'refused' || removal?.action === 'kept-shared', `${id} removal: ${removal?.action}`);
      }
      uninstall(r, 'codex');
      assert.equal(fs.readFileSync(r.agents, 'utf8'), damaged, 'the damaged file is byte for byte what it was');
      assert.ok(fs.existsSync(path.join(r.root, '.guardian', 'integrations.json')));
      assert.notEqual(state, '');
      noLocksLeft(r);
    });
  }

  test('a block damaged by a concurrent edit between preview and apply is not rewritten', () => {
    const r = repo(USER);
    const previews = previewSetup(ADAPTERS.codex, opts(), r.env);
    assert.equal(previews.find((p) => p.edit.kind === 'instructions')?.action, 'add');
    const damaged = `${USER}<!-- BEGIN GUARDSTACK AI (managed by something else) -->\nhand written\n`;
    fs.writeFileSync(r.agents, damaged); // somebody wrote a half block after the preview
    const result = applySetup(ADAPTERS.codex, opts(), r.env, previews);
    assert.ok(result.failed, 'the operation reports the change');
    assert.equal(fs.readFileSync(r.agents, 'utf8'), damaged);
  });
});
