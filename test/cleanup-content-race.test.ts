import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, mock, test } from 'node:test';
import { removeRegularFileIfContent, UnsafeFileError, type SafeFileDiagnostic } from '../src/core/security/safe-file.js';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { ConfigChangedError, MAX_CONFIG_BYTES, deleteConfig, writeConfig } from '../src/integrations/config-files.js';
import { applySetup, previewSetup } from '../src/integrations/engine.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';
import { cleanup, workspace } from './helpers.js';

// Content-verified cleanup: removeRegularFileIfContent() (and its two callers, the rollback of a file a failed setup created, deleteConfig, and the
// withdrawal of the backup a failed write just made) decides on IDENTITY (this is the inspected file) and on CONTENT (it still holds the bytes that
// were expected). Identity alone is not enough: a process that has the file open can change the bytes in place without changing the identity.
//
// Before this change the content was checked once, then the descriptor was closed, the identity looked at again and the file unlinked: an in-place change
// in between was deleted with the file. The content is now judged again, on a fresh read, immediately before the unlink and before every retried
// unlink. Every race below is forced at an exact step with a test seam (afterConfirm, beforeUnlink, the retry guard); none depends on timing.
//
// WHAT THIS DOES NOT CLAIM. It is not an atomic content-conditional delete (Node has none). The test 'KNOWN LIMITATION' pins the instant that no check can
// see: a write that lands after the LAST check and before unlink(2). If a platform primitive ever closes it, that test is the one to change.

after(cleanup);
afterEach(() => mock.restoreAll());

const EXPECTED = '{"hooks":{"x":1}}\n';
const CHANGED = '{"hooks":{"x":1},"user":"typed this after the content check"}\n';
const FOREIGN = '{"foreign":"file that GuardStack did not write"}\n';
const GRAVE = /^\.guardian-rm-/;

function fixture(content = EXPECTED): { dir: string; file: string } {
  const dir = workspace();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, content);
  return { dir, file };
}
const graves = (dir: string): string[] => fs.readdirSync(dir).filter((n) => GRAVE.test(n));
const inPlace = (p: string, text: string): void => fs.writeFileSync(p, text); // same inode, new bytes
const ino = (p: string): bigint => fs.statSync(p, { bigint: true }).ino;

describe('removeRegularFileIfContent: a change made in place after the content was verified', () => {
  test('before the final check: the file is put back with the new bytes, nothing is deleted, no private name is left', () => {
    const { dir, file } = fixture();
    const id = ino(file);
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterConfirm: (grave) => inPlace(grave, CHANGED) });
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(fs.readFileSync(file, 'utf8'), CHANGED, 'the later bytes survived');
    assert.equal(ino(file), id, 'and it is still the same file');
    assert.deepEqual(graves(dir), []);
  });

  test('on a retried unlink (a transient sharing error, then a change made while waiting): the file is put back with the new bytes', () => {
    const { dir, file } = fixture();
    let unlinks = 0;
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, {
      unlink: () => {
        unlinks++;
        throw Object.assign(new Error('in use'), { code: 'EBUSY' });
      },
      pause: () => inPlace(path.join(dir, graves(dir)[0] as string), CHANGED), // the change lands during the wait between two attempts
    });
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(unlinks, 1, 'the unlink was not attempted again on changed content');
    assert.equal(fs.readFileSync(file, 'utf8'), CHANGED);
    assert.deepEqual(graves(dir), []);
  });

  test('KNOWN LIMITATION: a write after the LAST check and before unlink(2) cannot be seen, and the file is removed (this is not an atomic delete)', () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { beforeUnlink: (grave) => inPlace(grave, CHANGED) });
    assert.deepEqual(result, { status: 'removed' });
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(graves(dir), []);
  });

  test('a file that is unchanged is still removed, and checked twice (the second check does not turn a normal removal into a refusal)', () => {
    const { dir, file } = fixture();
    let opens = 0;
    const open = fs.openSync as unknown as (...a: unknown[]) => number;
    mock.method(fs, 'openSync', (...args: unknown[]) => {
      if (GRAVE.test(path.basename(String(args[0])))) opens++;
      return open(...args);
    });
    assert.deepEqual(removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES), { status: 'removed' });
    assert.equal(opens, 2, 'the moved file was read twice: after the move and right before the unlink');
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('removeRegularFileIfContent: something else appears while the verified file waits under its private name', () => {
  test('the private name is replaced by another file: that file is restored under the original name, never deleted', () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, {
      afterConfirm: (grave) => {
        fs.rmSync(grave);
        fs.writeFileSync(grave, FOREIGN);
      },
    });
    assert.deepEqual(result, { status: 'content-changed' });
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.deepEqual(graves(dir), []);
  });

  test('a new file appears at the ORIGINAL path while the verified file is deleted: the new file is left alone', () => {
    const { dir, file } = fixture();
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, { afterConfirm: () => fs.writeFileSync(file, FOREIGN) });
    assert.deepEqual(result, { status: 'removed' });
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN, 'what took the name is not ours and was not touched');
    assert.deepEqual(graves(dir), []);
  });

  test('a new file at the original path AND a changed file: nothing is overwritten, the changed file stays under its private name and is reported', () => {
    const { dir, file } = fixture();
    const reports: SafeFileDiagnostic[] = [];
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, {
      diagnostic: (d) => void reports.push(d),
      afterConfirm: (grave) => {
        inPlace(grave, CHANGED);
        fs.writeFileSync(file, FOREIGN);
      },
    });
    assert.equal(result.status, 'failed');
    const kept = graves(dir);
    assert.equal(kept.length, 1);
    assert.deepEqual(result, { status: 'failed', leftover: path.join(dir, kept[0] as string) });
    assert.equal(fs.readFileSync(path.join(dir, kept[0] as string), 'utf8'), CHANGED, 'the changed bytes are intact, at the exact reported location');
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN, 'the file that took the name was not overwritten');
    assert.ok(reports.some((r) => /put back/.test(r.operation)), 'and the failed restoration was reported');
  });

  test('failed restoration: a changed file that cannot be linked back is kept under its private name, never deleted, and its location is returned', () => {
    const { dir, file } = fixture();
    const reports: SafeFileDiagnostic[] = [];
    const result = removeRegularFileIfContent(file, EXPECTED, MAX_CONFIG_BYTES, {
      diagnostic: (d) => void reports.push(d),
      afterConfirm: (grave) => inPlace(grave, CHANGED),
      link: () => {
        throw Object.assign(new Error('not allowed'), { code: 'EPERM' });
      },
    });
    const kept = graves(dir);
    assert.equal(kept.length, 1);
    assert.deepEqual(result, { status: 'failed', leftover: path.join(dir, kept[0] as string) });
    assert.equal(fs.readFileSync(path.join(dir, kept[0] as string), 'utf8'), CHANGED);
    assert.equal(fs.existsSync(file), false);
    assert.ok(reports.length > 0);
  });
});

describe('deleteConfig (rollback of a file a failed setup created): a file that must be retained is retained and reported', () => {
  test('changed in place after verification: ConfigChangedError that says it was KEPT, not deleted; the new bytes survive', () => {
    const { dir, file } = fixture();
    assert.throws(
      () => deleteConfig(file, EXPECTED, { afterConfirm: (grave) => inPlace(grave, CHANGED) }),
      (e: unknown) => e instanceof ConfigChangedError && /was kept, not deleted/.test(e.message) && !/after the preview/.test(e.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), CHANGED);
    assert.deepEqual(graves(dir), []);
  });

  test('a file that cannot be deleted at all: UnsafeFileError names the exact private name that now holds it', () => {
    const { dir, file } = fixture();
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          unlink: () => {
            throw Object.assign(new Error('disk error'), { code: 'EIO' });
          },
        }),
      (e: unknown) => e instanceof UnsafeFileError && !(e instanceof ConfigChangedError) && new RegExp(`kept as ${graves(dir)[0] as string}`.replace(/\./g, '\\.')).test(e.message),
    );
    assert.equal(fs.readFileSync(path.join(dir, graves(dir)[0] as string), 'utf8'), EXPECTED);
  });
});

// Reads of the moved file are counted through fs.openSync, so a change can be made at exactly the second read (the one right before the unlink).
function changeAtSecondRead(isTarget: (grave: string) => boolean, change: (grave: string) => void): void {
  const open = fs.openSync as unknown as (...a: unknown[]) => number;
  const reads = new Map<string, number>();
  let acting = false;
  mock.method(fs, 'openSync', (...args: unknown[]) => {
    const p = String(args[0]);
    if (!acting && GRAVE.test(path.basename(p))) {
      acting = true;
      try {
        if (isTarget(p)) {
          const n = (reads.get(p) ?? 0) + 1;
          reads.set(p, n);
          if (n === 2) change(p);
        }
      } finally {
        acting = false;
      }
    }
    return open(...args);
  });
}

describe('the backup a failed write made: withdrawn only when it is still exactly the copy, otherwise kept and reported by name', () => {
  const BACKUP = 'settings.json.guardian-backup';
  const NEW_TEXT = '{"hooks":{"x":1},"added":true}\n';

  // The destination is changed after the backup exists (so the write is refused and the backup is withdrawn).
  function failAfterBackup(file: string): void {
    const open = fs.openSync as unknown as (...a: unknown[]) => number;
    let reads = 0;
    mock.method(fs, 'openSync', (...args: unknown[]) => {
      if (String(args[0]) === file && ++reads === 3) fs.writeFileSync(file, '{"edited":"by the user"}\n');
      return open(...args);
    });
  }

  test('an unchanged backup is withdrawn (no regression)', () => {
    const { dir, file } = fixture();
    failAfterBackup(file);
    assert.throws(() => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED), (e: unknown) => e instanceof ConfigChangedError && /after the preview/.test(e.message));
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  });

  test('the backup changed in place after its content was verified: it is KEPT with the new bytes and the error says so', () => {
    const { dir, file } = fixture();
    failAfterBackup(file);
    changeAtSecondRead(() => true, (grave) => inPlace(grave, CHANGED));
    assert.throws(
      () => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED),
      (e: unknown) => e instanceof ConfigChangedError && /changed after the preview/.test(e.message) && new RegExp(`The backup ${BACKUP.replace(/\./g, '\\.')} made by this operation was kept, not deleted`).test(e.message),
    );
    assert.equal(fs.readFileSync(path.join(dir, BACKUP), 'utf8'), CHANGED, 'the backup, with the later bytes, is back under its own name');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"edited":"by the user"}\n', "the user's change is intact");
    assert.deepEqual(graves(dir), []);
  });

  test('a backup that cannot be unlinked stays under its private name and the error gives that exact name', () => {
    const { dir, file } = fixture();
    failAfterBackup(file);
    const unlink = fs.unlinkSync as unknown as (...a: unknown[]) => void;
    mock.method(fs, 'unlinkSync', (...args: unknown[]) => {
      // only the moved BACKUP (the staged output file is removed through the same private-name mechanism and must not be blocked here)
      if (GRAVE.test(path.basename(String(args[0]))) && fs.readFileSync(String(args[0]), 'utf8') === EXPECTED) throw Object.assign(new Error('disk error'), { code: 'EIO' });
      return unlink(...args);
    });
    assert.throws(
      () => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED),
      (e: unknown) => e instanceof ConfigChangedError && e.message.includes(`could not be withdrawn safely and was kept as ${graves(dir)[0] as string}`),
    );
    assert.equal(graves(dir).length, 1);
    assert.equal(fs.readFileSync(path.join(dir, graves(dir)[0] as string), 'utf8'), EXPECTED, 'the verified copy is intact');
  });

  test('an existing backup is never overwritten or withdrawn, and the oldest copy survives', () => {
    const { dir, file } = fixture();
    fs.writeFileSync(path.join(dir, BACKUP), 'the oldest copy\n');
    failAfterBackup(file);
    assert.throws(() => writeConfig(file, undefined, NEW_TEXT, false, EXPECTED), (e: unknown) => e instanceof ConfigChangedError);
    assert.equal(fs.readFileSync(path.join(dir, BACKUP), 'utf8'), 'the oldest copy\n');
  });
});

describe('setup rollback: a generated file that changed in place after verification is retained and the rollback is reported as incomplete', () => {
  const made: string[] = [];
  const tmp = (): string => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-cr-')));
    made.push(d);
    return d;
  };
  after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const opts = (): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: true, instructions: true });

  test('the file stays with the later bytes, is listed in rollbackProblems with a "kept, not deleted" reason, and is still reported as in place', () => {
    const root = tmp();
    const cli = path.join(root, 'bin', 'cli.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, '');
    const env: Env = { platform: process.platform, home: tmp(), root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
    const adapter = ADAPTERS['claude-code'];
    const previews = previewSetup(adapter, opts(), env);
    const writes = previews.filter((p) => p.action !== 'refused' && p.action !== 'unchanged' && p.after !== null);
    assert.ok(writes.length >= 2);
    const first = writes[0]!;
    assert.equal(first.before, null, 'the first file is one this setup creates');
    const last = writes[writes.length - 1]!;
    fs.mkdirSync(path.dirname(last.edit.file), { recursive: true });
    fs.writeFileSync(last.edit.file, `${last.before ?? ''}\nchanged by the user after the preview\n`); // makes the last write fail, so the rollback runs
    changeAtSecondRead(
      (grave) => fs.readFileSync(grave, 'utf8') === first.after,
      (grave) => inPlace(grave, `${first.after}# added by someone else after the content was verified\n`),
    );
    const result = applySetup(adapter, opts(), env, previews);
    assert.ok(result.failed, 'the setup failed, as arranged');
    const problem = (result.rollbackProblems ?? []).find((p) => p.startsWith(first.edit.file));
    assert.ok(problem, 'the retained file is listed in rollbackProblems');
    assert.match(problem, /was kept, not deleted/);
    assert.ok(fs.readFileSync(first.edit.file, 'utf8').endsWith('# added by someone else after the content was verified\n'), 'the later bytes survived');
    assert.ok(result.applied.some((p) => p.edit.file === first.edit.file), 'and it is still reported as in place');
    assert.deepEqual(fs.readdirSync(path.dirname(first.edit.file)).filter((n) => GRAVE.test(n)), [], 'no private name is left');
  });
});
