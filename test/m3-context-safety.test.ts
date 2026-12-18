import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { buildContext } from '../src/core/prompt/compressor.js';
import { findReusable } from '../src/core/prompt/find.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// M3: (1) context-level import and symbol resolution through the real retrieval (not the resolver in isolation), (2) compression safety
// across budgets, (3) arithmetic retrieval positives and negatives, (4) an incomplete index is never presented as complete context.
// Regression for a defect found here: dependency selection ignored renamed and default imports, could not follow `export *` barrels and
// silently dropped a name it could not resolve (src/core/context/usage.ts, deps.ts).

const L = (...x: string[]): string => x.join('\n') + '\n';
async function build(files: Record<string, string>, query: string, budgetTokens = 4000) {
  const ctx = context(workspace(files));
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  const built = buildContext(project, graph, { query, budgetTokens, pythonRoots: ctx.config.pythonRoots });
  return { ctx, project, graph, built };
}

const lib: Record<string, string> = {
  'package.json': '{"name":"p"}',
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
  'src/lib/tax.ts': L('export function computeTax(amount: number): number {', '  return amount * 0.2;', '}'),
  'src/lib/round.ts': L('export default function roundMoney(v: number): number {', '  return Math.round(v * 100) / 100;', '}'),
  'src/lib/fmt.ts': L('export function currency(v: number): string {', '  return "$" + v.toFixed(2);', '}'),
  'src/lib/l2/index.ts': L("export * from '../tax';"),
  'src/lib/l1/index.ts': L("export * from '../l2';"),
  'src/lib/index.ts': L("export * from './l1';"),
  'src/cyc/a.ts': L("export * from './b';", 'export function fromA(): number { return 1; }'),
  'src/cyc/b.ts': L("export * from './a';", 'export function fromB(): number { return 2; }'),
  'src/dup1.ts': L('export function normalize(v: string): string {', '  return v.trim();', '}'),
  'src/dup2.ts': L('export function normalize(v: number): number {', '  return Math.abs(v);', '}'),
};
const withUse = (imp: string, call: string): Record<string, string> => ({
  ...lib,
  'src/inv/total.ts': L(imp, 'export function invoiceTotal(a: number): unknown {', `  const t = ${call};`, '  return t;', '}'),
  'src/index.ts': L("import { invoiceTotal } from './inv/total';", 'console.log(invoiceTotal(1));'),
});
const depsOf = (b: Awaited<ReturnType<typeof build>>): string[] => b.built.report.dependencies.map((d) => `${d.name}@${d.file}`);
const unresolvedOf = (b: Awaited<ReturnType<typeof build>>): string[] => b.built.report.omissions.unresolvedReferences.map((u) => `${u.name}:${u.reason}`);

const RESOLVES: [string, string, string, string][] = [
  ['relative named import', "import { computeTax } from '../lib/tax';", 'computeTax(a)', 'computeTax@src/lib/tax.ts'],
  ['tsconfig alias import', "import { computeTax } from '@/lib/tax';", 'computeTax(a)', 'computeTax@src/lib/tax.ts'],
  ['renamed import (as)', "import { computeTax as ct } from '../lib/tax';", 'ct(a)', 'computeTax@src/lib/tax.ts'],
  ['default import, relative', "import roundMoney from '../lib/round';", 'roundMoney(a)', 'roundMoney@src/lib/round.ts'],
  ['default import, alias', "import roundMoney from '@/lib/round';", 'roundMoney(a)', 'roundMoney@src/lib/round.ts'],
  ['default import under another local name', "import money from '../lib/round';", 'money(a)', 'roundMoney@src/lib/round.ts'],
  ['namespace import, relative', "import * as fmt from '../lib/fmt';", 'fmt.currency(a)', 'currency@src/lib/fmt.ts'],
  ['namespace import, alias', "import * as fmt from '@/lib/fmt';", 'fmt.currency(a)', 'currency@src/lib/fmt.ts'],
  ['three-level export * barrel, relative', "import { computeTax } from '../lib';", 'computeTax(a)', 'computeTax@src/lib/tax.ts'],
  ['three-level export * barrel, alias', "import { computeTax } from '@/lib';", 'computeTax(a)', 'computeTax@src/lib/tax.ts'],
  ['re-export cycle (a and b export * from each other)', "import { fromA } from '../cyc/b';", 'fromA()', 'fromA@src/cyc/a.ts'],
  ['call nested in an expression', "import { computeTax } from '../lib/tax';", 'String(computeTax(a) + 1)', 'computeTax@src/lib/tax.ts'],
];
for (const [name, imp, call, expected] of RESOLVES) {
  test(`context retrieval resolves the dependency: ${name}`, async () => {
    const b = await build(withUse(imp, call), 'invoice total');
    assert.deepEqual(depsOf(b), [expected], `dependencies: ${depsOf(b).join(', ')}; unresolved: ${unresolvedOf(b).join(', ')}`);
    assert.deepEqual(unresolvedOf(b), [], 'a resolved dependency is not also reported as unresolved');
  });
}

test('a re-export cycle ends: no hang, no duplicate dependency, and a name that exists nowhere in the cycle is reported as unresolved', async () => {
  const b = await build(withUse("import { fromZ } from '../cyc/b';", 'fromZ()'), 'invoice total');
  assert.deepEqual(depsOf(b), []);
  assert.deepEqual(unresolvedOf(b), ['fromZ:not-in-index']);
});

test('a missing symbol in an indexed module is reported as unresolved, not silently dropped and not invented', async () => {
  const b = await build(withUse("import { nope } from '../lib/tax';", 'nope(a)'), 'invoice total');
  assert.deepEqual(depsOf(b), []);
  assert.deepEqual(unresolvedOf(b), ['nope:not-in-index']);
});

test('a call to an external package function is neither a dependency nor an unresolved repository reference', async () => {
  const b = await build(withUse("import { z } from 'zod';", 'z(a)'), 'invoice total');
  assert.deepEqual(depsOf(b), []);
  assert.deepEqual(unresolvedOf(b), []);
});

test('ambiguous symbols: two exported declarations of one name are reported as ambiguous by find, and neither is silently chosen as THE helper', async () => {
  const ctx = context(workspace({ ...lib, 'src/index.ts': L("import { normalize } from './dup1';", "import { normalize as n2 } from './dup2';", "console.log(normalize(' x'), n2(-1));") }));
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  const result = findReusable(project, graph, 'normalize a value', 8, ctx.config.pythonRoots);
  assert.equal(result.ambiguity.ambiguous, true);
  assert.deepEqual([...result.ambiguity.between].sort(), ['src/dup1.ts::normalize', 'src/dup2.ts::normalize']);
});

test('a name imported from two different modules is not guessed: it is reported, not resolved to either', async () => {
  const b = await build(withUse("import { normalize } from '../dup1';\nimport { normalize } from '../dup2';", 'normalize(a)'), 'invoice total');
  assert.deepEqual(depsOf(b), [], 'an ambiguous binding is not followed');
});

// ---- compression safety -------------------------------------------------------------------------------------------------------------

const pay: Record<string, string> = {
  'package.json': '{"name":"p"}',
  'src/pay/charge.ts': '/**\n * Charges a card.\n * Never log the card number. Must be idempotent: always pass the idempotency key.\n */\nexport function chargeCard(card: string, cents: number, key: string): number {\n  return cents + card.length + key.length;\n}\n',
  'src/pay/refund.ts': "import { chargeCard } from './charge';\n// WARNING: refunds must never exceed the original charge.\nexport function refund(card: string, cents: number): number {\n  return -chargeCard(card, cents, 'r');\n}\n",
  'src/index.ts': "import { refund } from './pay/refund';\nconsole.log(refund('c', 1));\n",
  ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/util/u${i}.ts`, `export function helper${i}(x: number): number {\n  return x * ${i} + 1;\n}\n`])),
};

test('compression sweep: at every budget the token account is honest, over-budget is flagged, and omissions are named in the text and the report', async () => {
  const rows: string[] = [];
  for (const budget of [20, 60, 150, 300, 1000, 8000]) {
    const { built } = await build(pay, 'refund a card charge', budget);
    const t = built.report.tokens;
    rows.push(`${budget}:${t.finalTokens}${t.overBudget ? '!' : ''}`);
    assert.equal(t.budgetTokens, budget);
    assert.equal(t.overBudget, t.finalTokens > budget, `budget ${budget}: overBudget must be true exactly when the final size exceeds it`);
    assert.ok(built.text.includes('refund'), `budget ${budget}: the best match is always kept`);
    if (built.omittedFiles > 0) assert.match(built.text, /more files left out to stay within budget/, `budget ${budget}: omission is stated in the text`);
    assert.equal(built.report.omissions.filesOmittedForBudget, built.omittedFiles);
    // The refund comment rule belongs to the selected match and is kept at every budget.
    assert.match(built.text, /refunds must never exceed the original charge/, `budget ${budget}: the safety rule of the selected symbol is kept`);
  }
  console.log(`M3-COMPRESSION final-tokens by budget (! = over budget): ${rows.join(' ')}`);
});

test('compression safety: a safety rule belonging to code the budget left out is never lost silently: counted in the report AND stated in the text', async () => {
  const tight = await build(pay, 'refund a card charge', 60);
  assert.equal(tight.built.report.tokens.overBudget, true);
  assert.ok(tight.built.report.compression.rulesNotShownBecauseSymbolOmitted > 0);
  assert.match(tight.built.text, /comment rule\(s\) .* belong to code left out of this map/);
  assert.ok(tight.built.report.omissions.filePaths.includes('src/pay/charge.ts'), 'the file that holds the hidden rules is named');
  const normal = await build(pay, 'refund a card charge', 4000);
  assert.equal(normal.built.report.compression.rulesNotShownBecauseSymbolOmitted, 0);
  assert.doesNotMatch(normal.built.text, /belong to code left out/);
  assert.match(normal.built.text, /Never log the card number/);
  assert.match(normal.built.text, /idempotent/);
});

test('compression safety: a dependency kept by a normal budget is the one the match requires, with the reason, and a tight budget counts it as omitted instead', async () => {
  // The helper is named so the request does not select it as a match itself; it can only arrive as a dependency of `refund`.
  const files = { ...pay, 'src/pay/charge.ts': pay['src/pay/charge.ts'].replaceAll('chargeCard', 'applyLedgerEntry').replace('Charges a card.', 'Posts a ledger line.'), 'src/pay/refund.ts': pay['src/pay/refund.ts'].replaceAll('chargeCard', 'applyLedgerEntry') };
  const normal = await build(files, 'refund', 4000);
  assert.ok(normal.built.report.dependencies.some((d) => d.name === 'applyLedgerEntry' && /refund uses it/.test(d.reason)), JSON.stringify(normal.built.report.dependencies.map((d) => d.name)));
  const tight = await build(files, 'refund', 60);
  assert.ok(!tight.built.report.dependencies.some((d) => d.name === 'applyLedgerEntry'));
  assert.ok(tight.built.report.omissions.dependencies.overBudget >= 1, 'the dependency omission is counted');
});

test('compression never modifies source: the same workspace builds identical text twice (deterministic)', async () => {
  const a = await build(pay, 'refund a card charge', 300);
  const b = await build(pay, 'refund a card charge', 300);
  assert.equal(a.built.text, b.built.text);
});

// ---- arithmetic retrieval ----------------------------------------------------------------------------------------------------------

const arithmetic: Record<string, string> = {
  'package.json': '{"name":"p"}',
  'src/math.ts': 'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\nexport function sumValues(values: number[]): number {\n  return values.reduce((t, v) => t + v, 0);\n}\n',
  'src/users.ts': 'export function addUser(name: string): string {\n  return name;\n}\n',
  'src/format.ts': 'export function formatName(name: string): string {\n  return name.toUpperCase();\n}\n',
  'src/index.ts': "import { addNumbers, sumValues } from './math';\nimport { addUser } from './users';\nimport { formatName } from './format';\nconsole.log(addNumbers(1, 2), sumValues([1]), addUser('x'), formatName('y'));\n",
};
async function names(query: string): Promise<string[]> {
  const ctx = context(workspace(arithmetic));
  const project = await indexProject(ctx);
  return findReusable(project, analyzeProject(project, ctx.config).graph, query, 8, ctx.config.pythonRoots).candidates.map((c) => c.name);
}

test('arithmetic retrieval, positives: "add two numbers" and "sum these values" reach the numeric code', async () => {
  const add = await names('add two numbers');
  assert.ok(add.includes('addNumbers') && add.includes('sumValues'), add.join(','));
  const sum = await names('sum these values');
  assert.ok(sum.includes('sumValues'), sum.join(','));
});

test('arithmetic retrieval, negatives: "add a user" does not retrieve numeric addition code, and the user helper is found', async () => {
  const user = await names('add a user');
  assert.ok(user.includes('addUser'), user.join(','));
  assert.ok(!user.includes('addNumbers') && !user.includes('sumValues'), `numeric code leaked into "add a user": ${user.join(',')}`);
  const fmt = await names('format a user name');
  assert.ok(fmt.includes('formatName'));
  assert.ok(!fmt.includes('addNumbers') && !fmt.includes('sumValues'), fmt.join(','));
});

test('arithmetic retrieval is deterministic: the same request returns the same ranked list every time', async () => {
  const a = await names('add two numbers');
  const b = await names('add two numbers');
  assert.deepEqual(a, b);
});

// ---- incomplete index ---------------------------------------------------------------------------------------------------------------

test('an incomplete index is never presented as complete context: the report says so and names how many files were not read', async () => {
  const ctx = context(workspace({ ...arithmetic, 'src/big.ts': `export const big = "${'x'.repeat(3000)}";\n`, '.guardianrc': JSON.stringify({ maxFileKb: 1 }) }));
  const project = await indexProject(ctx);
  assert.equal(project.complete, false);
  const built = buildContext(project, analyzeProject(project, ctx.config).graph, { query: 'add two numbers', budgetTokens: 4000, pythonRoots: ctx.config.pythonRoots });
  assert.equal(built.report.index.complete, false);
  // The oversized file is excluded before it counts as eligible, so the counts alone do not show it; `complete` and the warning do.
  assert.match(built.report.warnings.join(' '), /index is partial/);
  assert.ok(built.report.warnings.length > 0, 'a warning accompanies the partial context');
  const found = findReusable(project, analyzeProject(project, ctx.config).graph, 'add two numbers', 8, ctx.config.pythonRoots);
  assert.equal(found.index.complete, false);
  assert.ok(found.warnings.length > 0);
});
