import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ESTIMATE_NOTICE, describeAccount } from '../src/core/context/account.js';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { resolvePolicy } from '../src/core/llm/policy.js';
import { buildContext } from '../src/core/prompt/compressor.js';
import { extractCriteria } from '../src/core/prompt/criteria.js';
import { extractOffLimits } from '../src/core/prompt/off-limits.js';
import { refinePrompt } from '../src/core/prompt/refiner.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

const TREE: Record<string, string> = {
  'src/validators/email.ts': '/**\n * Validates an email address.\n * Never log the address: it is personal data.\n */\nexport function validateEmail(input: string): boolean {\n  return /^[^@\\s]+@[^@\\s]+$/.test(input.trim());\n}\n',
  'src/users/signup.ts': "import { validateEmail } from '../validators/email';\nexport function signup(email: string) {\n  if (!validateEmail(email)) throw new Error('bad');\n  return { email };\n}\n",
  'src/users/profile.ts': 'export function profile(id: string) { return { id }; }\n',
  'src/legacy/old.ts': 'export function oldThing() { return 1; }\n',
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export const b = 1;\n',
};

async function refine(request: string, tree: Record<string, string> = TREE) {
  const ctx = context(workspace(tree));
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  return refinePrompt(ctx, project, graph, request, resolvePolicy(ctx.config, { disabled: true }));
}

const REQUEST = [
  'Add email validation to the signup flow. Do not modify src/users/profile.ts.',
  '',
  'Acceptance criteria:',
  '- keep the validateEmail signature unchanged',
  '- do not add new dependencies',
  '- existing tests must still pass',
].join('\n');

test('refinement keeps the original request verbatim and every acceptance criterion word for word', async () => {
  const r = await refine(REQUEST);
  assert.equal(r.mode, 'local');
  assert.ok(r.text.includes(REQUEST), 'the request appears unchanged');
  for (const criterion of extractCriteria(REQUEST)) assert.ok(r.text.includes(criterion), `criterion kept: ${criterion}`);
  assert.equal(r.criteria, extractCriteria(REQUEST).length);
});

test('refinement never contradicts a constraint: a file the request says not to modify is not listed as a file to change', async () => {
  const r = await refine(REQUEST);
  const plan = r.plan;
  assert.ok(plan);
  assert.deepEqual(plan.offLimits.map((o) => o.path), ['src/users/profile.ts']);
  assert.ok(!plan.filesLikelyToChange.some((f) => f.path === 'src/users/profile.ts'), 'not a change target');
  const changes = r.text.slice(r.text.indexOf('## Files likely to need changes'), r.text.indexOf('## Off limits'));
  assert.ok(!changes.includes('src/users/profile.ts'), changes);
  assert.match(r.text, /Off limits \(stated in your request/);
  assert.match(r.text, /Do not change the off-limits files/);
  // And it does not soften the other constraints: the added requirements say reuse, no new dependency, and keep the scope.
  assert.match(r.text, /Add no new dependency unless unavoidable/);
  assert.match(r.text, /do not widen or change its scope/);
  assert.doesNotMatch(r.text, /\b(?:ignore|skip|disable)\b[^.\n]*(?:criteria|tests)/i);
});

test('a request with no prohibition gets no off-limits section, and its files are changeable as before', async () => {
  const r = await refine('Add email validation to the signup flow.\n\nAcceptance criteria:\n- keep the validateEmail signature unchanged');
  assert.deepEqual(r.plan?.offLimits, []);
  assert.doesNotMatch(r.text, /Off limits/);
  assert.ok(r.plan?.filesLikelyToChange.some((f) => f.path === 'src/validators/email.ts'));
});

test('a directory, a bare file name and "unchanged" phrasing are recognised; a path without a prohibition is not', () => {
  const paths = Object.keys(TREE);
  assert.deepEqual(extractOffLimits('Leave src/legacy/ alone.', paths).map((o) => o.path), ['src/legacy/old.ts']);
  assert.deepEqual(extractOffLimits('Please do not touch profile.ts', paths).map((o) => o.path), ['src/users/profile.ts']);
  assert.deepEqual(extractOffLimits('Keep src/a.ts unchanged', paths).map((o) => o.path), ['src/a.ts']);
  assert.deepEqual(extractOffLimits('Keep src/a.ts in sync with src/b.ts', paths), [], '"keep" alone is not a prohibition');
  assert.deepEqual(extractOffLimits('Update src/a.ts to export more', paths), []);
  assert.deepEqual(extractOffLimits('Do not add new dependencies', paths), [], 'no path named');
  assert.deepEqual(extractOffLimits('do not modify nothing/here.ts', paths), [], 'a path that is not indexed is not invented');
});

test('an oversize request is refused, never silently cut', async () => {
  await assert.rejects(() => refine('x'.repeat(9000)), /limit is 8000/);
});

test('a secret in the request is masked in the refined prompt without losing the criteria around it', async () => {
  const r = await refine('Use the key sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD to call the API in signup.\n\nAcceptance criteria:\n- must not log the key');
  assert.doesNotMatch(r.text, /sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD/);
  assert.ok(r.redactions >= 1);
  assert.match(r.text, /must not log the key/);
});

test('token figures in the structured result are labelled estimates', async () => {
  const r = await refine(REQUEST);
  assert.equal(r.tokens.estimate, true);
  assert.match(ESTIMATE_NOTICE, /estimates/i);
  assert.match(ESTIMATE_NOTICE, /not tokenizer counts/i);
  assert.match(describeAccount(r.tokens), /estimated tokens/i);
});

test('a caller that is a later declaration of a repeated name does not hide the first declaration from the map', async () => {
  const ctx = context(
    workspace({
      'src/lib.ts': 'export function target(value: string): string {\n  return value.trim().toLowerCase();\n}\n',
      'src/caller.ts': "import { target } from './lib';\nexport function dup(a: number): number {\n  return a + 1;\n}\nexport function dup(a: string): string {\n  return target(a);\n}\n",
      'src/other.ts': 'export const other = 1;\nexport const more = 2;\n',
    }),
  );
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  const built = buildContext(project, graph, { query: 'target trims and lowercases a string', budgetTokens: 4000 });
  assert.match(built.text, /dup\(a: string\)/, 'the calling declaration is shown as a caller');
  assert.match(built.text, /dup\(a: number\)/, 'the other declaration of the same name is still in the map');
});

test('a tiny workspace still finds its only function from a plain-language request (IDF collapse regression)', async () => {
  const ctx = context(workspace({ 'src/math.ts': 'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n', 'src/main.ts': "import { addNumbers } from './math';\nconsole.log(addNumbers(1, 2));\n" }));
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  const built = buildContext(project, graph, { query: 'add numbers', budgetTokens: 4000 });
  assert.match(built.text, /function addNumbers\(a: number, b: number\): number/);
  assert.doesNotMatch(built.text, /No confident match/);
});
