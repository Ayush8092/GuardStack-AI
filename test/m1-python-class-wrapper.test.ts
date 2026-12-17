import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// M1 remaining fixtures: class-method exact duplicates, Python exact / structural / near duplicates, and redundant-wrapper edge cases.
// FIXTURE results only (small, self-authored); they are not production accuracy calibration (docs/ACCURACY.md).

async function run(files: Record<string, string>) {
  const root = workspace(files);
  const ctx = context(root);
  const project = await indexProject(ctx);
  const analysis = analyzeProject(project, ctx.config);
  return { project, findings: analysis.findings };
}
const keys = (findings: Finding[], rule: string): string[] => findings.filter((f) => f.rule === rule).map((f) => f.key.split('|')[1]).sort();

const pyBody = (accum: string, tail: string, rounding: string) =>
  `    ${accum} = 0\n    for item in items:\n        if item.price > 0 and item.qty > 0:\n            ${accum} += item.price * item.qty\n        else:\n            ${accum} -= ${tail}\n    log("computing", ${accum})\n    return round(${accum}, ${rounding})\n`;

const python: Record<string, string> = {
  'package.json': '{"name":"py-fixture"}',
  'pkg/__init__.py': '',
  'pkg/a.py': `def order_total(items):\n${pyBody('total', '0', '2')}`,
  'pkg/b.py': `def cart_total(items):\n${pyBody('total', '0', '2')}`,
  // same control-flow shape, different identifiers and literals
  'pkg/c.py': `def basket_sum(items):\n${pyBody('sum_', '1', '3')}`,
  // one extra statement: token-similar but not structurally identical
  'pkg/d.py':
    'def order_total_audited(items):\n    total = 0\n    for item in items:\n        if item.price > 0 and item.qty > 0:\n            total += item.price * item.qty\n        else:\n            total -= 0\n    audit(items)\n    log("computing", total)\n    return round(total, 2)\n',
  // negative control: similar length, unrelated logic
  'pkg/e.py':
    'def read_table(path):\n    with open(path) as fh:\n        rows = [ln.strip().split(",") for ln in fh]\n    header, data = rows[0], rows[1:]\n    out = {}\n    for r in data:\n        out[r[0]] = dict(zip(header, r))\n    return out\n',
  'pkg/main.py':
    'from pkg.a import order_total\nfrom pkg.b import cart_total\nfrom pkg.c import basket_sum\nfrom pkg.d import order_total_audited\nfrom pkg.e import read_table\nprint(order_total([]), cart_total([]), basket_sum([]), order_total_audited([]), read_table("x"))\n',
};

test('Python: exact duplicate, structural variant and near duplicate are reported in their own tiers; the unrelated function is not flagged', async () => {
  const { project, findings } = await run(python);
  assert.equal(project.complete, true);
  assert.deepEqual(keys(findings, 'duplicate-body'), ['pkg/a.py:order_total,pkg/b.py:cart_total']);
  assert.deepEqual(keys(findings, 'similar-structure'), ['pkg/a.py:order_total,pkg/b.py:cart_total,pkg/c.py:basket_sum']);
  const near = keys(findings, 'near-duplicate');
  assert.ok(near.includes('pkg/a.py:order_total,pkg/d.py:order_total_audited'), `near-duplicate pairs: ${near.join(' | ')}`);
  assert.ok(!findings.some((f) => f.key.includes('read_table')), 'unrelated function must not appear in any duplicate finding');
  const near1 = findings.find((f) => f.rule === 'near-duplicate');
  assert.equal(near1?.confidence, 'low', 'near-duplicates carry low confidence');
  assert.equal(findings.find((f) => f.rule === 'duplicate-body')?.confidence, 'high');
});

test('Python: the three tiers do not report the same pair twice', async () => {
  const { findings } = await run(python);
  const exact = keys(findings, 'duplicate-body');
  const near = keys(findings, 'near-duplicate');
  assert.ok(!near.includes(exact[0]), 'an exact-duplicate pair is not repeated as a near-duplicate');
});

const method = (name: string, extra = '') =>
  `  ${name}(xs: number[]): number {\n    let t = 0;\n    for (const x of xs) { if (x > 0) { t += x * 2; } else { t -= 1; } }\n    ${extra}console.log('calc', t);\n    return Math.round(t * 100) / 100;\n  }\n`;

test('class methods: identical method bodies in different classes are one duplicate-body finding naming Class.method', async () => {
  const { project, findings } = await run({
    'package.json': '{"name":"cls"}',
    'src/index.ts': "import { A } from './a'; import { B } from './b'; import { C } from './c';\nconsole.log(new A().calc([1]), new B().calc([1]), new C().calc([1]));\n",
    'src/a.ts': `export class A {\n${method('calc')}}\n`,
    'src/b.ts': `export class B {\n  other(): number { return 1; }\n${method('calc')}}\n`,
    // same shape but an extra side-effecting statement inside the method: must not be an exact duplicate
    'src/c.ts': `export class C {\n  other(): number { return 2; }\n${method('calc', "console.log('audit'); ")}}\n`,
  });
  assert.equal(project.complete, true);
  const exact = keys(findings, 'duplicate-body');
  assert.deepEqual(exact, ['src/a.ts:A.calc,src/b.ts:B.calc']);
});

test('class methods: a differently-named method with an identical body is still detected, and trivial one-line methods are not', async () => {
  const { findings } = await run({
    'package.json': '{"name":"cls2"}',
    'src/index.ts': "import { A } from './a'; import { B } from './b';\nconsole.log(new A().calc([1]), new B().total([1]), new A().id(), new B().id());\n",
    'src/a.ts': `export class A {\n  id(): number { return 1; }\n${method('calc')}}\n`,
    'src/b.ts': `export class B {\n  id(): number { return 1; }\n${method('total')}}\n`,
  });
  const exact = keys(findings, 'duplicate-body');
  assert.deepEqual(exact, ['src/a.ts:A.calc,src/b.ts:B.total']);
  assert.ok(!findings.some((f) => f.key.includes('.id')), 'one-statement methods stay below the structural floor');
});

const wrappers: Record<string, string> = {
  'package.json': '{"name":"wrap"}',
  'src/base.ts': "export function base(a: number, b: number): number {\n  return a * b + 1;\n}\nexport async function fetchIt(id: string): Promise<string> { return id + '!'; }\n",
  'src/w.ts': [
    "import { base, fetchIt } from './base';",
    'export function passThrough(a: number, b: number): number { return base(a, b); }',
    'export function swapped(a: number, b: number): number { return base(b, a); }',
    'export function withDefault(a: number): number { return base(a, 2); }',
    "export function withSideEffect(a: number, b: number): number { console.log('x'); return base(a, b); }",
    'export function transformed(a: number, b: number): number { return base(a, b) + 1; }',
    'export const arrowWrap = (a: number, b: number): number => base(a, b);',
    'export async function asyncWrap(id: string): Promise<string> { return await fetchIt(id); }',
    'export function narrowed(a: number, b: number, c: number): number { return base(a, b); }',
    'export function spreadWrap(...args: [number, number]): number { return base(...args); }',
    'export function selfRecursive(a: number): number { return selfRecursive(a); }',
    '',
  ].join('\n'),
  'src/index.ts': "import * as w from './w'; console.log(Object.values(w).length);\n",
};

test('redundant-wrapper edge cases: pure pass-throughs (function, arrow, awaited) are flagged; argument changes, defaults, side effects, transforms, narrowing, spread and self-recursion are not', async () => {
  const { project, findings } = await run(wrappers);
  assert.equal(project.complete, true);
  const flagged = findings.filter((f) => f.rule === 'redundant-wrapper').map((f) => f.key.split('|')[1].split(':')[1]).sort();
  assert.deepEqual(flagged, ['arrowWrap', 'asyncWrap', 'passThrough']);
  for (const f of findings.filter((x) => x.rule === 'redundant-wrapper')) assert.equal(f.confidence, 'low');
});
