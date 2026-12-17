import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { defaultState, loadState, saveState, StateConflictError, updateState } from '../src/integrations/state.js';
import { fileSymlinksWork } from './helpers.js';

// Tests for versioned, refuse-if-stale writes of .guardian/integrations.json. The "concurrent" operations are interleaved deterministically
// (hooks run at the points where a second process could act); no timing is involved. A real two-process race is NOT covered here.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m8s-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const file = (root: string): string => path.join(root, '.guardian', 'integrations.json');
const seeded = (): string => {
  const root = tmp();
  const state = defaultState();
  state.clients['claude-code'] = { enabled: true, mode: 'automatic', installed: [] };
  saveState(root, state);
  return root;
};
const load = (root: string) => {
  const loaded = loadState(root);
  assert.ok(loaded?.ok);
  return loaded.state;
};

describe('stale updates are refused, not overwritten', () => {
  test('two copies loaded from the same file: the second save is refused and the first change is kept', () => {
    const root = seeded();
    const a = load(root);
    const b = load(root);
    a.enabled = false;
    saveState(root, a);
    b.limits.timeoutMs = 1000;
    assert.throws(() => saveState(root, b), StateConflictError);
    const now = load(root);
    assert.equal(now.enabled, false, 'the first update is not lost');
    assert.equal(now.limits.timeoutMs, defaultState().limits.timeoutMs, 'the refused update was not half-applied');
  });

  test('a file edited by hand after it was loaded is not overwritten either', () => {
    const root = seeded();
    const a = load(root);
    const edited = `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file(root), 'utf8')), enabled: false }, null, 2)}\n`;
    fs.writeFileSync(file(root), edited);
    a.limits.timeoutMs = 1000;
    assert.throws(() => saveState(root, a), StateConflictError);
    assert.equal(fs.readFileSync(file(root), 'utf8'), edited);
  });

  test('a state that was never loaded may only create the file, never replace one', () => {
    const root = seeded();
    const before = fs.readFileSync(file(root), 'utf8');
    assert.throws(() => saveState(root, defaultState()), StateConflictError);
    assert.equal(fs.readFileSync(file(root), 'utf8'), before);
  });

  test('the same State object can be saved twice (its version is renewed after each save)', () => {
    const root = seeded();
    const a = load(root);
    a.enabled = false;
    saveState(root, a);
    a.enabled = true;
    saveState(root, a);
    assert.equal(load(root).enabled, true);
  });
});

describe('updateState keeps both of two concurrent changes to different settings', () => {
  test('a change made between this one\'s read and its save is kept; this one is applied on top', () => {
    const root = seeded();
    let competing = false;
    const first = updateState(
      root,
      (s) => void (s.enabled = false),
      {
        beforeSave: () => {
          if (competing) return;
          competing = true;
          const second = updateState(root, (s) => void (s.limits.timeoutMs = 1000));
          assert.ok(second.ok);
        },
      },
    );
    assert.ok(first.ok);
    assert.equal(first.attempts, 2, 'the first attempt was stale and was redone from the newer state');
    const now = load(root);
    assert.equal(now.enabled, false);
    assert.equal(now.limits.timeoutMs, 1000);
    assert.deepEqual(Object.keys(now.clients), ['claude-code']);
  });

  test('a change that lands in the last instant before the rename is detected too', () => {
    const root = seeded();
    let competing = false;
    const first = updateState(root, (s) => void (s.clients['claude-code'] && (s.clients['claude-code'].mode = 'manual')), {
      hooks: {
        beforeRenameCall: () => {
          if (competing) return;
          competing = true;
          assert.ok(updateState(root, (s) => void (s.privacy.log = 'off')).ok);
        },
      },
    });
    assert.ok(first.ok);
    assert.equal(first.attempts, 2);
    const now = load(root);
    assert.equal(now.clients['claude-code']?.mode, 'manual');
    assert.equal(now.privacy.log, 'off');
  });

  test('three other updates landing during one operation are all present at the end', () => {
    const root = seeded();
    let competing = false;
    const first = updateState(root, (s) => void (s.enabled = false), {
      beforeSave: () => {
        if (competing) return;
        competing = true;
        assert.ok(updateState(root, (s) => void (s.limits.maxContextTokens = 500)).ok);
        assert.ok(updateState(root, (s) => void (s.privacy.level = 'paths-only')).ok);
        assert.ok(updateState(root, (s) => void (s.limits.timeoutMs = 1000)).ok);
      },
    });
    assert.ok(first.ok);
    const now = load(root);
    assert.equal(now.enabled, false);
    assert.equal(now.limits.maxContextTokens, 500);
    assert.equal(now.limits.timeoutMs, 1000);
    assert.equal(now.privacy.level, 'paths-only');
  });

  test('when others keep winning, it gives up with a clear message and leaves their state', () => {
    const root = seeded();
    let n = 0;
    const result = updateState(root, (s) => void (s.enabled = false), {
      maxAttempts: 3,
      beforeSave: () => {
        n++;
        const raw = JSON.parse(fs.readFileSync(file(root), 'utf8')) as Record<string, unknown>;
        raw.limits = { ...(raw.limits as object), timeoutMs: 1000 + n };
        fs.writeFileSync(file(root), `${JSON.stringify(raw, null, 2)}\n`);
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, 'conflict');
      assert.match(result.problem, /changed by another command/);
    }
    const now = load(root);
    assert.equal(now.limits.timeoutMs, 1003, 'the newest competing state is what remains');
    assert.equal(now.enabled, true, 'the refused change was not written');
  });
});

describe('invalid, missing and interrupted', () => {
  test('an invalid state file is never replaced by an update', () => {
    const root = seeded();
    fs.writeFileSync(file(root), '{ this is not json');
    const result = updateState(root, (s) => void (s.enabled = false), { create: true });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.kind, 'invalid');
    assert.equal(fs.readFileSync(file(root), 'utf8'), '{ this is not json');
  });

  test('a missing file is created only on request', () => {
    const root = tmp();
    const none = updateState(root, (s) => void (s.enabled = false));
    assert.equal(none.ok, false);
    if (!none.ok) assert.equal(none.kind, 'missing');
    assert.equal(fs.existsSync(file(root)), false);
    assert.ok(updateState(root, (s) => void (s.enabled = false), { create: true }).ok);
    assert.equal(load(root).enabled, false);
  });

  test('a write that dies before the rename leaves the old state, no staging file and no lock', () => {
    const root = seeded();
    const before = fs.readFileSync(file(root), 'utf8');
    const state = load(root);
    state.enabled = false;
    assert.throws(
      () =>
        saveState(root, state, {
          beforeRenameCall: () => {
            throw new Error('simulated crash');
          },
        }),
      /simulated crash/,
    );
    assert.equal(fs.readFileSync(file(root), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(root, '.guardian')).sort(), ['integrations.json']);
    // the next writer is not blocked by anything
    assert.ok(updateState(root, (s) => void (s.enabled = false)).ok);
    assert.equal(load(root).enabled, false);
  });

  test('no lock or temporary file remains after successful updates', () => {
    const root = seeded();
    for (let i = 0; i < 5; i++) assert.ok(updateState(root, (s) => void (s.limits.timeoutMs = 1000 + i)).ok);
    assert.deepEqual(fs.readdirSync(path.join(root, '.guardian')).sort(), ['integrations.json']);
  });

  test('POSIX: a new state file is 0600 and an existing file keeps its permission bits', { skip: process.platform === 'win32' }, () => {
    const root = tmp();
    assert.ok(updateState(root, (s) => void (s.enabled = true), { create: true }).ok);
    assert.equal(fs.statSync(file(root)).mode & 0o777, 0o600);
    fs.chmodSync(file(root), 0o640);
    assert.ok(updateState(root, (s) => void (s.enabled = false)).ok);
    assert.equal(fs.statSync(file(root)).mode & 0o777, 0o640);
  });

  test('POSIX: a symbolic link in place of the state file is refused, not followed', { skip: fileSymlinksWork }, () => {
    const root = seeded();
    const real = path.join(root, 'elsewhere.json');
    fs.renameSync(file(root), real);
    fs.symlinkSync(real, file(root));
    const result = updateState(root, (s) => void (s.enabled = false));
    assert.equal(result.ok, false);
    assert.equal(fs.lstatSync(file(root)).isSymbolicLink(), true);
  });
});
