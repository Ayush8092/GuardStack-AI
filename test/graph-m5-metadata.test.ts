import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/core/ast/analysis.js';
import type { FileInfo, ImportRef } from '../src/core/ast/types.js';

// M5 metadata: external edges keep WHICH names were imported from a package, and unresolved imports keep HOW they were imported. Built from
// synthetic files (no parser), so the rules are tested on their own.

const file = (path: string, imports: ImportRef[]): FileInfo => ({ path, lang: 'typescript', bytes: 10, lines: 3, symbols: [], imports, reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false });
const imp = (source: string, names: string[], line: number, extra: Partial<ImportRef> = {}): ImportRef => ({ source, names, line, kind: 'import', typeOnly: false, ...extra });

test('an external package keeps the distinct, sorted names imported from it across all imports in the file', () => {
  const a = analyze([file('src/a.ts', [imp('lodash', ['debounce'], 1), imp('lodash', ['default'], 2), imp('lodash', ['debounce', 'chunk'], 3), imp('zod', ['*'], 4), imp('chalk', [], 5)])]);
  const lodash = a.externals.get('src/a.ts')?.get('lodash');
  assert.deepEqual(lodash?.names, ['chunk', 'debounce', 'default']);
  assert.equal(lodash?.line, 1, 'the first line is kept');
  assert.deepEqual(a.externals.get('src/a.ts')?.get('zod')?.names, ['*']);
  assert.deepEqual(a.externals.get('src/a.ts')?.get('chalk')?.names, [], 'a side-effect import binds no names');
});

test('external names are capped so one file cannot make the document large', () => {
  const many = Array.from({ length: 300 }, (_, i) => `n${String(i).padStart(3, '0')}`);
  const a = analyze([file('src/a.ts', [imp('big-lib', many, 1)])]);
  assert.equal(a.externals.get('src/a.ts')?.get('big-lib')?.names?.length, 100);
});

test('nameCount stays exact beyond the 100-name cap, across several imports of the same package', () => {
  const a = analyze([file('src/a.ts', [imp('big-lib', Array.from({ length: 150 }, (_, i) => `a${String(i).padStart(3, '0')}`), 1), imp('big-lib', Array.from({ length: 150 }, (_, i) => `b${String(i).padStart(3, '0')}`), 2), imp('big-lib', ['a000'], 3)])]);
  const use = a.externals.get('src/a.ts')?.get('big-lib');
  assert.equal(use?.nameCount, 300);
  assert.equal(use?.names?.length, 100);
  assert.deepEqual(use?.names?.slice(0, 2), ['a000', 'a001']);
});

test('an unresolved import keeps its import kind and whether it runs at load time', () => {
  const a = analyze([
    file('src/a.ts', [
      imp('./missing-load', [], 1),
      imp('./missing-type', ['T'], 2, { typeOnly: true }),
      imp('./missing-lazy', [], 3, { kind: 'dynamic' }),
      imp('./missing-req', [], 4, { kind: 'require' }),
    ]),
  ]);
  const by = (spec: string) => a.unresolved.find((u) => u.spec === spec);
  assert.deepEqual([by('./missing-load')?.kind, by('./missing-load')?.runtime], ['import', true]);
  assert.deepEqual([by('./missing-type')?.kind, by('./missing-type')?.runtime], ['type-import', false]);
  assert.deepEqual([by('./missing-lazy')?.kind, by('./missing-lazy')?.runtime], ['dynamic', false]);
  assert.deepEqual([by('./missing-req')?.kind, by('./missing-req')?.runtime], ['require', true]);
});

test('the same unresolved specifier imported twice is one record: the first line, and a load-time import wins over a lazy one', () => {
  const a = analyze([file('src/a.ts', [imp('./gone', [], 2, { kind: 'dynamic' }), imp('./gone', [], 9)])]);
  const gone = a.unresolved.filter((u) => u.spec === './gone');
  assert.equal(gone.length, 1);
  assert.equal(gone[0]?.line, 2);
  assert.equal(gone[0]?.runtime, true);
  assert.equal(gone[0]?.kind, 'import');
});
