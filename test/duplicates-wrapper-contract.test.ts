import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { findDuplicates, type DuplicateDraft, type DuplicateInput } from '../src/core/ast/duplicates.js';
import { indexProject } from '../src/core/ast/indexer.js';
import type { FileInfo, Sym } from '../src/core/ast/types.js';
import { cleanup, context, info, workspace } from './helpers.js';

after(cleanup);

// Redundant-wrapper contract verification. The unit tests build the stored facts by hand so that a missing fact is exactly missing;
// the parsed tests show the same rules on real source.

const fn = (name: string, extra: Partial<Sym> = {}): Sym => ({ name, kind: 'function', line: 1, signature: `function ${name}()`, ...extra });
const file = (path: string, ...symbols: Sym[]): FileInfo => ({ ...info(path), symbols });
const input = (files: FileInfo[]): DuplicateInput => ({
  files,
  id: (p) => p,
  isTest: () => false,
  isFrameworkFile: () => false,
  isRuntimeDir: () => false,
  genericNames: new Set(),
  exportUsed: () => false,
  importTargets: () => [],
  nearThreshold: 0.5,
});

const TYPED = ['a:number', 'b:number'];

// A private wrapper `calculate` that forwards to `compute` in the same file, with the facts of each side overridable.
function wrapperFindings(wrapper: Partial<Sym>, target: Partial<Sym>): DuplicateDraft[] {
  const facts = { params: TYPED, returns: 'number' };
  const drafts = findDuplicates(input([file('src/a.ts', fn('compute', { ...facts, ...target }), fn('calculate', { ...facts, forwards: { callee: 'compute' }, ...wrapper }))]));
  return drafts.filter((d) => d.rule === 'redundant-wrapper');
}
const only = (drafts: DuplicateDraft[]): DuplicateDraft => {
  assert.equal(drafts.length, 1, JSON.stringify(drafts.map((d) => d.key)));
  return drafts[0];
};
const without = (key: 'params' | 'returns'): Partial<Sym> => ({ [key]: undefined });
const claimsReturnMatch = (d: DuplicateDraft): boolean => d.evidence.some((e) => /return type (annotation )?matches|return type match/.test(e));
const claimsParameterMatch = (d: DuplicateDraft): boolean => d.evidence.some((e) => /parameter count and parameter annotations match/.test(e));

test('matching contracts: the wrapper is still reported with high confidence and states what was compared', () => {
  const d = only(wrapperFindings({}, {}));
  assert.equal(d.key, 'redundant-wrapper|src/a.ts:calculate');
  assert.equal(d.confidence, 'high');
  assert.equal(d.severity, 'medium');
  assert.ok(claimsParameterMatch(d), d.evidence.join('\n'));
  assert.ok(d.evidence.some((e) => /declared return type matches/.test(e)), d.evidence.join('\n'));
  assert.ok(!d.evidence.some((e) => /not verified|confidence lowered/.test(e)), d.evidence.join('\n'));
  assert.equal(d.duplicate?.confidence, 'high');
  assert.equal(d.duplicate?.comparisons.length, 1);
});

test('renamed but equivalent parameters are still a wrapper, and the evidence says only the names differ', () => {
  const d = only(wrapperFindings({ params: ['x:number', 'y:number'] }, {}));
  assert.equal(d.confidence, 'high');
  assert.ok(d.evidence.some((e) => /only the parameter names differ/.test(e)), d.evidence.join('\n'));
  // Optional and default markers are part of the shape, so a renamed optional parameter is equivalent to another optional one.
  const optional = only(wrapperFindings({ params: ['x?:number'] }, { params: ['a?:number'] }));
  assert.equal(optional.confidence, 'high');
});

test('missing parameter facts are not a matching contract: the finding is only a possible wrapper', () => {
  for (const [label, wrapper, target] of [
    ['wrapper', without('params'), {}],
    ['wrapped function', {}, without('params')],
    ['both', without('params'), without('params')],
  ] as const) {
    const d = only(wrapperFindings(wrapper, target));
    assert.equal(d.confidence, 'low', label);
    assert.equal(d.severity, 'low', label);
    assert.equal(d.duplicate?.confidence, 'low', label);
    assert.match(d.message, /^Possible redundant wrapper/, label);
    assert.ok(!claimsParameterMatch(d), `${label}: must not claim the parameters match\n${d.evidence.join('\n')}`);
    assert.ok(d.evidence.some((e) => /not verified: parameter facts are missing/.test(e)), `${label}\n${d.evidence.join('\n')}`);
    assert.ok(d.evidence.some((e) => /confidence lowered/.test(e)), label);
    assert.ok(d.duplicate?.caveats.some((c) => /parameter facts are missing/.test(c)), label);
  }
  // The names in the evidence are the ones whose facts are missing.
  assert.match(only(wrapperFindings(without('params'), {})).evidence.join('\n'), /missing for calculate, so/);
  assert.match(only(wrapperFindings({}, without('params'))).evidence.join('\n'), /missing for compute, so/);
});

test('a missing return type is never reported as a matching return type, and keeps a same-file wrapper below high confidence', () => {
  for (const [label, wrapper, target] of [
    ['wrapper has none', without('returns'), {}],
    ['wrapped function has none', {}, without('returns')],
    ['neither has one', without('returns'), without('returns')],
  ] as const) {
    const d = only(wrapperFindings(wrapper, target));
    assert.equal(d.confidence, 'medium', `${label}: high needs the whole contract compared`);
    assert.equal(d.severity, 'low', label);
    assert.equal(d.duplicate?.confidence, 'medium', label);
    assert.ok(!claimsReturnMatch(d), `${label}: must not claim the return types match\n${d.evidence.join('\n')}`);
    assert.ok(d.evidence.some((e) => /not verified: return types were not compared/.test(e)), `${label}\n${d.evidence.join('\n')}`);
    assert.ok(claimsParameterMatch(d), `${label}: the parameters were compared and still match`);
    assert.ok(d.duplicate?.caveats.some((c) => /return types were not compared/.test(c)), label);
  }
  assert.match(only(wrapperFindings(without('returns'), {})).evidence.join('\n'), /calculate has no declared return type/);
  assert.match(only(wrapperFindings(without('returns'), without('returns'))).evidence.join('\n'), /calculate and compute have no declared return type/);
});

test('a missing return type on a cross-file wrapper stays medium and says so, and still ranks above a wrapper with missing parameter facts', () => {
  const run = (wrapperReturns: string | undefined, targetReturns: string | undefined): DuplicateDraft => {
    const util = file('src/util.ts', fn('compute', { params: TYPED, exportName: 'compute', ...(targetReturns ? { returns: targetReturns } : {}) }));
    const a: FileInfo = {
      ...file('src/a.ts', fn('calculate', { params: TYPED, forwards: { callee: 'compute' }, ...(wrapperReturns ? { returns: wrapperReturns } : {}) })),
      imports: [{ source: './util', names: ['compute'], line: 1, kind: 'import', typeOnly: false, bindings: [{ local: 'compute', imported: 'compute' }] }],
    };
    return only(findDuplicates({ ...input([util, a]), importTargets: () => ['src/util.ts'] }).filter((d) => d.rule === 'redundant-wrapper'));
  };
  assert.equal(run('number', 'number').confidence, 'medium');
  for (const [label, wrapperReturns, targetReturns] of [['wrapper has none', undefined, 'number'], ['wrapped function has none', 'number', undefined], ['neither', undefined, undefined]] as const) {
    const d = run(wrapperReturns, targetReturns);
    assert.equal(d.confidence, 'medium', label);
    assert.ok(!claimsReturnMatch(d), label);
    assert.ok(d.evidence.some((e) => /not verified: return types were not compared/.test(e)), `${label}\n${d.evidence.join('\n')}`);
  }
  // Missing parameter facts rank below it.
  const util = file('src/util.ts', fn('compute', { returns: 'number', exportName: 'compute' }));
  const a: FileInfo = {
    ...file('src/a.ts', fn('calculate', { params: TYPED, returns: 'number', forwards: { callee: 'compute' } })),
    imports: [{ source: './util', names: ['compute'], line: 1, kind: 'import', typeOnly: false, bindings: [{ local: 'compute', imported: 'compute' }] }],
  };
  const unknown = only(findDuplicates({ ...input([util, a]), importTargets: () => ['src/util.ts'] }).filter((d) => d.rule === 'redundant-wrapper'));
  assert.equal(unknown.confidence, 'low');
});

test('different parameter counts are another contract: not a wrapper', () => {
  assert.deepEqual(wrapperFindings({ params: ['a:number'] }, {}), []);
  assert.deepEqual(wrapperFindings({}, { params: ['a:number', 'b:number', 'c:number'] }), []);
  assert.deepEqual(wrapperFindings({ params: [] }, {}), []);
});

test('different parameter types, optionality or return types are another contract: not a wrapper', () => {
  assert.deepEqual(wrapperFindings({ params: ['a:string', 'b:number'] }, {}), []);
  assert.deepEqual(wrapperFindings({ params: ['a?:number', 'b:number'] }, {}), [], 'optional against required');
  assert.deepEqual(wrapperFindings({ returns: 'string' }, {}), []);
  assert.deepEqual(wrapperFindings({ async: true }, {}), [], 'an async wrapper around a synchronous function');
});

test('a wrapper whose callee is not indexed keeps its low confidence and claims no comparison', () => {
  const a: FileInfo = {
    ...file('src/a.ts', fn('calculate', { params: TYPED, returns: 'number', forwards: { callee: 'elsewhere' } })),
    imports: [{ source: 'some-package', names: ['elsewhere'], line: 1, kind: 'import', typeOnly: false, bindings: [{ local: 'elsewhere', imported: 'elsewhere' }] }],
  };
  const drafts = findDuplicates(input([a]));
  const d = only(drafts.filter((x) => x.rule === 'redundant-wrapper'));
  assert.equal(d.confidence, 'low');
  assert.ok(!claimsParameterMatch(d) && !claimsReturnMatch(d));
  assert.equal(d.duplicate?.comparisons.length, 0);
});

test('findings keep a deterministic key and order whatever the facts', () => {
  const a = wrapperFindings(without('returns'), {});
  const b = wrapperFindings(without('returns'), {});
  assert.deepEqual(a.map((d) => d.key), b.map((d) => d.key));
  assert.deepEqual(a.map((d) => d.evidence), b.map((d) => d.evidence));
  assert.equal(a[0].key, wrapperFindings({}, {})[0].key, 'the key does not depend on how complete the facts are');
});

// ---- the same rules on parsed source

const ts = (...lines: string[]): string => `${lines.join('\n')}\n`;
async function wrappers(files: Record<string, string>): Promise<DuplicateDraft[]> {
  const ctx = context(workspace(files));
  const { findings } = analyzeProject(await indexProject(ctx), ctx.config);
  return findings.filter((f) => f.rule === 'redundant-wrapper') as unknown as DuplicateDraft[];
}

test('parsed source: an annotated wrapper is high confidence, an unannotated one is reported with the gap spelled out', async () => {
  const typed = await wrappers({
    'src/a.ts': ts('function compute(a: number, b: number): number {', '  return a * 31 + b;', '}', 'function calculate(a: number, b: number): number {', '  return compute(a, b);', '}', 'export const run = (x: number) => calculate(x, 2);'),
  });
  assert.equal(only(typed).confidence, 'high');

  const untyped = await wrappers({
    'src/a.ts': ts('function compute(a: number, b: number) {', '  return a * 31 + b;', '}', 'function calculate(a: number, b: number) {', '  return compute(a, b);', '}', 'export const run = (x: number) => calculate(x, 2);'),
  });
  const d = only(untyped);
  assert.equal(d.key, 'redundant-wrapper|src/a.ts:calculate');
  assert.equal(d.confidence, 'medium');
  assert.ok(!claimsReturnMatch(d), d.evidence.join('\n'));
  assert.ok(d.evidence.some((e) => /return types were not compared/.test(e)), d.evidence.join('\n'));
});

test('parsed source: other parameter counts and types are not wrappers', async () => {
  const count = await wrappers({
    'src/a.ts': ts('function compute(a: number, b: number): number {', '  return a * 31 + b;', '}', 'function calculate(a: number): number {', '  return compute(a);', '}', 'export const run = (x: number) => calculate(x);'),
  });
  assert.deepEqual(count, []);
  const types = await wrappers({
    'src/a.ts': ts('function compute(a: number, b: number): number {', '  return a * 31 + b;', '}', 'function calculate(a: string, b: number): number {', '  return compute(a, b);', '}', 'export const run = (x: string) => calculate(x, 2);'),
  });
  assert.deepEqual(types, []);
});
