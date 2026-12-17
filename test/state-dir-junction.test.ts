import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import Database from 'better-sqlite3';
import { closeDb, openDb, type Db, type OpenHooks } from '../src/db/client.js';
import { currentUserSid } from '../src/db/windows-acl.js';
import { cleanup, workspace } from './helpers.js';

// WINDOWS-NATIVE counterpart of the .guardian checks in state-dir-permissions.test.ts and state-dir-fail-closed.test.ts.
//
// Those two files are about POSIX modes and descriptors (fchmod, 0700, O_NOFOLLOW) and have no Windows meaning: on Windows tightenStateDir()
// deliberately changes nothing, and the protection of the cache directory is (1) resolveInside() refusing a link, (2) the directory IDENTITY
// (dev, ino) taken once and compared before and after every step, and (3) the in-memory fallback when anything differs. cache-state-dir.test.ts
// exercises (2) and (3) with createDirectoryLink(), which makes a directory SYMLINK first and a junction only when the account lacks the privilege.
// A GitHub Actions Windows runner has the privilege, so that file never meets a junction there. A junction needs no privilege and is what a hostile
// repository can plant on any Windows account (Node reports it as a symbolic link in lstat), so it is created here explicitly, always.
// On other platforms Node makes a 'junction' an ordinary symbolic link, so the same assertions hold there and the file also runs everywhere.
//
// Every test asserts the same two outcomes: the session falls back to memory, and nothing outside the directory that was verified is touched
// (no cache.db, no -wal/-shm/-journal sidecar, no deletion). A skip means the machine could not create the link and is NOT evidence; the Windows
// evidence gate (scripts/assert-windows-evidence.mjs) requires these tests to have run.

const open: Db[] = [];
const track = (db: Db): Db => (open.push(db), db);
const home = workspace({}, 'guardian-junctionkey-');
// A private machine-key directory, so the persistent cache path is exercised on Windows (TEMP may grant broad inherited permissions).
if (process.platform === 'win32') {
  execFileSync('icacls.exe', [home, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], { stdio: 'ignore', windowsHide: true });
}
const savedHome = process.env.GUARDIAN_STATE_HOME;
let counter = 0;
beforeEach(() => {
  process.env.GUARDIAN_STATE_HOME = path.join(home, `state-${counter++}`);
});
afterEach(() => open.splice(0).forEach(closeDb));
after(() => {
  if (savedHome === undefined) delete process.env.GUARDIAN_STATE_HOME;
  else process.env.GUARDIAN_STATE_HOME = savedHome;
  cleanup();
});

// Can this machine create a junction? (Windows: always, without privilege. Elsewhere it is a symlink, which a sandbox may forbid.)
const junctionsWork: string | false = (() => {
  const dir = fs.mkdtempSync(path.join(workspace({}, 'guardian-junction-probe-'), 'p-'));
  try {
    fs.mkdirSync(path.join(dir, 'target'));
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'junction');
    return fs.lstatSync(path.join(dir, 'link')).isSymbolicLink() ? false : 'the junction was not reported as a link by lstat; the refusal would not apply';
  } catch (err) {
    return `a junction cannot be created here (${(err as NodeJS.ErrnoException).code ?? 'error'})`;
  }
})();

const junction = (target: string, at: string): void => fs.symlinkSync(target, at, 'junction');
const inMemory = (db: Db): boolean => (db.prepare('PRAGMA database_list').get() as { file: string }).file === '';
const sha = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const state = (root: string, name = ''): string => path.join(root, '.guardian', name);
const JUNK = 'this is not a sqlite database '.repeat(40);

function precious(): { dir: string; snapshot: () => Record<string, string> } {
  const dir = workspace({}, 'guardian-outside-');
  const seed = new Database(path.join(dir, 'cache.db'));
  seed.exec("CREATE TABLE files (note TEXT); INSERT INTO files VALUES ('precious');");
  seed.close();
  for (const suffix of ['-wal', '-shm', '-journal']) fs.writeFileSync(path.join(dir, `cache.db${suffix}`), `precious ${suffix}\n`);
  return { dir, snapshot: () => Object.fromEntries(fs.readdirSync(dir).sort().map((n) => [n, sha(path.join(dir, n))])) };
}

// What an attacker does at the wrong moment: the verified directory is renamed away and a JUNCTION to `target` takes its place.
function swapForJunction(root: string, target: string): () => void {
  return () => {
    fs.renameSync(state(root), `${state(root)}.moved`);
    junction(target, state(root));
  };
}
const withHooks = (root: string, hooks: OpenHooks): Db => track(openDb(root, hooks));
const skip = { skip: junctionsWork };

describe('.guardian as a junction (Windows) or its stand-in link (elsewhere)', () => {
  test('junction: a .guardian that already is a junction to another directory is refused: memory cache, the target is not written to', skip, () => {
    const root = workspace();
    const outside = precious();
    const before = outside.snapshot();
    junction(outside.dir, state(root));
    const db = track(openDb(root));
    assert.ok(inMemory(db));
    assert.deepEqual(outside.snapshot(), before, 'no file appeared in, or changed inside, the directory the junction points to');
  });

  test('junction: a .guardian junction to an empty directory inside the workspace is refused too, and the target stays empty', skip, () => {
    const root = workspace({ 'elsewhere/keep.txt': 'x' });
    fs.rmSync(path.join(root, 'elsewhere', 'keep.txt'));
    junction(path.join(root, 'elsewhere'), state(root));
    const db = track(openDb(root));
    assert.ok(inMemory(db));
    assert.deepEqual(fs.readdirSync(path.join(root, 'elsewhere')), [], 'no cache.db or sidecar was created through the junction');
  });

  test('junction: .guardian swapped for a junction right after it was verified: memory cache, nothing is written outside', skip, () => {
    const root = workspace();
    const outside = precious();
    const before = outside.snapshot();
    const db = withHooks(root, { afterStateDir: swapForJunction(root, outside.dir) });
    assert.ok(inMemory(db));
    assert.deepEqual(outside.snapshot(), before);
  });

  test('junction: .guardian swapped for a junction after cache.db was created: SQLite never writes through it', skip, () => {
    const root = workspace();
    const outside = precious();
    const before = outside.snapshot();
    const db = withHooks(root, { afterGuard: swapForJunction(root, outside.dir) });
    assert.ok(inMemory(db));
    assert.deepEqual(outside.snapshot(), before, 'not even a journal or sidecar appeared next to the other database');
    assert.equal(fs.readFileSync(path.join(`${state(root)}.moved`, 'cache.db')).length, 0, 'the original, still empty, was left alone');
  });

  test('junction: corruption recovery never deletes through a directory that was replaced by a junction', skip, () => {
    const root = workspace();
    fs.mkdirSync(state(root));
    fs.writeFileSync(state(root, 'cache.db'), JUNK);
    const outside = precious();
    const before = outside.snapshot();
    const db = withHooks(root, { beforeRecovery: swapForJunction(root, outside.dir) });
    assert.ok(inMemory(db));
    assert.deepEqual(outside.snapshot(), before, 'the other directory kept its database and every sidecar');
    assert.equal(fs.readFileSync(path.join(`${state(root)}.moved`, 'cache.db'), 'utf8'), JUNK, 'the original was not deleted either');
  });

  test('junction: a refused directory leaves no trusted state; a later call on a clean workspace still gets a file cache', skip, () => {
    const bad = workspace();
    const outside = precious();
    junction(outside.dir, state(bad));
    assert.ok(inMemory(track(openDb(bad))));
    const good = workspace();
    const db = track(openDb(good));
    assert.equal(inMemory(db), false, 'the refusal of one workspace does not switch the file cache off for the next');
    assert.ok(fs.existsSync(state(good, 'cache.db')));
  });
});
