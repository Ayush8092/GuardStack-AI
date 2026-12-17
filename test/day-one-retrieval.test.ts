import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { resolvePolicy } from '../src/core/llm/policy.js';
import { refinePrompt } from '../src/core/prompt/refiner.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// Found while auditing Milestone 7: in a workspace with fewer than four source files ("day one") the refiner skipped retrieval, so `find`
// listed an existing function while `optimize`, `integrations context` and the hook said nothing was related.

async function refine(files: Record<string, string>, prompt: string) {
  const ctx = context(workspace(files));
  const project = await indexProject(ctx);
  const { graph } = analyzeProject(project, ctx.config);
  return refinePrompt(ctx, project, graph, prompt, resolvePolicy(ctx.config, { disabled: true }));
}

const auth = { 'src/auth.ts': 'export function hashPassword(p: string): string { return p.split("").reverse().join(""); }\n' };

test('a day-one workspace still lists an existing function that matches the request strongly', async () => {
  const refined = await refine(auth, 'add password hashing with a salt to the auth module');
  assert.match(refined.text, /## Reuse existing code/);
  assert.match(refined.text, /hashPassword/);
  assert.equal(refined.noConfidentMatch, false);
});

test('a day-one workspace with no matching code keeps its day-one output: no reuse section and no "no confident match" noise', async () => {
  const refined = await refine(auth, 'render a pdf invoice with a company logo');
  assert.doesNotMatch(refined.text, /## Reuse existing code/);
  assert.doesNotMatch(refined.text, /## No confident match/);
  assert.equal(refined.noConfidentMatch, false);
  assert.match(refined.text, /workspace is new/i);
});
