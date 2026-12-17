import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// M1 realistic detection fixtures: what SHOULD and SHOULD NOT be detected. Each test states the reviewer's expectation first.
async function find(files: Record<string, string>, config: Record<string, unknown> = {}): Promise<Finding[]> {
  const ctx = context(workspace(files), config);
  return analyzeProject(await indexProject(ctx), ctx.config).findings;
}
const keys = (f: Finding[], rule: string): string[] => f.filter((x) => x.rule === rule).map((x) => x.key).sort();
const has = (f: Finding[], rule: string, needle: string): boolean => f.some((x) => x.rule === rule && x.key.includes(needle));

const PKG = { 'package.json': '{"name":"fx"}\n' };

test('dead exports: an exported symbol nobody imports is found; one that is imported, re-exported to a consumer, or a public entry is not', async () => {
  const f = await find({
    ...PKG,
    'src/lib.ts': 'export const used = 1;\nexport const unusedHelper = 2;\nexport function alsoUnused() { return 3; }\n',
    'src/main.ts': "import { used } from './lib';\nconsole.log(used);\n",
  });
  assert.ok(has(f, 'dead-export', 'unusedHelper'));
  assert.ok(has(f, 'dead-export', 'alsoUnused'));
  assert.ok(!has(f, 'dead-export', '|used'), 'an imported export is not dead');
});

test('dead exports: type-only imports, namespace imports and default imports count as uses', async () => {
  const f = await find({
    ...PKG,
    'src/types.ts': 'export interface Shape { w: number }\nexport type Id = string;\n',
    'src/ns.ts': 'export const one = 1;\nexport const two = 2;\n',
    'src/def.ts': 'export default function main() { return 1; }\n',
    'src/main.ts': "import type { Shape, Id } from './types';\nimport * as ns from './ns';\nimport main from './def';\nconst s: Shape = { w: 1 };\nconst i: Id = 'x';\nconsole.log(s, i, ns.one, ns.two, main());\n",
  });
  assert.deepEqual(keys(f, 'dead-export'), [], JSON.stringify(keys(f, 'dead-export')));
});

test('dead exports: a namespace import only uses the members it actually reads', async () => {
  const f = await find({
    ...PKG,
    'src/ns.ts': 'export const one = 1;\nexport const two = 2;\n',
    'src/main.ts': "import * as ns from './ns';\nconsole.log(ns.one);\n",
  });
  assert.deepEqual(keys(f, 'dead-export'), ['dead-export|src/ns.ts|two']);
});

test('orphan files and unreachable modules: an unimported file is an orphan; files reached only through an orphan are not reported as entry-reachable', async () => {
  const f = await find({
    ...PKG,
    'src/main.ts': "import { a } from './a';\nconsole.log(a);\n",
    'src/a.ts': 'export const a = 1;\n',
    'src/orphan.ts': "import { helper } from './helper';\nexport const o = helper();\n",
    'src/helper.ts': 'export const helper = () => 1;\n',
  });
  assert.ok(has(f, 'orphan-file', 'src/orphan.ts'));
  assert.ok(!has(f, 'orphan-file', 'src/a.ts'));
});

test('orphan files: framework convention, entry points configured in .guardianrc and test files are not orphans', async () => {
  const f = await find(
    { ...PKG, 'src/main.ts': 'console.log(1);\n', 'src/plugin.ts': 'export const p = 1;\n', 'src/thing.test.ts': "import { x } from './x';\nconsole.log(x);\n", 'src/x.ts': 'export const x = 1;\n' },
    { entryPoints: ['src/plugin.ts'] },
  );
  assert.ok(!has(f, 'orphan-file', 'src/plugin.ts'), 'configured entry point');
  assert.ok(!has(f, 'orphan-file', 'src/thing.test.ts'), 'test file');
  assert.ok(!has(f, 'orphan-file', 'src/x.ts'), 'imported by a test');
});

test('import resolution and re-export chains: a name used through two barrels is a use of the original export; the unused sibling is still dead', async () => {
  const f = await find({
    ...PKG,
    'src/core/impl.ts': 'export const wanted = 1;\nexport const nobody = 2;\n',
    'src/core/index.ts': "export * from './impl';\n",
    'src/index.ts': "export { wanted, nobody } from './core';\n",
    'src/app.ts': "import { wanted } from './index';\nconsole.log(wanted);\n",
  });
  assert.ok(!has(f, 'dead-export', 'src/core/impl.ts|wanted'), JSON.stringify(keys(f, 'dead-export')));
  assert.ok(has(f, 'dead-export', 'src/core/impl.ts|nobody'), JSON.stringify(keys(f, 'dead-export')));
});

test('TypeScript overloads: declaration signatures and the implementation are one function, not duplicates or wrappers', async () => {
  const f = await find({
    ...PKG,
    'src/parse.ts': 'export function parse(v: string): number;\nexport function parse(v: number): string;\nexport function parse(v: string | number): number | string {\n  if (typeof v === "string") { const n = Number(v); if (Number.isNaN(n)) throw new Error("bad"); return n; }\n  return String(v);\n}\n',
    'src/main.ts': "import { parse } from './parse';\nconsole.log(parse('1'), parse(1));\n",
  });
  for (const rule of ['duplicate-body', 'similar-structure', 'near-duplicate', 'redundant-wrapper', 'duplicate-symbol']) assert.deepEqual(keys(f, rule), [], `${rule}: ${JSON.stringify(keys(f, rule))}`);
});

test('adapters, wrappers and forwarding: a pass-through is a redundant wrapper; adapters, defaults and event handlers are not', async () => {
  const f = await find({
    ...PKG,
    'src/core.ts': 'export function compute(a: number, b: number): number {\n  const r = a * b;\n  if (r > 1000) throw new Error("too big");\n  return r;\n}\nexport function save(key: string, value: string): void {\n  console.log(key, value);\n}\n',
    'src/pass.ts': "import { compute } from './core';\nexport function calc(a: number, b: number): number {\n  return compute(a, b);\n}\n",
    'src/adapter.ts': "import { save } from './core';\nexport function persist(rec: { id: number; v: string }): void {\n  save(String(rec.id), rec.v);\n}\n",
    'src/default.ts': "import { compute } from './core';\nexport function calcTwice(a: number, b = 2): number {\n  return compute(a, b);\n}\n",
    'src/handler.ts': "import { save } from './core';\nexport const handlers = { onSave: (k: string, v: string) => save(k, v) };\n",
    'src/main.ts': "import { calc } from './pass';\nimport { persist } from './adapter';\nimport { calcTwice } from './default';\nimport { handlers } from './handler';\nconsole.log(calc(1, 2), calcTwice(1));\npersist({ id: 1, v: 'x' });\nhandlers.onSave('k', 'v');\n",
  });
  const wrappers = keys(f, 'redundant-wrapper');
  assert.ok(wrappers.some((k) => k.includes('src/pass.ts:calc')), JSON.stringify(wrappers));
  for (const never of ['persist', 'calcTwice', 'onSave']) assert.ok(!wrappers.some((k) => k.includes(never)), `${never} must not be a wrapper: ${JSON.stringify(wrappers)}`);
});

test('event handlers, callbacks and framework-specific functions are not dead or orphaned just because nothing imports them by name', async () => {
  const f = await find({
    'package.json': '{"name":"web","dependencies":{"next":"15","react":"19"}}\n',
    'app/page.tsx': 'export default function Page() { return <p>hi</p>; }\n',
    'app/api/health/route.ts': 'export function GET() { return Response.json({ ok: true }); }\n',
    'middleware.ts': 'export function middleware() { return undefined; }\n',
  });
  assert.deepEqual(keys(f, 'orphan-file'), [], JSON.stringify(keys(f, 'orphan-file')));
  assert.deepEqual(keys(f, 'dead-export'), [], JSON.stringify(keys(f, 'dead-export')));
});

test('intentionally similar but semantically different implementations are not reported as duplicates', async () => {
  const f = await find({
    ...PKG,
    'src/a.ts': 'export function maxPositive(items: number[]): number {\n  let best = 0;\n  for (const item of items) {\n    if (item > best) {\n      best = item;\n    }\n  }\n  return best;\n}\n',
    'src/b.ts': 'export function sumPositive(items: number[]): number {\n  let total = 0;\n  for (const item of items) {\n    if (item > 0) {\n      total += item;\n    }\n  }\n  return total;\n}\n',
    'src/main.ts': "import { maxPositive } from './a';\nimport { sumPositive } from './b';\nconsole.log(maxPositive([1]), sumPositive([1]));\n",
  });
  for (const rule of ['duplicate-body', 'similar-structure', 'near-duplicate']) assert.deepEqual(keys(f, rule), [], rule);
});

test('small functions: a meaningful repeated rule inside two small functions is found as repeated logic; trivial one-liners are never reported', async () => {
  const f = await find({
    ...PKG,
    'src/rules.ts': "import { audit } from './audit';\nexport function chargeFee(amount: number, id: string) {\n  if (amount <= 0 || Number.isNaN(amount)) {\n    audit('invalid-amount', id);\n    throw new Error('invalid amount for ' + id);\n  }\n  return amount * 1.02;\n}\nexport function refundFee(amount: number, id: string) {\n  if (amount <= 0 || Number.isNaN(amount)) {\n    audit('invalid-amount', id);\n    throw new Error('invalid amount for ' + id);\n  }\n  return amount * 0.98;\n}\n",
    'src/audit.ts': 'export const audit = (a: string, b: string) => a + b;\n',
    'src/tiny.ts': 'export const one = (x: number) => x + 1;\nexport const two = (x: number) => x + 1;\n',
    'src/main.ts': "import { chargeFee, refundFee } from './rules';\nimport { one, two } from './tiny';\nconsole.log(chargeFee(1, 'a'), refundFee(1, 'a'), one(1), two(1));\n",
  });
  const dupFiles = f.filter((x) => ['duplicate-body', 'similar-structure', 'near-duplicate', 'repeated-logic'].includes(x.rule)).map((x) => x.key);
  assert.ok(dupFiles.some((k) => k.includes('src/rules.ts:chargeFee') && k.includes('src/rules.ts:refundFee')), JSON.stringify(dupFiles));
  assert.ok(!dupFiles.some((k) => k.includes('src/tiny.ts')), `trivial one-liners must not be reported: ${JSON.stringify(dupFiles)}`);
});

test('legitimate abstractions: a shared interface with two implementations and a thin typed facade over a configured client are not flagged', async () => {
  const f = await find({
    ...PKG,
    'src/store.ts': 'export interface Store { get(k: string): string | undefined; set(k: string, v: string): void }\n',
    'src/memory.ts': "import type { Store } from './store';\nexport class MemoryStore implements Store {\n  private m = new Map<string, string>();\n  get(k: string) { return this.m.get(k); }\n  set(k: string, v: string) { this.m.set(k, v); }\n}\n",
    'src/disk.ts': "import type { Store } from './store';\nexport class DiskStore implements Store {\n  private m: Record<string, string> = {};\n  get(k: string) { return this.m[k]; }\n  set(k: string, v: string) { this.m[k] = v; }\n}\n",
    'src/main.ts': "import { MemoryStore } from './memory';\nimport { DiskStore } from './disk';\nconst s = new MemoryStore();\ns.set('a', 'b');\nconsole.log(s.get('a'), new DiskStore().get('x'));\n",
  });
  for (const rule of ['duplicate-body', 'similar-structure', 'near-duplicate', 'redundant-wrapper', 'orphan-file', 'dead-export']) assert.deepEqual(keys(f, rule), [], `${rule}: ${JSON.stringify(keys(f, rule))}`);
});

// ---- unnecessary compatibility layers (compat-shim) ----
const IMPL = { 'src/api/client.ts': 'export function fetchUser(id: string) { return { id }; }\nexport function fetchOrder(id: string) { return { id }; }\n' };

test('compat-shim: a legacy-named file that only re-exports a project module, still imported, is reported with its evidence', async () => {
  const f = await find({
    ...PKG,
    ...IMPL,
    'src/legacy/api.ts': "export { fetchUser, fetchOrder } from '../api/client';\n",
    'src/main.ts': "import { fetchUser } from './legacy/api';\nconsole.log(fetchUser('1'));\n",
    'src/other.ts': "import { fetchOrder } from './legacy/api';\nconsole.log(fetchOrder('1'));\n",
  });
  const hit = f.find((x) => x.rule === 'compat-shim');
  assert.ok(hit, JSON.stringify(f.map((x) => x.key)));
  assert.equal(hit.file, 'src/legacy/api.ts');
  assert.equal(hit.severity, 'low');
  assert.equal(hit.confidence, 'medium');
  assert.match(hit.message, /2 file\(s\) still import through it/);
  const evidence = hit.evidence.join('\n');
  assert.match(evidence, /names it a compatibility layer/);
  assert.match(evidence, /src\/api\/client\.ts/);
  assert.match(evidence, /consumers outside this workspace/);
});

test('compat-shim negatives: a plain barrel, a shim with its own logic, an unimported shim and a public entry are not reported', async () => {
  const barrel = await find({ ...PKG, ...IMPL, 'src/api/index.ts': "export { fetchUser, fetchOrder } from './client';\n", 'src/main.ts': "import { fetchUser } from './api';\nconsole.log(fetchUser('1'), 1);\n" });
  assert.deepEqual(keys(barrel, 'compat-shim'), [], 'a re-export-only barrel without a compat name is legitimate');

  const logic = await find({ ...PKG, ...IMPL, 'src/legacy/api.ts': "import { fetchUser as fu } from '../api/client';\nexport { fetchOrder } from '../api/client';\nexport function fetchUser(id: number) { return fu(String(id)); }\n", 'src/main.ts': "import { fetchUser } from './legacy/api';\nconsole.log(fetchUser(1));\n" });
  assert.deepEqual(keys(logic, 'compat-shim'), [], 'a shim that adapts (declares its own function) is real compatibility work');

  const unused = await find({ ...PKG, ...IMPL, 'src/legacy/api.ts': "export { fetchUser } from '../api/client';\n", 'src/main.ts': "import { fetchOrder } from './api/client';\nconsole.log(fetchOrder('1'));\n" });
  assert.deepEqual(keys(unused, 'compat-shim'), [], 'nobody uses it: that is an orphan, reported by the orphan rule instead');

  const entry = await find({ 'package.json': '{"name":"lib","main":"./src/legacy/api.ts"}\n', ...IMPL, 'src/legacy/api.ts': "export { fetchUser } from '../api/client';\n", 'src/main.ts': "import { fetchUser } from './legacy/api';\nconsole.log(fetchUser('1'));\n" });
  assert.deepEqual(keys(entry, 'compat-shim'), [], 'a package public entry exists for outside consumers');
});

test('compat-shim: turning the rule off in .guardianrc silences it', async () => {
  const files = { ...PKG, ...IMPL, 'src/compat/api.ts': "export { fetchUser } from '../api/client';\n", 'src/main.ts': "import { fetchUser } from './compat/api';\nconsole.log(fetchUser('1'));\n" };
  assert.equal(keys(await find(files), 'compat-shim').length, 1);
  assert.equal(keys(await find(files, { rules: { 'compat-shim': 'off' } }), 'compat-shim').length, 0);
});
