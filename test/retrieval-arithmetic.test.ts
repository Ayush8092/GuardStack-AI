import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { retrieve, understandQuery } from '../src/core/prompt/relevance.js';
import { fixtures } from './fixtures/projects.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// Regression for the benchmark miss "add two numbers" -> sum (bench/run.ts labelled query), plus negatives so the fix cannot become
// "everything named like an operation matches everything".
const monorepo = fixtures.find((f) => f.name === 'monorepo with workspace packages');
assert.ok(monorepo);

const noisyFiles: Record<string, string> = {
  'src/math.ts': 'export const sum = (a: number, b: number) => a + b;\nexport const average = (values: number[]) => values.reduce((x, y) => x + y, 0) / values.length;\n',
  'src/summary.ts': 'export function summarize(text: string) { return text.slice(0, 20); }\n',
  'src/cart.ts': 'export function addToCart(item: string) { return [item]; }\nexport function totalPrice(prices: number[]) { return prices.length; }\n',
  'src/user.ts': 'export function createUser(name: string) { return { name }; }\nexport function addUser(name: string) { return { name }; }\n',
  'src/format.ts': 'export function formatDate(d: Date) { return d.toISOString(); }\n',
  'src/button.ts': 'export const Button = () => 1;\n',
};

async function load(files: Record<string, string>) {
  const ctx = context(workspace(files));
  const project = await indexProject(ctx);
  return { project, graph: analyzeProject(project, ctx.config).graph };
}

test('"add two numbers" finds sum in the labelled monorepo fixture (benchmark regression)', async () => {
  const { project, graph } = await load(monorepo.files);
  const result = retrieve(project.files, graph, 'add two numbers');
  assert.ok(result.symbols.some((s) => s.sym.name === 'sum'), JSON.stringify(result.symbols.map((s) => s.sym.name)));
  const names = result.symbols.map((s) => s.sym.name);
  for (const unrelated of ['Button', 'Form', 'hidden', 'unusedAnywhere']) assert.ok(!names.includes(unrelated), `${unrelated} is not an answer to "add two numbers": ${names}`);
});

test('the operation concept needs an operand word: "add a user" and "add a button" do not return sum', async () => {
  const { project, graph } = await load(noisyFiles);
  for (const q of ['add a user', 'add a button', 'add a feature flag']) {
    const names = retrieve(project.files, graph, q).symbols.map((s) => s.sym.name);
    assert.ok(!names.includes('sum'), `${q} -> ${names}`);
    assert.ok(!names.includes('average'), `${q} -> ${names}`);
  }
  assert.deepEqual(understandQuery('add a button').terms.map((t) => t.text), ['button']);
});

test('the sum of numbers finds sum, not summarize, and unrelated formatting helpers stay out', async () => {
  const { project, graph } = await load(noisyFiles);
  for (const q of ['add two numbers', 'sum of two values', 'total of some integers']) {
    const names = retrieve(project.files, graph, q).symbols.map((s) => s.sym.name);
    assert.ok(names.includes('sum'), `${q} -> ${names}`);
    assert.ok(!names.includes('summarize'), `${q} -> ${names}`);
    assert.ok(!names.includes('formatDate') && !names.includes('Button') && !names.includes('createUser'), `${q} -> ${names}`);
  }
});

test('other arithmetic concepts: the average of numbers finds average, not sum', async () => {
  const { project, graph } = await load(noisyFiles);
  const names = retrieve(project.files, graph, 'average of some numbers').symbols.map((s) => s.sym.name);
  assert.ok(names.includes('average'), String(names));
  assert.ok(!names.includes('summarize') && !names.includes('formatDate'), String(names));
});

test('an exact identifier in the request still wins over the concept expansion', async () => {
  const { project, graph } = await load(noisyFiles);
  const result = retrieve(project.files, graph, 'add two numbers with `totalPrice`');
  assert.equal(result.symbols[0]?.sym.name, 'totalPrice');
  assert.equal(result.confident, true);
});
