import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { containedSnapshotPath, isSnapshotDirName, liveSnapshotCount, removeSnapshot, snapshotNameProblem, sweepStaleSnapshots, trackSnapshot } from '../src/core/validation/snapshot-names.js';

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-sn-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test('names that could leave the snapshot or break a platform are refused', () => {
  for (const bad of ['', '/etc/passwd', '../x.ts', 'a/../b.ts', 'a//b.ts', './a.ts', 'a/./b.ts', 'a\u0000b.ts', 'a\nb.ts']) assert.notEqual(snapshotNameProblem(bad, false), null, JSON.stringify(bad));
  assert.equal(snapshotNameProblem('src/a.ts', false), null);
  assert.equal(snapshotNameProblem('src/a.ts', true), null);
  assert.equal(snapshotNameProblem(`${'a'.repeat(300)}.ts`, false), 'too-long');
  assert.equal(snapshotNameProblem(Array.from({ length: 300 }, () => 'dir').join('/'), false), 'too-long');
});

test('Windows rules: drive letters, backslashes, streams, reserved device names and trailing dots or spaces', () => {
  for (const bad of ['C:/x.ts', 'a\\b.ts', 'a/b.ts:stream', 'src/CON.ts', 'nul', 'src/com1', 'lpt9.txt', 'src/a.ts.', 'src/a.ts ', 'a/b?.ts', 'a<b>.ts']) assert.notEqual(snapshotNameProblem(bad, true), null, bad);
  for (const fine of ['src/console.ts', 'src/connect.ts', 'src/com10.ts', 'src/a.b.ts']) assert.equal(snapshotNameProblem(fine, true), null, fine);
  // The same names are ordinary on a platform that allows them.
  assert.equal(snapshotNameProblem('src/CON.ts', false), null);
  assert.equal(snapshotNameProblem('a\\b.ts', false), null);
});

test('containedSnapshotPath stays inside the root and returns null otherwise', () => {
  const root = tmp();
  assert.equal(containedSnapshotPath(root, 'src/a.ts', false), path.join(root, 'src', 'a.ts'));
  assert.equal(containedSnapshotPath(root, '../escape.ts', false), null);
  assert.equal(containedSnapshotPath(root, 'a/../../escape.ts', false), null);
});

test('only directories this module names are swept, and only old real ones owned by the user', () => {
  const dir = tmp();
  const old = new Date(Date.now() - 24 * 3600_000);
  const mk = (name: string, aged: boolean): string => {
    const p = path.join(dir, name);
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, 'f.ts'), 'x');
    if (aged) fs.utimesSync(p, old, old);
    return p;
  };
  const stale = mk('guardian-staged-aB3dE9', true);
  const fresh = mk('guardian-staged-zZ9yY8', false);
  const foreign = mk('guardian-staged-notmine-really', true);
  const unrelated = mk('some-other-dir', true);
  const target = tmp();
  const link = path.join(dir, 'guardian-staged-Link01');
  try { fs.symlinkSync(target, link, 'dir'); fs.utimesSync(link, old, old); } catch { /* symlinks unavailable */ }
  const result = sweepStaleSnapshots(dir);
  assert.equal(fs.existsSync(stale), false);
  for (const kept of [fresh, foreign, unrelated, target]) assert.ok(fs.existsSync(kept), kept);
  assert.equal(result.removed, 1);
  assert.equal(isSnapshotDirName('guardian-staged-aB3dE9'), true);
  assert.equal(isSnapshotDirName('guardian-staged-../x'), false);
});

test('removeSnapshot is idempotent and a missing directory is not an error; tracking is released', () => {
  const dir = tmp();
  const snap = path.join(dir, 'guardian-staged-aaaaaa');
  fs.mkdirSync(snap);
  const before = liveSnapshotCount();
  const untrack = trackSnapshot(snap);
  assert.equal(liveSnapshotCount(), before + 1);
  assert.equal(removeSnapshot(snap), true);
  assert.equal(removeSnapshot(snap), true);
  untrack();
  assert.equal(liveSnapshotCount(), before);
});
