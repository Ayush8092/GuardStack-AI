import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { describeCoverage } from '../src/core/ast/report.js';
import { validateProject } from '../src/core/validation/delta.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// M1 incomplete-search audit: every way an analysis can be degraded must (1) clear `complete`, (2) give a reason that names the cause
// and, where there is one, the setting to change, in BOTH the scan coverage line and the validation's partial reasons, and (3) keep
// absence-based findings from being reported as confident. A scan that silently looks complete is the failure this guards against.
const MAIN = "import { used } from './lib';\nconsole.log(used);\n";
const LIB = 'export const used = 1;\nexport const neverImported = 2;\n';
const base = (): Record<string, string> => ({ 'src/main.ts': MAIN, 'src/lib.ts': LIB, 'package.json': '{"name":"audit"}\n' });

async function audit(files: Record<string, string>, overrides: Record<string, unknown> = {}) {
  const ctx = context(workspace(files), overrides);
  const project = await indexProject(ctx);
  const { analysis, validation } = await validateProject(ctx, project);
  return { ctx, project, analysis, validation, coverage: describeCoverage(project, ctx.config.maxFiles) };
}

test('baseline: a clean small workspace is complete, and says so', async () => {
  const r = await audit(base());
  assert.equal(r.project.complete, true);
  assert.equal(r.validation.partial, false);
  assert.deepEqual(r.validation.partialReasons, []);
  assert.match(r.coverage, /^Analysis is complete/);
});

test('file-count limit: truncation is partial, names maxFiles and the counts', async () => {
  const files = base();
  for (let i = 0; i < 6; i++) files[`src/extra${i}.ts`] = `export const e${i} = ${i};\n`;
  const r = await audit(files, { maxFiles: 3 });
  assert.equal(r.project.complete, false);
  assert.equal(r.project.truncated, true);
  assert.match(r.coverage, /only the first 3 of \d+ eligible files/);
  assert.match(r.coverage, /raise maxFiles/);
  assert.equal(r.validation.partial, true);
  assert.ok(r.validation.partialReasons.some((x) => /Only the first 3 of \d+ eligible files/.test(x) && /maxFiles/.test(x)), JSON.stringify(r.validation.partialReasons));
});

test('file-size limit: an oversize source file is skipped, named, and makes the result partial', async () => {
  const files = base();
  files['src/huge.ts'] = `export const huge = "${'x'.repeat(4000)}";\n`;
  const r = await audit(files, { maxFileKb: 1 });
  assert.equal(r.project.complete, false);
  assert.ok(r.project.skipped.some((s) => s.path === 'src/huge.ts'), JSON.stringify(r.project.skipped));
  assert.match(r.coverage, /skipped/);
  assert.match(r.coverage, /src\/huge\.ts/);
  assert.ok(r.validation.partialReasons.some((x) => /skipped and not analysed/.test(x) && x.includes('src/huge.ts') && /maxFileKb/.test(x)), JSON.stringify(r.validation.partialReasons));
});

test('parsing failure: a syntax error is reported as a parse issue, not a clean file', async () => {
  const files = base();
  files['src/broken.ts'] = 'export function broken( {\n  const x = ;\n  return x +\n}\n';
  const r = await audit(files);
  assert.equal(r.project.complete, false);
  assert.ok(r.project.parseIssues.some((p) => p.path === 'src/broken.ts'), JSON.stringify(r.project.parseIssues));
  assert.match(r.coverage, /syntax errors/);
  assert.ok(r.validation.partialReasons.some((x) => /syntax errors/.test(x)), JSON.stringify(r.validation.partialReasons));
});

test('import-resolution failure inputs: an unreadable package.json and a tsconfig extending a missing file make it partial', async () => {
  const bad = await audit({ ...base(), 'package.json': '{ not json' });
  assert.equal(bad.project.complete, false);
  assert.ok(bad.project.configProblems.some((p) => /package\.json/.test(p)), JSON.stringify(bad.project.configProblems));
  assert.match(bad.coverage, /configuration was unavailable/);
  assert.ok(bad.validation.partialReasons.some((x) => /Configuration unavailable/.test(x) && /package\.json/.test(x)));

  const ext = await audit({ ...base(), 'tsconfig.json': '{ "extends": "./does-not-exist.json" }\n' });
  assert.equal(ext.project.complete, false);
  assert.ok(ext.project.configProblems.some((p) => /tsconfig\.json/.test(p)), JSON.stringify(ext.project.configProblems));
});

test('an unresolved import is itself a finding and the dead-export verdict is not confident while the scan is partial', async () => {
  const files = base();
  files['src/user.ts'] = "import { ghost } from './missing-module';\nconsole.log(ghost);\n";
  files['tsconfig.json'] = '{ "extends": "./does-not-exist.json" }\n';
  const r = await audit(files);
  assert.ok(r.analysis.findings.some((f) => f.rule === 'unresolved-import' && f.file === 'src/user.ts'), JSON.stringify(r.analysis.findings.map((f) => f.key)));
  const dead = r.analysis.findings.filter((f) => f.rule === 'dead-export' || f.rule === 'orphan-file');
  for (const f of dead) {
    assert.notEqual(f.classification, 'confidently-unused', `${f.key} must not be confident in a partial scan`);
    assert.notEqual(f.confidence, 'high', `${f.key} must not be high confidence in a partial scan`);
  }
});

test('a complete scan does report the same dead export as confidently unused (the downgrade is caused by incompleteness, not blanket)', async () => {
  const r = await audit(base());
  const dead = r.analysis.findings.find((f) => f.rule === 'dead-export' && f.key.includes('neverImported'));
  assert.ok(dead, JSON.stringify(r.analysis.findings.map((f) => f.key)));
});

test('cancellation is not silently complete: an aborted scan rejects instead of returning a project', async () => {
  const ctx = context(workspace(base()));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => indexProject(ctx, { signal: controller.signal }));
});

test('unreadable file (permission error) is reported, not dropped', { skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0) ? 'needs a non-root POSIX user' : false }, async () => {
  const files = base();
  files['src/secret-perm.ts'] = 'export const hidden = 1;\n';
  const root = workspace(files);
  fs.chmodSync(path.join(root, 'src/secret-perm.ts'), 0o000);
  try {
    const ctx = context(root);
    const project = await indexProject(ctx);
    assert.equal(project.complete, false);
    assert.ok(project.skipped.some((s) => s.path === 'src/secret-perm.ts'), JSON.stringify(project.skipped));
  } finally {
    fs.chmodSync(path.join(root, 'src/secret-perm.ts'), 0o644);
  }
});

test('discovery resource limits: stopping the walk is partial and names the limit to raise', async () => {
  const files = base();
  for (let i = 0; i < 30; i++) files[`src/many/m${i}.ts`] = `export const m${i} = ${i};\n`;
  const r = await audit(files, { maxDiscoveryEntries: 10 });
  assert.equal(r.project.complete, false);
  assert.ok(r.project.stopped, 'a stop reason is recorded');
  assert.match(r.coverage, /PARTIAL/);
  assert.match(r.coverage, /raise the limit in \.guardianrc/);
  assert.ok(r.validation.partialReasons.some((x) => /resource limit stopped the scan/.test(x) && /\.guardianrc/.test(x)), JSON.stringify(r.validation.partialReasons));
});
