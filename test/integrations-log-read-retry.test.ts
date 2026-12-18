import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { LOG_FILE, STATE_DIR, readLog } from '../src/integrations/state.js';
import { cleanup, fileSymlinksWork, workspace } from './helpers.js';

// The integrations log is appended to by every hook run, so a reader that meets a writer is normal. A verified read reports a file that changed
// while it was being read; for the log that must be read again (as the record's read already does), never shown as an empty log. Refusals that are
// not "changed while reading" (an oversized file, a link) are still never retried.
//
// The writer is simulated deterministically through the read seam `afterRead` (the instant after the bytes were read, before the final check).
// Runs on Windows too: the symbolic-link test skips only where the account cannot create a file symlink, and the Windows evidence gate requires it to have run.

after(cleanup);

const MAX_LOG_READ_BYTES = 8 * 1024 * 1024; // mirrors state.ts
const READ_ATTEMPTS = 5; // mirrors state.ts
const row = (n: number): string => `${JSON.stringify({ ts: 't', client: 'cli', event: 'e', action: `l${n}` })}\n`;

function repo(content: string): { root: string; log: string } {
  const root = workspace();
  fs.mkdirSync(path.join(root, STATE_DIR), { mode: 0o700 });
  const log = path.join(root, STATE_DIR, LOG_FILE);
  fs.writeFileSync(log, content, { mode: 0o600 });
  return { root, log };
}
const actions = (lines: string[]): string[] => lines.map((l) => (JSON.parse(l) as { action: string }).action);

describe('readLog: a log that is appended to while it is read', () => {
  test('one append during the read: the read is repeated and returns the lines, not an empty log', () => {
    const { root, log } = repo(row(1) + row(2) + row(3));
    let reads = 0;
    const lines = readLog(root, 10, {
      afterRead: () => {
        if (++reads === 1) fs.appendFileSync(log, row(4));
      },
    });
    assert.equal(reads, 2, 'read once, saw the change, read again');
    assert.deepEqual(actions(lines), ['l1', 'l2', 'l3', 'l4']);
  });

  test('a log that keeps changing is read a bounded number of times, then shown as empty (never a mixed result, never a loop)', () => {
    const { root, log } = repo(row(1) + row(2));
    let reads = 0;
    const lines = readLog(root, 10, {
      afterRead: () => {
        reads++;
        fs.appendFileSync(log, row(100 + reads));
      },
    });
    assert.equal(reads, READ_ATTEMPTS);
    assert.deepEqual(lines, []);
  });

  test('an unchanged log is read exactly once', () => {
    const { root } = repo(row(1) + row(2));
    let reads = 0;
    const lines = readLog(root, 10, { afterRead: () => void reads++ });
    assert.equal(reads, 1);
    assert.deepEqual(actions(lines), ['l1', 'l2']);
  });
});

describe('readLog: refusals other than "changed while reading" are not retried', () => {
  test('a log beyond the read bound is not loaded and not retried', () => {
    const { root, log } = repo('');
    fs.truncateSync(log, MAX_LOG_READ_BYTES + 1);
    let inspected = 0;
    assert.deepEqual(readLog(root, 10, { afterInspect: () => void inspected++ }), []);
    assert.equal(inspected, 1);
  });

  test('a symbolic link as the log is refused at once', { skip: fileSymlinksWork }, (t) => {
    const { root, log } = repo('');
    const real = path.join(root, 'elsewhere.log');
    fs.writeFileSync(real, row(1));
    fs.rmSync(log);
    try {
      fs.symlinkSync(real, log);
    } catch {
      return void t.skip('symbolic links cannot be created here');
    }
    let inspected = 0;
    assert.deepEqual(readLog(root, 10, { afterInspect: () => void inspected++ }), []);
    assert.equal(inspected, 0, 'refused by the first check, before any read');
  });
});
