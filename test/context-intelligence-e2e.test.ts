import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { resolvePolicy } from '../src/core/llm/policy.js';
import { buildContext } from '../src/core/prompt/compressor.js';
import { findReusable, renderFind } from '../src/core/prompt/find.js';
import { refinePrompt } from '../src/core/prompt/refiner.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// End to end on a real workspace: the parser, the cache and the tools together. No model, no API key, no network.

const files: Record<string, string> = {
  'src/db/types.ts': 'export interface Filter { column: string; value: string }\n',
  'src/db/query.ts': [
    "import type { Filter } from './types';",
    '/**',
    ' * Builds a SELECT statement for a table.',
    ' * Must never be called with unsanitized input.',
    ' * Pretty printing is optional.',
    ' */',
    'export function buildQuery(table: string, filter: Filter): string {',
    "  return 'SELECT * FROM ' + table + ' WHERE ' + filter.column + ' = ?';",
    '}',
    '',
  ].join('\n'),
  'src/services/report.ts': "import { buildQuery } from '../db/query';\nexport function reportQuery(t: string) { return buildQuery(t, { column: 'id', value: '1' }); }\n",
  'src/utils/strings.ts': 'export function slugify(s: string) { return s.toLowerCase().replace(/\\s+/g, \'-\'); }\n',
  'src/utils/numbers.ts': 'export function clamp(n: number, lo: number, hi: number) { return Math.min(hi, Math.max(lo, n)); }\n',
  'test/query.test.ts': "import { buildQuery } from '../src/db/query';\nbuildQuery('t', { column: 'a', value: 'b' });\n",
};

const hashes = (root: string): Record<string, string> =>
  Object.fromEntries(Object.keys(files).map((rel) => [rel, createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex')]));

async function load() {
  const root = workspace(files);
  const ctx = context(root);
  const project = await indexProject(ctx);
  return { root, ctx, project, graph: analyzeProject(project, ctx.config).graph };
}

test('a rule on the second line of a doc comment survives indexing, the map, find and the refined prompt', async () => {
  const { ctx, project, graph } = await load();
  const query = project.files.find((f) => f.path === 'src/db/query.ts')!.symbols.find((s) => s.name === 'buildQuery')!;
  assert.deepEqual(query.notes, ['Must never be called with unsanitized input.']);

  const built = buildContext(project, graph, { query: 'build a select query for a table', budgetTokens: 4000 });
  assert.match(built.text, /rule: Must never be called with unsanitized input\./);
  assert.match(built.text, /type src\/db\/types\.ts/);
  assert.match(built.text, /src\/services\/report\.ts/);

  const found = renderFind(findReusable(project, graph, 'build a select query for a table'));
  assert.match(found, /rule: Must never be called with unsanitized input\./);
  assert.match(found, /used by: src\/services\/report\.ts/);

  const policy = resolvePolicy({ ...ctx.config, llm: 'off' });
  const refined = await refinePrompt(ctx, project, graph, 'build a select query for a table using `makeUpHelper`', policy);
  assert.equal(refined.mode, 'local', 'works with no model and no API key');
  assert.match(refined.text, /rule from buildQuery \(src\/db\/query\.ts\): Must never be called with unsanitized input\./);
  assert.match(refined.text, /## Existing types and contracts to reuse/);
  assert.match(refined.text, /Existing tests import src\/db\/query\.ts: test\/query\.test\.ts/);
  assert.match(refined.text, /makeUpHelper is named in the request but no indexed symbol has that name/);
  assert.ok(refined.text.indexOf('## Task') < refined.text.indexOf('## Constraints'));
  assert.ok(refined.text.includes('build a select query for a table using `makeUpHelper`'), 'the request is kept verbatim');
  assert.equal(refined.tokens.estimate, true);
  assert.equal(refined.tokens.tokenizer, null);
});

test('context preparation never writes to the source files', async () => {
  const { root, ctx, project, graph } = await load();
  const before = hashes(root);
  buildContext(project, graph, { query: 'build a select query', budgetTokens: 600 });
  findReusable(project, graph, 'slugify a string');
  await refinePrompt(ctx, project, graph, 'clamp a number', resolvePolicy({ ...ctx.config, llm: 'off' }));
  assert.deepEqual(hashes(root), before);
});

test('a vague request on a real workspace claims nothing, and a missing symbol is reported as missing', async () => {
  const { ctx, project, graph } = await load();
  const refined = await refinePrompt(ctx, project, graph, 'quantum entanglement scheduler', resolvePolicy({ ...ctx.config, llm: 'off' }));
  assert.match(refined.text, /## No confident match/);
  assert.match(refined.text, /No existing file was identified with confidence/);
  assert.ok(!/## Reuse existing code/.test(refined.text));
  assert.equal(refined.plan?.reuse.length, 0);
});
