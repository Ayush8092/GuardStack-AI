import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { DEFAULT_PRIVACY, LOG_FILE, STATE_DIR, appendLog, readLog, validateState, type LogEntry } from '../src/integrations/state.js';
import { cleanup, fileSymlinksWork, hardLinksWork, workspace } from './helpers.js';

// The integrations log (.guardian/integrations.log) is read and trimmed by the hook. Like the record itself it must never be read through a
// link, never be read without a bound, and "stat the path, then read the path" is not a check. Also: "clients" is ownership data, so a value that
// is present but not an object is damaged data, not "no client owns anything" (the same rule as privacy, limits and installed).
//
// Only the FIFO test is POSIX-only. The rest runs on Windows too; the hard-link and symlink cases are skipped where the platform cannot create the link. This file is not part of the Windows evidence gate.

after(cleanup);

const MAX_LOG_BYTES = 256 * 1024; // mirrors state.ts
const SECRET = 'TOP-SECRET-LINE-THAT-MUST-NEVER-BE-COPIED-INTO-THE-LOG';
const entry = (n: number): LogEntry => ({ ts: `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}Z`, client: 'cli', event: 'test', action: `a${n}` });
const lines = (n: number, prefix = 'old'): string => Array.from({ length: n }, (_, i) => JSON.stringify({ ts: 't', client: 'cli', event: prefix, action: `l${i}` })).join('\n') + '\n';

function repo(): { root: string; log: string } {
  const root = workspace();
  fs.mkdirSync(path.join(root, STATE_DIR), { mode: 0o700 });
  return { root, log: path.join(root, STATE_DIR, LOG_FILE) };
}
const posix = process.platform === 'win32' ? { skip: 'POSIX only here; not run on Windows' } : {};

describe('appendLog / readLog: ordinary behaviour is unchanged', () => {
  test('a log over the cap is trimmed to its newest lines plus the new entry', () => {
    const { root, log } = repo();
    fs.writeFileSync(log, lines(6000)); // well over MAX_LOG_BYTES
    assert.ok(fs.statSync(log).size > MAX_LOG_BYTES);
    assert.equal(appendLog(root, DEFAULT_PRIVACY, entry(1)), true);
    const kept = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.equal(kept.length, 201);
    assert.equal(JSON.parse(kept[kept.length - 1] as string).action, 'a1');
    assert.equal(JSON.parse(kept[0] as string).action, 'l5800', 'the OLDEST lines went, the newest 200 stayed');
  });

  test('readLog returns the newest lines of a normal log', () => {
    const { root, log } = repo();
    fs.writeFileSync(log, lines(10));
    assert.deepEqual(readLog(root, 3).map((l) => JSON.parse(l).action), ['l7', 'l8', 'l9']);
  });

  test('logging switched off writes nothing', () => {
    const { root, log } = repo();
    assert.equal(appendLog(root, { level: 'full', log: 'off' }, entry(1)), false);
    assert.equal(fs.existsSync(log), false);
  });
});

describe('appendLog / readLog: links and bounds', () => {
  test('a symlinked log that points at a big file: nothing is read through it, nothing is copied into the log, the link is left alone', { skip: fileSymlinksWork }, () => {
    const { root, log } = repo();
    const target = path.join(root, 'elsewhere.txt');
    fs.writeFileSync(target, `${SECRET}\n`.repeat(20000)); // well over MAX_LOG_BYTES, so the old code decided to trim it
    fs.symlinkSync(target, log);
    assert.equal(appendLog(root, DEFAULT_PRIVACY, entry(1)), false);
    assert.equal(fs.lstatSync(log).isSymbolicLink(), true, 'the link is still a link');
    assert.equal(fs.readFileSync(target, 'utf8'), `${SECRET}\n`.repeat(20000), 'the target is untouched');
    for (const name of fs.readdirSync(path.join(root, STATE_DIR))) {
      const p = path.join(root, STATE_DIR, name);
      if (!fs.lstatSync(p).isSymbolicLink() && fs.lstatSync(p).isFile()) assert.ok(!fs.readFileSync(p, 'utf8').includes(SECRET), `${name} must not hold content read through the link`);
    }
  });

  test('readLog does not read through a symlink', { skip: fileSymlinksWork }, () => {
    const { root, log } = repo();
    const target = path.join(root, 'elsewhere.txt');
    fs.writeFileSync(target, `${SECRET}\n`);
    fs.symlinkSync(target, log);
    assert.deepEqual(readLog(root, 10), []);
  });

  test('a hard-linked log is not trimmed or read', { skip: hardLinksWork }, () => {
    const { root, log } = repo();
    const other = path.join(root, 'other-name.txt');
    fs.writeFileSync(other, lines(6000));
    fs.linkSync(other, log);
    assert.equal(appendLog(root, DEFAULT_PRIVACY, entry(1)), false);
    assert.deepEqual(readLog(root, 10), []);
    assert.equal(fs.readFileSync(other, 'utf8'), lines(6000), 'the other name still has exactly its content');
  });

  test('a log far beyond any size GuardStack writes is never loaded: reading it yields nothing, appending starts a fresh log', () => {
    const { root, log } = repo();
    const one = lines(1000); // real, non-empty log lines, so "read it anyway" would visibly return some of them
    fs.writeFileSync(log, one.repeat(Math.ceil((9 * 1024 * 1024) / one.length))); // more than 9 MiB: over the read bound, far over the cap
    assert.ok(fs.statSync(log).size > 9 * 1024 * 1024);
    assert.deepEqual(readLog(root, 10), []);
    assert.equal(appendLog(root, DEFAULT_PRIVACY, entry(1)), true);
    const after = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.equal(after.length, 1);
    assert.equal(JSON.parse(after[0] as string).action, 'a1');
    assert.ok(fs.statSync(log).size < 1024);
  });

  test('a FIFO planted as the log never blocks the caller', posix, (t) => {
    const { root, log } = repo();
    try {
      execFileSync('mkfifo', [log]);
    } catch {
      return void t.skip('mkfifo is not available here');
    }
    const started = Date.now();
    assert.deepEqual(readLog(root, 10), []);
    assert.equal(appendLog(root, DEFAULT_PRIVACY, entry(1)), false);
    assert.ok(Date.now() - started < 3000, 'returned promptly');
  });
});

describe('validateState: clients', () => {
  const base = (extra: Record<string, unknown>): Record<string, unknown> => ({ schema: 1, enabled: true, limits: {}, ...extra });

  test('absent clients is the empty set', () => {
    const r = validateState(base({}));
    assert.ok(r.ok);
    assert.deepEqual(r.state.clients, {});
  });

  test('an empty clients object is valid', () => {
    assert.ok(validateState(base({ clients: {} })).ok);
  });

  for (const [name, value] of [
    ['null', null],
    ['an array', []],
    ['a list of records', [{ enabled: true }]],
    ['a string', 'claude'],
    ['a number', 0],
    ['a boolean', false],
  ] as [string, unknown][]) {
    test(`clients that is ${name} is rejected, never read as "no client owns anything"`, () => {
      const r = validateState(base({ clients: value }));
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.problem, /clients/);
    });
  }
});
