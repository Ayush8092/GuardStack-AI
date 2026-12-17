import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { buildContext } from '../src/core/prompt/compressor.js';
import { maturityOfProject } from '../src/core/maturity/assess.js';
import { validateProject } from '../src/core/validation/delta.js';
import { git, repo } from './git-helpers.js';
import { cleanup, context, workspace } from './helpers.js';
import * as F from './fixtures/maturity.js';

after(cleanup);

// Milestone 3: context compression on a really parsed project -------------------------------------------------------------------------

const BODY = ['{', '  const out = [];', '  for (const v of values) {', '    if (v) {', '      out.push(v);', '    }', '  }', '  return out.length > 10 ? out.slice(0, 10) : out;', '}', ''].join('\n');

async function contextFor(tree: Record<string, string>, query: string): Promise<string> {
  const ctx = context(workspace(tree));
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  return buildContext(project, graph, { query, budgetTokens: 4000 }).text;
}

test('context compression keeps two functions with identical bodies but different parameter types', async () => {
  const text = await contextFor(
    {
      'src/keep-numbers.ts': `export function keepTruthyNumbers(values: number[]): number[] ${BODY}`,
      'src/keep-strings.ts': `export function keepTruthyStrings(values: string[]): string[] ${BODY}`,
      'src/main.ts': "import { keepTruthyNumbers } from './keep-numbers';\nimport { keepTruthyStrings } from './keep-strings';\nkeepTruthyNumbers([1]);\nkeepTruthyStrings(['a']);\n",
    },
    'keepTruthyNumbers keepTruthyStrings',
  );
  assert.match(text, /values: number\[\]/);
  assert.match(text, /values: string\[\]/);
  assert.doesNotMatch(text, /same code also in/);
});

test('context compression still folds a genuine copy with the same contract (control)', async () => {
  const text = await contextFor(
    {
      'src/keep-a.ts': `export function keepTruthyA(values: number[]): number[] ${BODY}`,
      'src/keep-b.ts': `export function keepTruthyB(values: number[]): number[] ${BODY}`,
      'src/main.ts': "import { keepTruthyA } from './keep-a';\nimport { keepTruthyB } from './keep-b';\nkeepTruthyA([1]);\nkeepTruthyB([2]);\n",
    },
    'keepTruthyA keepTruthyB',
  );
  assert.match(text, /same code also in/);
});

test('building the context does not modify any source file', async () => {
  const tree = { 'src/a.ts': `export function keepTruthy(values: number[]): number[] ${BODY}` };
  const root = workspace(tree);
  const before = fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8');
  const ctx = context(root);
  const project = await indexProject(ctx);
  buildContext(project, analyzeProject(project, ctx.config).graph, { query: 'keepTruthy', budgetTokens: 2000 });
  assert.equal(fs.readFileSync(path.join(root, 'src/a.ts'), 'utf8'), before);
});

// Milestone 4: a renamed file must keep the identity of its findings ------------------------------------------------------------------

const MATURITY_RULES = new Set(['layer-violation', 'boundary-bypass', 'premature-abstraction', 'package-bypass', 'shared-bypass', 'module-fragmentation', 'module-cycle', 'pattern-divergence']);

function rename(root: string, from: string, to: string, edits: Record<string, [string, string]> = {}): void {
  fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
  git(root, 'mv', from, to);
  for (const [file, [a, b]] of Object.entries(edits)) fs.writeFileSync(path.join(root, file), fs.readFileSync(path.join(root, file), 'utf8').split(a).join(b));
  git(root, 'add', '-A');
}

test('a pre-existing layer violation is not a new finding when its file is renamed', async () => {
  const tree = {
    ...F.modular.tree,
    // models importing from routes runs against the direction of the layers
    'src/models/user.ts': "import { users } from '../routes/users';\nexport function User() {\n  return users;\n}\n",
  };
  const baseCtx = context(workspace(tree));
  const baseProject = await indexProject(baseCtx);
  const baseRun = maturityOfProject(baseProject, analyzeProject(baseProject, baseCtx.config), baseCtx.config);
  assert.ok(baseRun.analysis.findings.some((f) => f.rule === 'layer-violation'), 'precondition: the fixture has a layer violation before the rename');

  const root = repo(tree);
  rename(root, 'src/models/user.ts', 'src/models/account.ts', { 'src/models/index.ts': ["'./user'", "'./account'"] });
  const ctx = context(root);
  const { validation } = await validateProject(ctx, await indexProject(ctx), { maturity: true, staged: true });
  const introduced = validation.introduced.filter((f) => MATURITY_RULES.has(f.rule));
  assert.deepEqual(introduced.map((f) => f.key), [], 'a pure rename introduces no maturity finding');
  assert.ok(validation.existing.some((f) => f.rule === 'layer-violation'), 'the violation is reported as existing');
});

test('renaming the only wrapper of a package is not a package bypass by the wrapper itself', async () => {
  const tree = {
    ...F.modular.tree,
    '.guardianrc': JSON.stringify({ maturity: { profile: 'established' } }),
    'src/lib/http-client.ts': "import axios from 'axios';\nexport function get(url: string) {\n  return axios.get(url);\n}\n",
    'src/routes/health.ts': "import { get } from '../lib/http-client';\nexport function health() {\n  return get('/health');\n}\n",
    'src/services/ping.ts': "import { get } from '../lib/http-client';\nexport function ping() {\n  return get('/ping');\n}\n",
  };
  const root = repo(tree);
  rename(root, 'src/lib/http-client.ts', 'src/lib/api-client.ts', {
    'src/routes/health.ts': ["'../lib/http-client'", "'../lib/api-client'"],
    'src/services/ping.ts': ["'../lib/http-client'", "'../lib/api-client'"],
  });
  const ctx = context(root);
  const { validation } = await validateProject(ctx, await indexProject(ctx), { maturity: true, staged: true });
  assert.deepEqual(validation.introduced.filter((f) => f.rule === 'package-bypass').map((f) => f.key), []);
});

test('a real new direct import of the wrapped package is still reported after the wrapper was renamed (negative control)', async () => {
  const tree = {
    ...F.modular.tree,
    '.guardianrc': JSON.stringify({ maturity: { profile: 'established' } }),
    'src/lib/http-client.ts': "import axios from 'axios';\nexport function get(url: string) {\n  return axios.get(url);\n}\n",
    'src/routes/health.ts': "import { get } from '../lib/http-client';\nexport function health() {\n  return get('/health');\n}\n",
    'src/services/ping.ts': "import { get } from '../lib/http-client';\nexport function ping() {\n  return get('/ping');\n}\n",
  };
  const root = repo(tree);
  rename(root, 'src/lib/http-client.ts', 'src/lib/api-client.ts', {
    'src/routes/health.ts': ["'../lib/http-client'", "'../lib/api-client'"],
    'src/services/ping.ts': ["'../lib/http-client'", "'../lib/api-client'"],
  });
  fs.writeFileSync(path.join(root, 'src/models/direct.ts'), "import axios from 'axios';\nexport function direct() {\n  return axios.get('/x');\n}\n");
  git(root, 'add', '-A');
  const ctx = context(root);
  const { validation } = await validateProject(ctx, await indexProject(ctx), { maturity: true, staged: true });
  const bypass = validation.introduced.filter((f) => f.rule === 'package-bypass');
  assert.equal(bypass.length, 1, JSON.stringify(bypass.map((f) => f.key)));
  assert.match(bypass[0].key, /src\/models\/direct\.ts\|axios/);
});
