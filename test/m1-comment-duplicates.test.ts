import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// Real source, parsed with the Tree-sitter grammars. The pure tests (m1-comment-normalization, m1-import-identity) cover the rules on
// hand-built data; these show that the parser really gives comment nodes only for comments, and that the rules see what the extractors record.

async function run(files: Record<string, string>): Promise<Finding[]> {
  const ctx = context(workspace(files));
  return analyzeProject(await indexProject(ctx), ctx.config).findings;
}
const exact = (f: Finding[]): Finding[] => f.filter((x) => x.rule === 'duplicate-body');
const wrappers = (f: Finding[]): Finding[] => f.filter((x) => x.rule === 'redundant-wrapper');

// At least 120 characters of body, so the body gets an exact-duplicate hash.
const ts = (name: string, lines: string[]): string => `export function ${name}(items: { price: number; quantity: number }[]): number {\n${lines.map((l) => `  ${l}`).join('\n')}\n}\n`;
const CORE = ['const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);', 'const rounded = Math.round(total * 100) / 100;', 'return rounded;'];

// ---------------------------------------------------------------- bodies that differ only in comments

test('TypeScript bodies that differ only in line, block and trailing comments are an exact duplicate with high confidence', async () => {
  const f = await run({
    'src/orders.ts': ts('orderTotal', ['// total of the order', CORE[0], CORE[1], 'return rounded; // done', '/* end */']),
    'src/cart.ts': ts('cartTotal', [CORE[0] + ' // cart sum', '/* round to cents */', CORE[1], CORE[2]]),
  });
  const hits = exact(f);
  assert.equal(hits.length, 1, f.map((x) => `${x.rule} ${x.key}`).join('\n'));
  assert.equal(hits[0].confidence, 'high');
  assert.match(hits[0].message, /whitespace- and comment-normalized/);
});

test('JavaScript and Python bodies that differ only in comments are exact duplicates too', async () => {
  const js = (name: string, note: string): string => `export function ${name}(items) {\n  ${note}\n  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n  const rounded = Math.round(total * 100) / 100;\n  return rounded;\n}\n`;
  const jsHits = exact(await run({ 'src/a.js': js('orderTotal', '// order total'), 'src/b.js': js('cartTotal', '/* cart total */') }));
  assert.equal(jsHits.length, 1);
  const py = (name: string, note: string): string => `def ${name}(items):\n    ${note}\n    total = sum(item.price * item.quantity for item in items)\n    rounded = round(total * 100) / 100\n    taxed = round(rounded * 1.2, 2)\n    return taxed\n`;
  const pyHits = exact(await run({ 'pkg/__init__.py': '', 'pkg/a.py': py('order_total', '# order total'), 'pkg/b.py': py('cart_total', '# cart total, rounded to cents') }));
  assert.equal(pyHits.length, 1);
});

test('a comment is never taken from inside a string, a template literal or a regular expression: copies that differ there are not identical', async () => {
  const variants: [string, string, string][] = [
    ['a string with //', 'const url = "http://example.com/a//b";', 'const url = "http://example.com/a//c";'],
    ['a template with /* */', 'const url = `${base}/* one */`;', 'const url = `${base}/* two */`;'],
    ['a regular expression with //', 'const url = text.replace(/\\/\\/.*$/, "");', 'const url = text.replace(/\\/\\/.*#/, "");'],
  ];
  for (const [what, a, b] of variants) {
    const f = await run({
      'src/a.ts': ts('first', ['const base = "x";', a, ...CORE.slice(0, 2), 'return rounded + url.length;']),
      'src/b.ts': ts('second', ['const base = "x";', b, ...CORE.slice(0, 2), 'return rounded + url.length;']),
    });
    assert.deepEqual(exact(f).map((x) => x.key), [], `${what}: the text differs inside the literal`);
  }
});

test('a directive comment is not commentary: a copy with // @ts-ignore is not an exact duplicate of one without it', async () => {
  const f = await run({
    'src/a.ts': ts('first', ['// @ts-ignore', ...CORE]),
    'src/b.ts': ts('second', [...CORE]),
  });
  assert.deepEqual(exact(f).map((x) => x.key), []);
});

test('a comment that explains is ignored, but different code in the same place is not', async () => {
  const f = await run({
    'src/a.ts': ts('first', ['// sum', CORE[0], CORE[1], CORE[2]]),
    'src/b.ts': ts('second', ['// sum', CORE[0], 'const rounded = Math.floor(total * 100) / 100;', CORE[2]]),
  });
  assert.deepEqual(exact(f).map((x) => x.key), []);
});

// ---------------------------------------------------------------- same-named imports from different modules

const reader = (): string => `import { load } from './load';\nexport function readSource(path: string): string {\n  const text = load(path);\n  const trimmed = text.trim().toLowerCase().replace(/\\s+/g, ' ');\n  return trimmed.length > 0 ? trimmed : 'empty';\n}\n`;

test('identical text calling a same-named import from different modules is reported, but not at high confidence', async () => {
  const f = await run({
    'src/a/load.ts': 'export function load(path: string): string {\n  return path + "-a";\n}\n',
    'src/b/load.ts': 'export function load(path: string): string {\n  return path.toUpperCase() + "-b";\n}\n',
    'src/a/read.ts': reader(),
    'src/b/read.ts': reader().replace('readSource', 'readOther'),
  });
  const hits = exact(f);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].confidence, 'medium');
  assert.ok(hits[0].evidence.some((e) => /imported name 'load'/.test(e) && /src\/a\/load\.ts/.test(e) && /src\/b\/load\.ts/.test(e)), hits[0].evidence.join('\n'));
});

test('identical text calling the same import from the same module stays high confidence', async () => {
  const f = await run({
    'src/load.ts': 'export function load(path: string): string {\n  return path + "-a";\n}\n',
    'src/read.ts': reader(),
    'src/other.ts': reader().replace('readSource', 'readOther'),
  });
  assert.equal(exact(f)[0].confidence, 'high');
});

// ---------------------------------------------------------------- bare and optional calls are not forwarding wrappers

const TARGET_RETURNING = 'export function target(x: string): number {\n  return x.length * 31 + 7;\n}\n';
const TARGET_VOID = 'export function target(x: string): void {\n  console.log(x.trim().toLowerCase());\n}\n';

test('an optional call is a guard, not a forward', async () => {
  const f = await run({ 'src/app.ts': `${TARGET_RETURNING}function caller(x: string): number | undefined {\n  return target?.(x);\n}\nexport const run = (s: string) => caller(s.trim());\n` });
  assert.deepEqual(wrappers(f).map((x) => x.key), []);
  const g = await run({ 'src/app.ts': `import { load } from 'some-package';\nfunction read(p: string) {\n  return load?.(p);\n}\nexport const run = (s: string) => read(s.trim());\n` });
  assert.deepEqual(wrappers(g).map((x) => x.key), []);
});

test('the plain return form is still a wrapper (control for the two tests around it)', async () => {
  const f = await run({ 'src/app.ts': `${TARGET_RETURNING}function caller(x: string): number {\n  return target(x);\n}\nexport const run = (s: string) => caller(s.trim());\n` });
  assert.equal(wrappers(f).length, 1);
});

test('a bare statement call that throws away a returned value is not a wrapper', async () => {
  const f = await run({ 'src/app.ts': `${TARGET_RETURNING}function caller(x: string): void {\n  target(x);\n}\nexport const run = (s: string) => caller(s.trim());\n` });
  assert.deepEqual(wrappers(f).map((x) => x.key), []);
});

test('a bare statement call to a callee that cannot be resolved is not a wrapper', async () => {
  const f = await run({ 'src/app.ts': `import { load } from 'some-package';\nfunction read(p: string): void {\n  load(p);\n}\nexport const run = (s: string) => read(s.trim());\n` });
  assert.deepEqual(wrappers(f).map((x) => x.key), []);
});

test('a bare statement call to a function that visibly returns nothing is a wrapper', async () => {
  const f = await run({ 'src/app.ts': `${TARGET_VOID}function caller(x: string): void {\n  target(x);\n}\nexport const run = (s: string) => caller(s.trim());\n` });
  assert.equal(wrappers(f).length, 1);
});
