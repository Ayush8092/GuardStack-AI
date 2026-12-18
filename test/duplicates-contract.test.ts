import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDuplicates, type DuplicateInput } from '../src/core/ast/duplicates.js';
import { contractOf, describeContractSplit } from '../src/core/ast/similarity.js';
import { DuplicateTracker, type Entry } from '../src/core/context/compress.js';
import { symbolKey } from '../src/core/context/identity.js';
import type { FileInfo, Sym } from '../src/core/ast/types.js';
import { info } from './helpers.js';

// Pure-data tests (no parser, no cache): the duplicate rules and the context compressor work from stored facts, so these build the
// facts by hand. The end-to-end counterparts on parsed projects are in m3-m4-regressions.test.ts.

const fn = (name: string, extra: Partial<Sym> = {}): Sym => ({ name, kind: 'function', line: 1, signature: `function ${name}()`, ...extra });
const file = (path: string, ...symbols: Sym[]): FileInfo => ({ ...info(path), symbols });
const input = (files: FileInfo[], over: Partial<DuplicateInput> = {}): DuplicateInput => ({
  files,
  id: (p) => p,
  isTest: () => false,
  isFrameworkFile: () => false,
  isRuntimeDir: () => false,
  genericNames: new Set(),
  exportUsed: () => false,
  importTargets: () => [],
  nearThreshold: 0.5,
  ...over,
});

test('contractOf ignores parameter names but not types, optionality, return type or async', () => {
  assert.equal(contractOf({ params: ['a:number'] }), contractOf({ params: ['b:number'] }));
  assert.notEqual(contractOf({ params: ['a:number'] }), contractOf({ params: ['a:string'] }));
  assert.notEqual(contractOf({ params: ['a?:number'] }), contractOf({ params: ['a:number'] }));
  assert.notEqual(contractOf({ params: ['a'], returns: 'void' }), contractOf({ params: ['a'], returns: 'string' }));
  assert.notEqual(contractOf({ params: ['a'] }), contractOf({ params: ['a'], async: true }));
  assert.equal(describeContractSplit([{ params: ['a:number'] }, { params: ['b:number'] }]), undefined);
  assert.match(describeContractSplit([{ params: ['a:number'] }, { params: ['a:string'] }]) ?? '', /signatures differ/);
});

test('identical bodies with the same contract stay a high-confidence exact duplicate', () => {
  const drafts = findDuplicates(input([file('src/a.ts', fn('a', { bodyHash: 'h1', params: ['x:number'], returns: 'number' })), file('src/b.ts', fn('b', { bodyHash: 'h1', params: ['y:number'], returns: 'number' }))]));
  const exact = drafts.filter((d) => d.rule === 'duplicate-body');
  assert.equal(exact.length, 1);
  assert.equal(exact[0].confidence, 'high');
  assert.equal(exact[0].severity, 'high');
});

test('identical bodies with different parameter types are not a high-confidence duplicate', () => {
  const drafts = findDuplicates(input([file('src/a.ts', fn('a', { bodyHash: 'h1', params: ['x:number'] })), file('src/b.ts', fn('b', { bodyHash: 'h1', params: ['x:string'] }))]));
  const exact = drafts.filter((d) => d.rule === 'duplicate-body');
  assert.equal(exact.length, 1, 'still reported, so the duplicated text is not hidden');
  assert.equal(exact[0].confidence, 'medium');
  assert.equal(exact[0].severity, 'medium');
  assert.ok(exact[0].evidence.some((e) => /signatures differ/.test(e)), exact[0].evidence.join('\n'));
  assert.equal(exact[0].duplicate?.confidence, 'medium');
});

test('identical bodies with another return type or async-ness are not high confidence either', () => {
  for (const other of [{ returns: 'string' }, { async: true }] as Partial<Sym>[]) {
    const drafts = findDuplicates(input([file('src/a.ts', fn('a', { bodyHash: 'h1', params: ['x:number'] })), file('src/b.ts', fn('b', { bodyHash: 'h1', params: ['x:number'], ...other }))]));
    assert.equal(drafts.find((d) => d.rule === 'duplicate-body')?.confidence, 'medium', JSON.stringify(other));
  }
});

test('structural matches across different parameter types are lowered to low confidence', () => {
  const same = findDuplicates(input([file('src/a.ts', fn('a', { structHash: 's1', params: ['x:number'] })), file('src/b.ts', fn('b', { structHash: 's1', params: ['x:number'] }))]));
  assert.equal(same.find((d) => d.rule === 'similar-structure')?.confidence, 'medium');
  const differ = findDuplicates(input([file('src/a.ts', fn('a', { structHash: 's1', params: ['x:number'] })), file('src/b.ts', fn('b', { structHash: 's1', params: ['x:string'] }))]));
  const draft = differ.find((d) => d.rule === 'similar-structure');
  assert.equal(draft?.confidence, 'low');
  assert.equal(draft?.severity, 'low');
});

const sketchFn = (name: string, sketch: number[]): Sym => fn(name, { sketch, tokens: 60, params: [] });

test('near-duplicate detection reports when it is skipped because there are too many candidates', () => {
  const notes: string[] = [];
  const many = Array.from({ length: 6001 }, (_, i) => file(`src/f${i}.ts`, sketchFn(`fn${i}`, [i + 1])));
  findDuplicates(input(many, { onLimit: (n) => notes.push(n) }));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /near-duplicate detection was skipped/);
});

test('near-duplicate results report the pairs cut by the finding cap', () => {
  const notes: string[] = [];
  const files: FileInfo[] = [];
  for (let i = 0; i < 60; i++) {
    const shared = Array.from({ length: 30 }, (_, k) => i * 1000 + k + 1);
    files.push(file(`src/a${i}.ts`, sketchFn(`alpha${i}`, shared)), file(`src/b${i}.ts`, sketchFn(`beta${i}`, shared)));
  }
  const drafts = findDuplicates(input(files, { onLimit: (n) => notes.push(n) }));
  assert.equal(drafts.filter((d) => d.rule === 'near-duplicate').length, 50);
  assert.ok(notes.some((n) => /cut at 50 findings: 10 further/.test(n)), notes.join('\n'));
});

test('no limit note is raised for an ordinary small project', () => {
  const notes: string[] = [];
  findDuplicates(input([file('src/a.ts', sketchFn('a', [1, 2, 3])), file('src/b.ts', sketchFn('b', [9, 8, 7]))], { onLimit: (n) => notes.push(n) }));
  assert.deepEqual(notes, []);
});

// ---- context compression ------------------------------------------------------------------------------------------------------------

const entry = (name: string, over: Partial<Entry> = {}): Entry => ({ key: `src/${name}.ts::${name}`, file: `src/${name}.ts`, name, line: 1, kind: 'function', signature: `function ${name}()`, exported: true, role: 'match', notes: [], order: 0, bodyHash: 'same-body', ...over });

test('the compressor merges copies with the same body and the same contract', () => {
  const tracker = new DuplicateTracker();
  assert.equal(tracker.isDuplicate(entry('a', { params: ['x:number'], returns: 'number' })), false);
  assert.equal(tracker.isDuplicate(entry('b', { params: ['y:number'], returns: 'number' })), true);
});

test('the compressor never merges symbols whose bodies match but whose contracts or kinds differ', () => {
  const cases: Partial<Entry>[] = [{ params: ['x:string'] }, { params: ['x:number', 'y:number'] }, { params: ['x:number'], returns: 'string' }, { params: ['x:number'], async: true }, { params: ['x:number'], kind: 'const' }];
  for (const other of cases) {
    const tracker = new DuplicateTracker();
    tracker.isDuplicate(entry('a', { params: ['x:number'] }));
    assert.equal(tracker.isDuplicate(entry('b', other)), false, JSON.stringify(other));
    assert.deepEqual(tracker.allGroups(), []);
  }
});

test('overloads of one name are separate symbols with stable keys and are not merged', () => {
  const first = fn('parse', { line: 1, params: ['x:string'] });
  const second = fn('parse', { line: 5, params: ['x:number'] });
  const third = fn('other', { line: 9 });
  const f = file('src/p.ts', first, second, third);
  assert.equal(symbolKey(f, first), 'src/p.ts::parse');
  assert.equal(symbolKey(f, second), 'src/p.ts::parse#1');
  assert.equal(symbolKey(f, third), 'src/p.ts::other');
  const moved = { ...f, symbols: [{ ...first, line: 30 }, { ...second, line: 40 }, third] };
  assert.equal(symbolKey(moved, moved.symbols[1]), 'src/p.ts::parse#1', 'the key does not depend on line numbers');
  const tracker = new DuplicateTracker();
  const a = entry('parse', { key: symbolKey(f, first), file: 'src/p.ts', params: ['x:string'] });
  const b = entry('parse', { key: symbolKey(f, second), file: 'src/p.ts', params: ['x:number'], line: 5 });
  tracker.isDuplicate(a);
  assert.equal(tracker.isDuplicate(b), false);
});
