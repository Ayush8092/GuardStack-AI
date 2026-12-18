import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { renderValidation } from '../src/core/ast/report.js';
import { activeFor, viewOfProject } from '../src/core/maturity/resolve.js';
import { validateProject } from '../src/core/validation/delta.js';
import { loadConfig } from '../src/utils/config.js';
import { git, guardian, repo } from './git-helpers.js';
import { cleanup, context, workspace } from './helpers.js';
import * as F from './fixtures/maturity.js';

// The same fixtures as maturity-core.test.ts, through the real indexer (Tree-sitter, cache, git baseline) and the CLI. These need the
// native modules that `npm ci` installs; the core tests run without them.

after(cleanup);

async function classifyTree(tree: Record<string, string>, overrides: Parameters<typeof context>[1] = {}) {
  const ctx = context(workspace(tree), overrides);
  const project = await indexProject(ctx);
  const analysis = analyzeProject(project, ctx.config);
  return { ctx, project, analysis, active: activeFor(viewOfProject(project, analysis), ctx.config.maturity) };
}

for (const fixture of F.ALL) {
  test(`indexed classification: ${fixture.name} is ${fixture.expect}`, async () => {
    const { active } = await classifyTree(fixture.tree);
    assert.equal(active.profile, fixture.expect, active.assessment.reasons.join(' '));
  });
}

test('a manual override through .guardianrc decides the profile, and shows what detection would say', async () => {
  const root = workspace({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'bootstrap' } }) });
  const ctx = context(root);
  const project = await indexProject(ctx);
  const active = activeFor(viewOfProject(project, analyzeProject(project, ctx.config)), ctx.config.maturity);
  assert.equal(active.mode, 'override');
  assert.equal(active.profile, 'bootstrap');
  assert.equal(active.assessment.profile, 'established');
});

test('an invalid maturity setting makes loading the configuration fail with the reason', () => {
  const root = workspace({ '.guardianrc': JSON.stringify({ maturity: { profile: 'giant' } }) });
  assert.throws(() => loadConfig(root), /maturity\.profile/);
});

test('a partial index lowers confidence and the classification says so', async () => {
  const { active, project } = await classifyTree(F.modular.tree, { maxFiles: 8 });
  assert.equal(project.complete, false);
  assert.notEqual(active.assessment.confidence, 'high');
  assert.match(active.assessment.limitations.join(' '), /did not read the whole repository/);
});

test('guardian maturity set persists the profile without touching other settings; auto goes back', () => {
  const root = workspace({ ...F.minimalTs.tree, '.guardianrc': '{\n  "ignore": ["dist/"]\n}\n' });
  const dry = guardian(root, ['maturity', 'set', 'growth', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry run/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8')), { ignore: ['dist/'] });
  assert.equal(guardian(root, ['maturity', 'set', 'growth']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8')), { ignore: ['dist/'], maturity: { profile: 'growth' } });
  const shown = guardian(root, ['maturity', '--json']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).profile, 'growth');
  assert.equal(JSON.parse(shown.stdout).mode, 'override');
  assert.equal(guardian(root, ['maturity', 'auto']).status, 0);
  assert.equal(JSON.parse(guardian(root, ['maturity', '--json']).stdout).mode, 'auto');
  assert.notEqual(guardian(root, ['maturity', 'set', 'enormous']).status, 0);
});

test('guardian maturity reports an invalid configuration and falls back to automatic classification', () => {
  const root = workspace({ ...F.minimalTs.tree, '.guardianrc': '{ "maturity": { "profile": "giant" } }' });
  const shown = guardian(root, ['maturity']);
  assert.equal(shown.status, 1);
  assert.match(shown.stderr, /Invalid \.guardianrc/);
  assert.match(shown.stdout, /BOOTSTRAP/);
  assert.equal(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8'), '{ "maturity": { "profile": "giant" } }', 'the file is not rewritten');
});

test('guardian scan --json carries the maturity profile, and existing fields are unchanged', () => {
  const root = workspace(F.modular.tree);
  const result = guardian(root, ['scan', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.maturity.profile, 'established');
  for (const key of ['complete', 'files', 'graph', 'cycles', 'findings']) assert.ok(key in report, key);
});

test('check reports architectural drift against the base commit under the base profile', async () => {
  const root = repo(F.modular.tree);
  fs.writeFileSync(path.join(root, 'src/utils/slug.ts'), 'export function other() {\n  return 1;\n}\n');
  git(root, 'add', '-A');
  const ctx = context(root);
  const project = await indexProject(ctx);
  const { validation } = await validateProject(ctx, project, { maturity: true });
  assert.equal(validation.maturity?.profile, 'established');
  assert.ok(validation.introduced.some((f) => f.rule === 'public-api-change'));
  assert.match(renderValidation(validation), /Workspace maturity: established/);
  const plain = await validateProject(ctx, project, {});
  assert.equal(plain.validation.maturity, undefined, 'the library function keeps its historical result unless asked');
  assert.equal(plain.validation.introduced.some((f) => f.rule === 'public-api-change'), false);
});

test('lowering the maturity profile in a change is reported as a weakened configuration', async () => {
  const root = repo(F.modular.tree);
  fs.writeFileSync(path.join(root, '.guardianrc'), JSON.stringify({ maturity: { profile: 'bootstrap' } }));
  const ctx = context(root);
  const project = await indexProject(ctx);
  const { validation } = await validateProject(ctx, project, { maturity: true });
  assert.ok(validation.configDowngrades.some((d) => d.kind === 'maturity-lowered'), JSON.stringify(validation.configDowngrades));
  assert.equal(validation.maturity?.profile, 'established', 'the base profile still judges the change');
});
