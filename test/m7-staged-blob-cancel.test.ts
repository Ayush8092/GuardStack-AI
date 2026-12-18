import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { listIndex } from '../src/core/git/git.js';
import { materializeIndex, validateStaged } from '../src/core/validation/staged.js';
import { SNAPSHOT_PREFIX, liveSnapshotCount } from '../src/core/validation/snapshot-names.js';
import { baseFiles, bodyOf, repo } from './git-helpers.js';
import { cleanup, context, workspace } from './helpers.js';

// M7: cancellation while the staged blobs are being read. The snapshot directory is created BEFORE `git cat-file` runs; cancelling during
// that read used to leave the directory behind (the readBlobs call sat outside the try block that removes it). A private TMPDIR makes
// the check exact even when other test processes run at the same time.

const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
let privateTmp = '';
const snapshots = (): string[] => fs.readdirSync(privateTmp).filter((n) => n.startsWith(SNAPSHOT_PREFIX));
const restore = (key: keyof typeof saved): void => {
  if (saved[key] === undefined) delete process.env[key];
  else process.env[key] = saved[key];
};

before(() => {
  privateTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-cancel-tmp-')));
  process.env.TMPDIR = privateTmp;
  process.env.TEMP = privateTmp;
  process.env.TMP = privateTmp;
});
after(() => {
  cleanup();
  (['TMPDIR', 'TEMP', 'TMP'] as const).forEach(restore);
  fs.rmSync(privateTmp, { recursive: true, force: true });
});

// Many staged files so the blob read is a real, multi-megabyte git operation rather than an instant one.
const bigRepo = (): string => {
  const files: Record<string, string> = { ...baseFiles() };
  for (let i = 0; i < 150; i++) files[`src/gen/f${i}.ts`] = `${bodyOf(`gen${i}`)}\n// ${'x'.repeat(2000)}\n`;
  return repo(files);
};

test('the private TMPDIR is really the one materializeIndex uses (precondition of the other tests)', async () => {
  assert.equal(os.tmpdir(), privateTmp);
  const root = repo(baseFiles());
  const ctx = context(root);
  const { entries } = await listIndex(root);
  const snap = await materializeIndex(ctx, entries);
  try {
    assert.equal(path.dirname(snap.root), privateTmp);
    assert.equal(snapshots().length, 1);
  } finally {
    snap.cleanup();
  }
  assert.deepEqual(snapshots(), []);
  assert.equal(liveSnapshotCount(), 0);
});

test('cancelling while git is reading the staged blobs removes the snapshot directory and rejects with the cancellation reason', async () => {
  const root = bigRepo();
  const ctx = context(root);
  const { entries } = await listIndex(root);
  const controller = new AbortController();
  const pending = materializeIndex(ctx, entries, { signal: controller.signal });
  // materializeIndex ran synchronously up to its first await: the snapshot directory exists and `git cat-file --batch-check` was just started.
  assert.equal(snapshots().length, 1, 'the snapshot directory exists while the blobs are being read');
  assert.equal(liveSnapshotCount(), 1);
  controller.abort(new Error('cancelled-during-blob-read'));
  await assert.rejects(pending, /cancelled-during-blob-read/);
  assert.deepEqual(snapshots(), [], 'no snapshot directory is left behind');
  assert.equal(liveSnapshotCount(), 0, 'and it is no longer tracked for exit-time cleanup');
});

test('a signal that is already aborted never leaves a snapshot either', async () => {
  const root = bigRepo();
  const ctx = context(root);
  const { entries } = await listIndex(root);
  const controller = new AbortController();
  controller.abort(new Error('aborted-before-start'));
  await assert.rejects(materializeIndex(ctx, entries, { signal: controller.signal }), /aborted-before-start/);
  assert.deepEqual(snapshots(), []);
  assert.equal(liveSnapshotCount(), 0);
});

test('cancelling at many moments during the read (immediately, after one tick, after a few milliseconds) never leaks a snapshot', async () => {
  const root = bigRepo();
  const ctx = context(root);
  const { entries } = await listIndex(root);
  for (const delay of [0, 1, 2, 4, 8, 16, 32]) {
    const controller = new AbortController();
    const pending = materializeIndex(ctx, entries, { signal: controller.signal });
    if (delay === 0) controller.abort(new Error(`stop-${delay}`));
    else setTimeout(() => controller.abort(new Error(`stop-${delay}`)), delay);
    try {
      const snap = await pending;
      snap.cleanup(); // the read finished before the abort landed: the caller owns the snapshot and removes it
    } catch (error) {
      assert.match((error as Error).message, new RegExp(`stop-${delay}`));
    }
    assert.deepEqual(snapshots(), [], `delay ${delay} ms`);
    assert.equal(liveSnapshotCount(), 0, `delay ${delay} ms`);
  }
});

test('validateStaged cancelled at the moment its snapshot directory is created rejects and leaves no snapshot (deterministic seam, no timer)', async () => {
  const root = bigRepo();
  const ctx = context(root);
  const controller = new AbortController();
  let existedAtAbort = -1;
  let trackedAtAbort = -1;
  // onSnapshotCreated runs synchronously right after the snapshot directory exists. Aborting from it cancels the validation at a point where
  // a snapshot is guaranteed to exist: nothing depends on how long git or the analysis take.
  const pending = validateStaged(ctx, {
    signal: controller.signal,
    onSnapshotCreated: () => {
      existedAtAbort = snapshots().length;
      trackedAtAbort = liveSnapshotCount();
      controller.abort(new Error('cancelled-validate'));
    },
  });
  // A bounded safety timeout only prevents a hung test; it is not part of the cancellation.
  const guard = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('safety timeout: validateStaged did not settle')), 30_000).unref());
  await assert.rejects(Promise.race([pending, guard]), /cancelled-validate/);
  assert.equal(existedAtAbort, 1, 'the snapshot directory existed when the abort was sent');
  assert.equal(trackedAtAbort, 1, 'and it was tracked for exit-time cleanup');
  assert.deepEqual(snapshots(), [], 'no snapshot directory is left behind');
  assert.equal(liveSnapshotCount(), 0, 'live snapshot count is back to its initial value');
});

test('validateStaged: a seam that throws also leaves no snapshot', async () => {
  const root = bigRepo();
  const ctx = context(root);
  await assert.rejects(validateStaged(ctx, { onSnapshotCreated: () => { throw new Error('seam-failure'); } }), /seam-failure/);
  assert.deepEqual(snapshots(), []);
  assert.equal(liveSnapshotCount(), 0);
});

test('a git failure while the blobs are read (not a cancellation) also removes the snapshot', async () => {
  const root = workspace({ 'src/a.ts': 'export const a = 1;\n' }); // not a git repository: `git cat-file` fails
  const ctx = context(root);
  const entries = [{
    mode: '100644',
    sha: '0'.repeat(40),
    path: 'src/a.ts',
  }] satisfies Awaited<ReturnType<typeof listIndex>>['entries'];
  await assert.rejects(materializeIndex(ctx, entries));
  assert.deepEqual(snapshots(), []);
  assert.equal(liveSnapshotCount(), 0);
});
