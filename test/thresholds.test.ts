import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { DEFAULT_NEAR_THRESHOLD } from '../src/core/ast/rules.js';
import { cleanup, context, workspace } from './helpers.js';
import { tierCases } from './fixtures/tiers.js';

after(cleanup);

// Threshold review (docs/ACCURACY.md, "Threshold review"). These tests pin the BEHAVIOUR at each boundary so a change to a threshold is
// a visible, reviewed decision. They do not claim the values are calibrated on a real-world corpus: they are reviewed defaults.
async function rules(files: Record<string, string>, config: Record<string, unknown> = {}): Promise<string[]> {
  const ctx = context(workspace(files), config);
  return analyzeProject(await indexProject(ctx), ctx.config).findings.map((f) => f.rule).filter((r) => ['duplicate-body', 'similar-structure', 'near-duplicate'].includes(r));
}

// `{ return "<pad>" + a; }` normalises to 18 + pad characters. The exact-text tier needs at least 120 (MIN_BODY_CHARS): too few tokens for
// the structural tier, so this isolates the character floor.
const shortFn = (name: string, pad: number): string => `export function ${name}(a: number) { return "${'x'.repeat(pad)}" + a; }\n`;
const pair = (pad: number): Record<string, string> => ({
  'src/a.ts': shortFn('first', pad),
  'src/b.ts': shortFn('second', pad),
  'src/main.ts': "import { first } from './a';\nimport { second } from './b';\nconsole.log(first(1), second(2));\n",
});

test('exact-text floor: a body of 119 normalised characters is not compared, 120 is', async () => {
  assert.deepEqual(await rules(pair(101)), [], '18 + 101 = 119 characters');
  assert.deepEqual(await rules(pair(102)), ['duplicate-body'], '18 + 102 = 120 characters');
});

test('noisy trivial functions: identical getters, accessors and one-liners are never reported by any tier', async () => {
  const files: Record<string, string> = { 'src/main.ts': '' };
  const imports: string[] = [];
  for (let i = 0; i < 8; i++) {
    files[`src/t${i}.ts`] = `export const get${i} = (o: { v: number }) => o.v;\nexport const is${i} = (x: unknown) => typeof x === 'string';\n`;
    imports.push(`import { get${i}, is${i} } from './t${i}';`);
  }
  files['src/main.ts'] = `${imports.join('\n')}\nconsole.log(${Array.from({ length: 8 }, (_, i) => `get${i}({ v: 1 }), is${i}('x')`).join(', ')});\n`;
  assert.deepEqual(await rules(files), []);
});

test('meaningful small functions: a short function with real branching and a call still reaches the structural tier', async () => {
  // Small, but 40+ tokens with control flow and a call: this is the "small function with meaningful logic" the floors must NOT hide.
  const small = (name: string, who: string): string => `export function ${name}(order: { qty: number; price: number }) {\n  if (order.qty <= 0) throw new Error('${who}: empty order');\n  const gross = order.qty * order.price;\n  return gross > 1000 ? Math.round(gross * 0.9) : gross;\n}\n`;
  const found = await rules({ 'src/a.ts': small('priceOrder', 'a'), 'src/b.ts': small('quoteOrder', 'b'), 'src/main.ts': "import { priceOrder } from './a';\nimport { quoteOrder } from './b';\nconsole.log(priceOrder({ qty: 1, price: 1 }), quoteOrder({ qty: 1, price: 2 }));\n" });
  assert.ok(found.length > 0, 'a small function with real logic is not hidden by the floors');
});

test('near-duplicate threshold: the default is the documented value, a stricter setting hides the labelled near pair, a looser one keeps it', async () => {
  assert.equal(DEFAULT_NEAR_THRESHOLD, 0.82);
  const near = tierCases.find((c) => c.name.startsWith('near+'));
  assert.ok(near);
  assert.deepEqual(await rules(near.files), ['near-duplicate']);
  assert.deepEqual(await rules(near.files, { nearDuplicateThreshold: 0.99 }), [], 'a near-identical pair is below 0.99');
  assert.deepEqual(await rules(near.files, { nearDuplicateThreshold: 0.6 }), ['near-duplicate']);
});

test('near-duplicate floor: the semantically different max/sum pair stays below the default threshold', async () => {
  const different = tierCases.find((c) => c.name.startsWith('near-:'));
  assert.ok(different);
  assert.deepEqual(await rules(different.files), []);
});
