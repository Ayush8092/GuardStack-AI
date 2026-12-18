import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { DEFAULT_PRIVACY, defaultState, loadState, updateState, validateState } from '../src/integrations/state.js';

// Regression tests for strict validation of the "privacy" section of .guardian/integrations.json. Defaults apply only when the section is
// ABSENT. A section that is present but malformed is rejected: falling back to the defaults (the most permissive values) would silently
// weaken a privacy choice that was damaged or tampered with.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-state-privacy-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const base = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ schema: 1, enabled: true, clients: {}, limits: {}, ...extra });
const PROBLEM = /privacy/;

describe('validateState: privacy', () => {
  test('absent privacy gets the documented defaults', () => {
    const r = validateState(base());
    assert.ok(r.ok);
    assert.deepEqual(r.state.privacy, { level: 'full', log: 'metadata' });
    assert.deepEqual(r.state.privacy, DEFAULT_PRIVACY);
  });

  test('an empty privacy object is valid and gets the defaults', () => {
    const r = validateState(base({ privacy: {} }));
    assert.ok(r.ok);
    assert.deepEqual(r.state.privacy, DEFAULT_PRIVACY);
  });

  test('valid partial privacy keeps what was given and defaults only what is missing', () => {
    const level = validateState(base({ privacy: { level: 'paths-only' } }));
    assert.ok(level.ok);
    assert.deepEqual(level.state.privacy, { level: 'paths-only', log: 'metadata' });
    const log = validateState(base({ privacy: { log: 'off' } }));
    assert.ok(log.ok);
    assert.deepEqual(log.state.privacy, { level: 'full', log: 'off' });
  });

  test('a complete valid privacy object is kept exactly', () => {
    const r = validateState(base({ privacy: { level: 'paths-only', log: 'off' } }));
    assert.ok(r.ok);
    assert.deepEqual(r.state.privacy, { level: 'paths-only', log: 'off' });
  });

  for (const [name, value] of [
    ['null', null],
    ['an array', []],
    ['a non-empty array', [{ level: 'paths-only' }]],
    ['a string', 'paths-only'],
    ['an empty string', ''],
    ['a number', 0],
    ['a boolean', false],
  ] as [string, unknown][]) {
    test(`an explicitly supplied privacy that is ${name} is rejected, never replaced by the defaults`, () => {
      const r = validateState(base({ privacy: value }));
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.problem, PROBLEM);
    });
  }

  test('an invalid privacy level is rejected', () => {
    for (const level of ['strict', '', 'FULL', 1, true, null, ['full']]) {
      const r = validateState(base({ privacy: { level } }));
      assert.equal(r.ok, false, `level ${JSON.stringify(level)}`);
      if (!r.ok) assert.match(r.problem, PROBLEM);
    }
  });

  test('an invalid logging mode is rejected', () => {
    for (const log of ['verbose', '', 'METADATA', 0, false, null, ['off']]) {
      const r = validateState(base({ privacy: { log } }));
      assert.equal(r.ok, false, `log ${JSON.stringify(log)}`);
      if (!r.ok) assert.match(r.problem, PROBLEM);
    }
  });

  test('one valid and one invalid field is still rejected as a whole (the valid one does not rescue it)', () => {
    assert.equal(validateState(base({ privacy: { level: 'paths-only', log: 'loud' } })).ok, false);
    assert.equal(validateState(base({ privacy: { level: 'open', log: 'off' } })).ok, false);
  });
});

describe('loadState and updateState: a malformed privacy section is never written over', () => {
  const stateFile = (root: string): string => path.join(root, '.guardian', 'integrations.json');
  const put = (root: string, raw: unknown): string => {
    fs.mkdirSync(path.join(root, '.guardian'), { recursive: true });
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    fs.writeFileSync(stateFile(root), text);
    return text;
  };

  test('loadState reports the file as invalid for privacy: null', () => {
    const root = tmp();
    put(root, base({ privacy: null }));
    const loaded = loadState(root);
    assert.ok(loaded && !loaded.ok);
    if (loaded && !loaded.ok) assert.match(loaded.problem, PROBLEM);
  });

  test('updateState refuses to touch it and leaves the file byte for byte as it was', () => {
    const root = tmp();
    const before = put(root, base({ privacy: [] }));
    const result = updateState(root, (state) => void (state.enabled = false));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.kind, 'invalid');
    assert.equal(fs.readFileSync(stateFile(root), 'utf8'), before);
  });

  test('a valid partial privacy is saved back with the defaults written out explicitly', () => {
    const root = tmp();
    put(root, base({ privacy: { level: 'paths-only' } }));
    const result = updateState(root, (state) => void (state.enabled = true));
    assert.ok(result.ok);
    const saved = JSON.parse(fs.readFileSync(stateFile(root), 'utf8')) as { privacy: unknown };
    assert.deepEqual(saved.privacy, { level: 'paths-only', log: 'metadata' });
  });

  test('the default state still validates (round trip)', () => {
    const r = validateState(JSON.parse(JSON.stringify(defaultState())) as unknown);
    assert.ok(r.ok);
  });
});
