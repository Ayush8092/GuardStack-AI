import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileSymlinksWork, hardLinksWork, replaceFile } from './helpers.js';
import { DEFAULT_LIMITS, LIMIT_RANGES, loadState, updateState, validateLimits, validateState, type Limits } from '../src/integrations/state.js';

// Regression tests for (1) loadState() reading through one verified descriptor (no stat-then-read of the path) and (2) strict validation of
// "limits": defaults apply only when the section or a key is ABSENT; anything explicit and malformed is rejected, never defaulted.
// The swaps in (1) are exact (test seams), not timing based. Windows is not covered: see docs/integrations.md.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-state-read-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const base = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ schema: 1, enabled: true, clients: {}, ...extra });
const stateText = (extra: Record<string, unknown> = {}): string => JSON.stringify(base(extra));
function repo(text: string | null = stateText({ limits: {} })): { root: string; file: string } {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.guardian'));
  const file = path.join(root, '.guardian', 'integrations.json');
  if (text !== null) fs.writeFileSync(file, text);
  return { root, file };
}
// Windows-compatible replacement (temporary file, unlink, rename into the vacant path; rename-over on POSIX): see replaceFile in helpers.ts. It throws if the
// replacement did not happen, and every swap below records that its callback ran to the end, which the tests assert.
const replaceWith = replaceFile;
const TAMPERED = stateText({ privacy: { level: 'paths-only', log: 'off' }, limits: { maxContextTokens: 100 } });

describe('validateState: limits', () => {
  test('absent limits and absent keys get the defaults', () => {
    const none = validateState(base());
    assert.ok(none.ok);
    assert.deepEqual(none.state.limits, DEFAULT_LIMITS);
    const partial = validateState(base({ limits: { timeoutMs: 1000 } }));
    assert.ok(partial.ok);
    assert.deepEqual(partial.state.limits, { ...DEFAULT_LIMITS, timeoutMs: 1000 });
  });

  for (const [label, value] of [['null', null], ['a list', []], ['a string', 'x'], ['a number', 5], ['true', true]] as const) {
    test(`an explicit limits that is ${label} is rejected, not defaulted`, () => {
      const r = validateState(base({ limits: value }));
      assert.equal(r.ok, false);
    });
  }

  for (const key of Object.keys(LIMIT_RANGES) as (keyof Limits)[]) {
    const [min, max] = LIMIT_RANGES[key];
    test(`limits.${key}: bounds are inclusive, malformed explicit values are rejected`, () => {
      for (const ok of [min, max]) assert.ok(validateState(base({ limits: { [key]: ok } })).ok, `${ok} is valid`);
      for (const bad of [min - 1, max + 1, 1.5, -0.5, null, '1200', true, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
        const r = validateState(base({ limits: { [key]: bad } }));
        assert.equal(r.ok, false, `${String(bad)} must be rejected`);
        if (!r.ok) assert.match(r.problem, new RegExp(`limits\\.${key}`));
      }
    });
  }

  test('validateLimits itself rejects a non-object and keeps defaults for an empty object', () => {
    assert.equal(validateLimits(null).ok, false);
    const empty = validateLimits({});
    assert.ok(empty.ok);
    assert.deepEqual(empty.limits, DEFAULT_LIMITS);
  });
});

describe('loadState: one verified descriptor', () => {
  test('plain behaviour: missing is null, valid is returned, invalid JSON and oversize are reported', () => {
    assert.equal(loadState(repo(null).root), null);
    const ok = loadState(repo().root);
    assert.ok(ok?.ok);
    const bad = loadState(repo('{nope').root);
    assert.ok(bad && !bad.ok && /not valid JSON/.test(bad.problem));
    const big = loadState(repo(' '.repeat(64 * 1024 + 1)).root);
    assert.ok(big && !big.ok && /too large/.test(big.problem));
    const exact = loadState(repo(stateText({ limits: {} }) + ' '.repeat(64 * 1024 - stateText({ limits: {} }).length)).root);
    assert.ok(exact?.ok, 'a file of exactly the size bound is read');
  });

  test('a file swapped for a different one after the inspection is refused and its content is not used', () => {
    const { root, file } = repo();
    let replaced = false;
    const r = loadState(root, { afterInspect: () => { replaceWith(file, TAMPERED); replaced = true; } });
    assert.ok(replaced, 'the replacement completed');
    assert.ok(r && !r.ok);
    assert.match(r.problem, /cannot be read safely/);
    assert.doesNotMatch(r.problem, /EPERM|EACCES|EBUSY/, 'refused by the identity check, not by an incidental OS error');
    assert.equal(fs.readFileSync(file, 'utf8'), TAMPERED, 'the replacement is left as it is and was not used');
  });

  test('a file swapped after it was opened is not read as the replacement: the opened (old) file is what is verified', () => {
    const { root, file } = repo();
    let replaced = false;
    const r = loadState(root, { afterOpen: () => { replaceWith(file, TAMPERED); replaced = true; } });
    assert.ok(replaced, 'the replacement completed');
    assert.ok(r && !r.ok, 'the path no longer names the opened file, so nothing is returned');
    assert.doesNotMatch(r.problem, /EPERM|EACCES|EBUSY/, 'refused by the identity check, not by an incidental OS error');
  });

  test('a file replaced once while it was read is retried and the NEW complete file is returned (a normal concurrent update)', () => {
    const original = stateText({ limits: {}, enabled: true });
    const replacement = stateText({ limits: {}, enabled: false });
    const { root, file } = repo(original);
    const inoBefore = fs.statSync(file, { bigint: true }).ino;
    let reads = 0;
    let replacements = 0;
    const r = loadState(root, {
      afterRead: () => {
        if (reads++ === 0) {
          replaceWith(file, replacement);
          replacements++;
        }
      },
    });
    assert.equal(replacements, 1, 'the replacement happened, and its callback ran to the end');
    assert.equal(reads, 2, 'exactly one retry');
    assert.notEqual(fs.statSync(file, { bigint: true }).ino, inoBefore, 'the path names a different file than the one first read');
    assert.equal(fs.readFileSync(file, 'utf8'), replacement, 'the file on disk is the complete replacement');
    assert.ok(r?.ok, 'the retry succeeded');
    assert.equal(r.state.enabled, false, 'the result is the whole new file, never a mix');
    assert.deepEqual(r.state, (validateState(JSON.parse(replacement)) as { ok: true; state: unknown }).state, 'the returned state equals the validated replacement file, in full');
  });

  test('a file that keeps changing is retried a bounded number of times, then reported (never an endless loop)', () => {
    const { root, file } = repo();
    let reads = 0;
    const r = loadState(root, { afterRead: () => { reads++; fs.appendFileSync(file, ' '); } });
    assert.ok(r && !r.ok && /changed while it was being read/.test(r.problem));
    assert.equal(reads, 5);
  });

  test('a symlink swap is never retried: one inspection, refused', { skip: fileSymlinksWork }, () => {
    const { root, file } = repo();
    const target = path.join(root, 'elsewhere.json');
    fs.writeFileSync(target, TAMPERED);
    let inspections = 0;
    const r = loadState(root, { afterInspect: () => { if (inspections++ === 0) { fs.rmSync(file); fs.symlinkSync(target, file); } } });
    assert.ok(r && !r.ok);
    assert.equal(inspections, 1);
  });

  test('a file rewritten in place while it was read is an error, never a mixed result', () => {
    const { root, file } = repo();
    const r = loadState(root, { afterRead: () => fs.appendFileSync(file, ' ') });
    assert.ok(r && !r.ok);
  });

  test('a file that grows past the bound between inspection and open is refused as too large (no stat of the path decides this)', () => {
    const { root, file } = repo();
    const r = loadState(root, { afterInspect: () => fs.writeFileSync(file, ' '.repeat(64 * 1024 + 1)) });
    assert.ok(r && !r.ok);
  });

  test('a file replaced by a symlink after the inspection is refused', { skip: fileSymlinksWork }, () => {
    const { root, file } = repo();
    const target = path.join(root, 'elsewhere.json');
    fs.writeFileSync(target, TAMPERED);
    const r = loadState(root, { afterInspect: () => { fs.rmSync(file); fs.symlinkSync(target, file); } });
    assert.ok(r && !r.ok);
  });

  test('a symlink, a hard-linked file and a directory are refused up front', { skip: fileSymlinksWork || hardLinksWork }, () => {
    const a = repo(null);
    fs.writeFileSync(path.join(a.root, 'real.json'), stateText({ limits: {} }));
    fs.symlinkSync(path.join(a.root, 'real.json'), a.file);
    assert.ok(loadState(a.root) && !loadState(a.root)!.ok);
    const b = repo();
    fs.linkSync(b.file, path.join(b.root, 'twin.json'));
    assert.ok(loadState(b.root) && !loadState(b.root)!.ok);
    const c = repo(null);
    fs.mkdirSync(c.file);
    assert.ok(loadState(c.root) && !loadState(c.root)!.ok);
  });

  test('an invalid limits value in the file makes the whole record invalid (automation stays inert) and updateState never rewrites it', () => {
    const { root, file } = repo(stateText({ limits: null }));
    const loaded = loadState(root);
    assert.ok(loaded && !loaded.ok && /limits/.test(loaded.problem));
    const before = fs.readFileSync(file, 'utf8');
    const u = updateState(root, (s) => { s.enabled = false; });
    assert.equal(u.ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the damaged file was neither repaired nor replaced');
  });
});
