import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject, type Project } from '../src/core/ast/indexer.js';
import { describeCoverage } from '../src/core/ast/report.js';
import { validateProject } from '../src/core/validation/delta.js';
import { cleanup, context, workspace } from './helpers.js';
import { guardian } from './git-helpers.js';

after(cleanup);

// M1 incomplete-search audit, part 2 (test/incomplete-audit.test.ts has the first set). This file adds a MATRIX: every cause that can
// degrade a scan is driven through the real indexer and checked against ONE invariant, so a cause cannot be added or changed without
// the same guarantees holding:
//   1. the project is not `complete`;
//   2. at least one explicit reason field is set (a scan can never be incomplete without saying why);
//   3. the coverage text and the validation's partial reasons name the cause;
//   4. no absence-based finding (dead export, orphan file) is reported as confidently unused.

const MAIN = "import { used } from './lib';\nconsole.log(used);\n";
const LIB = 'export const used = 1;\nexport const neverImported = 2;\n';
const base = (): Record<string, string> => ({ 'src/main.ts': MAIN, 'src/lib.ts': LIB, 'package.json': '{"name":"matrix"}\n' });
const many = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/many/m${i}.ts`, `export const m${i} = ${i};\n`]));

const hasReason = (p: Project): boolean => Boolean(p.stopped) || p.truncated || p.skipped.length > 0 || p.parseIssues.length > 0 || p.configProblems.length > 0;

type Scenario = { name: string; files: Record<string, string>; overrides?: Record<string, unknown>; coverage: RegExp; validation: RegExp; prepare?: (root: string) => void };

const scenarios: Scenario[] = [
  { name: 'file-count limit (maxFiles)', files: { ...base(), ...many(6) }, overrides: { maxFiles: 3 }, coverage: /only the first 3 of \d+ eligible files.*raise maxFiles/, validation: /Only the first 3 of \d+ eligible files.*maxFiles/ },
  { name: 'file-size limit (maxFileKb)', files: { ...base(), 'src/huge.ts': `export const huge = "${'x'.repeat(4000)}";\n` }, overrides: { maxFileKb: 1 }, coverage: /src\/huge\.ts/, validation: /skipped and not analysed.*src\/huge\.ts.*maxFileKb/ },
  { name: 'discovery entry limit (maxDiscoveryEntries)', files: { ...base(), ...many(30) }, overrides: { maxDiscoveryEntries: 10 }, coverage: /maxDiscoveryEntries.*raise the limit in \.guardianrc/, validation: /resource limit stopped the scan \(entry-limit\).*\.guardianrc/ },
  { name: 'TypeScript syntax error', files: { ...base(), 'src/broken.ts': 'export function broken( {\n  const x = ;\n  return x +\n}\n' }, coverage: /syntax errors.*src\/broken\.ts/, validation: /syntax errors/ },
  { name: 'Python syntax error', files: { ...base(), 'app/__init__.py': '', 'app/m.py': 'def f(:\n  return 1\n' }, coverage: /syntax errors.*app\/m\.py/, validation: /syntax errors/ },
  { name: 'file that is not text (binary content with a source extension)', files: { ...base(), 'src/bin.ts': '\u0000\u0001\u0002 not text' }, coverage: /syntax errors.*src\/bin\.ts/, validation: /syntax errors/ },
  { name: 'parser nesting budget (a file nested deeper than the parser will walk)', files: { ...base(), 'src/deep.ts': `export const deep = ${'['.repeat(4000)}${']'.repeat(4000)};\n` }, coverage: /(nested too deeply|syntax errors|skipped).*src\/deep\.ts|src\/deep\.ts.*(nested|syntax|skipped)/, validation: /syntax errors|skipped|not analysed/ },
  { name: 'unreadable package.json', files: { ...base(), 'package.json': '{ not json' }, coverage: /configuration was unavailable.*package\.json/, validation: /Configuration unavailable.*package\.json/ },
  { name: 'tsconfig extending a file that does not exist (unresolved configuration)', files: { ...base(), 'tsconfig.json': '{ "extends": "./missing-base.json" }\n' }, coverage: /configuration was unavailable.*tsconfig\.json/, validation: /Configuration unavailable.*tsconfig\.json/ },
];

for (const s of scenarios) {
  test(`matrix: ${s.name} is never silently complete`, async () => {
    const root = workspace(s.files);
    s.prepare?.(root);
    const ctx = context(root, s.overrides ?? {});
    const project = await indexProject(ctx);
    assert.equal(project.complete, false, 'the scan is not complete');
    assert.ok(hasReason(project), 'an explicit reason field is set');
    const coverage = describeCoverage(project, ctx.config.maxFiles);
    assert.match(coverage, /^Analysis is PARTIAL/);
    assert.match(coverage, s.coverage);
    assert.match(coverage, /Findings that depend on seeing every file are marked low confidence/);

    const { analysis, validation } = await validateProject(ctx, project);
    assert.equal(validation.partial, true);
    assert.ok(validation.partialReasons.length > 0 && validation.partialReasons.some((r) => s.validation.test(r)), JSON.stringify(validation.partialReasons));

    const absence = analysis.findings.filter((f) => f.rule === 'dead-export' || f.rule === 'orphan-file');
    for (const f of absence) {
      assert.notEqual(f.classification, 'confidently-unused', `${f.key} is not confident while the scan is partial`);
      assert.notEqual(f.confidence, 'high', `${f.key} is not high confidence while the scan is partial`);
    }
  });
}

test('matrix control: the same workspace without any of the causes is complete, and the dead export IS reported as confidently unused', async () => {
  const ctx = context(workspace(base()));
  const project = await indexProject(ctx);
  assert.equal(project.complete, true);
  assert.equal(hasReason(project), false);
  assert.match(describeCoverage(project, ctx.config.maxFiles), /^Analysis is complete/);
  const dead = analyzeProject(project, ctx.config).findings.find((f) => f.rule === 'dead-export' && f.key.includes('neverImported'));
  assert.ok(dead);
  assert.equal(dead.classification, 'confidently-unused');
});

// ---- every stop reason, on the coverage text ----------------------------------------------------------------------------------------

test('every stop reason is reported by name with the setting that raises it, and is never described as complete', () => {
  const settingFor: Record<NonNullable<Project['stopped']>, RegExp> = {
    'entry-limit': /maxDiscoveryEntries/,
    'time-limit': /maxDiscoveryMs/,
    'memory-limit': /maxDiscoveryMemoryMb/,
    'index-time-limit': /maxIndexMs/,
  };
  for (const [stopped, setting] of Object.entries(settingFor) as [NonNullable<Project['stopped']>, RegExp][]) {
    const text = describeCoverage({ files: [], eligible: 10, truncated: false, skipped: [], complete: false, stopped, unindexed: 4 }, 100);
    assert.match(text, /^Analysis is PARTIAL/, stopped);
    assert.match(text, setting, stopped);
    assert.match(text, /4 discovered file\(s\) not processed/, stopped);
    assert.doesNotMatch(text, /Analysis is complete/, stopped);
  }
});

test('every skip reason keeps the path and the reason in the coverage text', () => {
  const text = describeCoverage({ files: [], eligible: 3, truncated: false, complete: false, skipped: [{ path: 'src/a.ts', reason: 'too-large' }, { path: 'src/b.ts', reason: 'unreadable' }, { path: 'src/c.ts', reason: 'unsafe-path' }] as Project['skipped'] }, 100);
  assert.match(text, /3 file\(s\) were skipped/);
  for (const [p, r] of [['src/a.ts', 'too-large'], ['src/b.ts', 'unreadable'], ['src/c.ts', 'unsafe-path']]) assert.match(text, new RegExp(`${p.replace('.', '\\.')} \\(${r}\\)`));
});

// ---- causes that do not stop the scan but must not hide ---------------------------------------------------------------------------

test('cancellation: an aborted scan rejects with an abort and returns no project, also when aborted partway', async () => {
  const ctx = context(workspace({ ...base(), ...many(40) }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 0);
  await assert.rejects(() => indexProject(ctx, { signal: controller.signal }), (err: Error) => err.name === 'AbortError' || /abort/i.test(err.message));
});

test('cache failure: a cache.db that is not a database never changes the result, and the scan is still correct and complete', async () => {
  const clean = context(workspace(base()));
  const cleanFindings = analyzeProject(await indexProject(clean), clean.config).findings.map((f) => f.key).sort();

  const root = workspace(base());
  fs.mkdirSync(path.join(root, '.guardian'), { recursive: true });
  fs.writeFileSync(path.join(root, '.guardian', 'cache.db'), 'this is not sqlite'.repeat(200));
  const damaged = context(root);
  const project = await indexProject(damaged);
  assert.equal(project.complete, true, 'the files were all indexed (in memory)');
  assert.deepEqual(analyzeProject(project, damaged.config).findings.map((f) => f.key).sort(), cleanFindings);
});

test('files the scanner cannot parse at all (.vue) are named, and absence-based verdicts are not confident because such a file might use an export', async () => {
  const files = { ...base(), 'src/App.vue': "<script>import { neverImported } from './lib';\nexport default { neverImported };</script>\n" };
  const ctx = context(workspace(files));
  const project = await indexProject(ctx);
  assert.deepEqual(project.foreignExtensions, ['.vue']);
  const dead = analyzeProject(project, ctx.config).findings.find((f) => f.rule === 'dead-export' && f.key.includes('neverImported'));
  assert.ok(dead, 'the export is still listed');
  assert.notEqual(dead.classification, 'confidently-unused', 'a .vue file may import it: the verdict must not be confident');
  assert.notEqual(dead.confidence, 'high');
});

test('invalid .guardianrc: the CLI refuses to run, names the file, and does not fall back to defaults silently', () => {
  const root = workspace({ ...base(), '.guardianrc': '{ nope' });
  const r = guardian(root, ['scan', '--json']);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /\.guardianrc/);
});

test('CLI scan --json carries the same cause as the library: complete false, the stop reason and the unindexed count', () => {
  const root = workspace({ ...base(), ...many(30) });
  fs.writeFileSync(path.join(root, '.guardianrc'), JSON.stringify({ maxDiscoveryEntries: 100 }));
  // 100 is the smallest allowed entry limit; the workspace has fewer entries, so make it exceed.
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(root, 'src', 'many', `extra${i}.ts`), `export const e${i} = ${i};\n`);
  const r = guardian(root, ['scan', '--json']);
  const report = JSON.parse(r.stdout) as { complete: boolean; stopped: string | null; unindexed: number };
  assert.equal(report.complete, false);
  assert.equal(report.stopped, 'entry-limit');
  assert.ok(report.unindexed >= 0);
  const text = guardian(root, ['scan']);
  assert.match(text.stdout, /Analysis is PARTIAL/);
});
