import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { buildGraphForWorkspace } from '../src/core/graph/run.js';
import { filterGraph } from '../src/core/graph/filter.js';
import { GRAPH_JSON_SCHEMA, GRAPH_SCHEMA_VERSION, type GraphDocument } from '../src/core/graph/schema.js';
import { checkGraphDocument, validateAgainstSchema } from '../src/core/graph/validate.js';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

const build = (files: Record<string, string>, overrides = {}, options = {}): Promise<GraphDocument> => buildGraphForWorkspace(context(workspace(files), overrides), options);
const valid = (doc: GraphDocument): void => {
  assert.deepEqual(validateAgainstSchema(JSON.parse(JSON.stringify(doc))), [], 'matches the JSON Schema');
  assert.deepEqual(checkGraphDocument(doc), [], 'passes the structural checks');
};

const APP: Record<string, string> = {
  'package.json': '{"name":"app"}',
  'src/index.ts': "import { run } from './core/run';\nimport type { Opts } from './core/types';\nrun({} as Opts);\n",
  'src/core/run.ts': "import { util } from '../util/util';\nimport { back } from './back';\nexport function run(o: unknown) { return util(o) && back(o); }\n",
  'src/core/back.ts': "import { run } from './run';\nexport const back = (o: unknown) => (o ? run : null);\n",
  'src/core/types.ts': 'export type Opts = { a: number };\n',
  'src/util/util.ts': 'export const util = (x: unknown) => x;\nexport const unusedHelper = 1;\n',
  'src/util/index.ts': "export * from './util';\n",
  'src/lazy.ts': "export const lazy = () => import('./util/util');\n",
  'src/orphan.ts': 'export const lonely = 1;\n',
};

test('the document names its schema and version, passes its own JSON Schema, and has no timestamp or absolute path', async () => {
  const root = workspace(APP);
  const doc = await buildGraphForWorkspace(context(root));
  assert.equal(doc.schema, 'guardstack.graph');
  assert.equal(doc.schemaVersion, GRAPH_SCHEMA_VERSION);
  assert.match(GRAPH_SCHEMA_VERSION, /^\d+\.\d+\.\d+$/);
  valid(doc);
  const text = JSON.stringify(doc);
  assert.equal(text.includes(root), false, 'the absolute workspace path is not in the document');
  assert.equal(doc.repository.name, root.split(/[\\/]/).pop(), 'only the directory name is');
  assert.doesNotMatch(text, /"(?:generatedAt|timestamp|createdAt)"/);
  assert.equal(GRAPH_JSON_SCHEMA.properties.schema.const, doc.schema);
});

test('output is deterministic: two exports of the same workspace are byte-identical, and the same content elsewhere differs only in the repository name', async () => {
  const root = workspace(APP);
  const a = JSON.stringify(await buildGraphForWorkspace(context(root)));
  const b = JSON.stringify(await buildGraphForWorkspace(context(root)));
  assert.equal(a, b);
  const other = JSON.parse(JSON.stringify(await build(APP))) as GraphDocument;
  const first = JSON.parse(a) as GraphDocument;
  first.repository.name = other.repository.name = '';
  assert.deepEqual(first, other);
});

test('node and edge identifiers come from content: adding an unrelated file changes none of them', async () => {
  const before = await build(APP);
  const after = await build({ ...APP, 'src/extra/more.ts': 'export const more = 1;\n' });
  const ids = (d: GraphDocument, kind: 'nodes' | 'edges'): Set<string> => new Set(d[kind].map((x) => x.id));
  for (const id of ids(before, 'nodes')) assert.ok(ids(after, 'nodes').has(id), `node ${id} kept its id`);
  for (const id of ids(before, 'edges')) assert.ok(ids(after, 'edges').has(id), `edge ${id} kept its id`);
  assert.deepEqual(before.findings.filter((f) => f.rule === 'circular-dependency').map((f) => f.id), after.findings.filter((f) => f.rule === 'circular-dependency').map((f) => f.id));
});

test('every edge comes from the analysis: the file pairs are exactly the import links `scan` reports, and each carries its kind, lines and names', async () => {
  const ctx = context(workspace(APP));
  const project = await indexProject(ctx);
  const analysis = analyzeProject(project, ctx.config);
  const doc = await buildGraphForWorkspace(ctx);
  const fromDoc = new Set(doc.edges.filter((e) => e.kind !== 'external' && e.kind !== 'unresolved').map((e) => `${e.source.slice(5)}>${e.target.slice(5)}`));
  assert.deepEqual([...fromDoc].sort(), analysis.graph.links.map((l) => `${l.source}>${l.target}`).sort());
  const find = (s: string, t: string, kind: string) => doc.edges.find((e) => e.source === `file:${s}` && e.target === `file:${t}` && e.kind === kind);
  assert.ok(find('src/index.ts', 'src/core/types.ts', 'type-import'), 'a type-only import');
  assert.equal(find('src/index.ts', 'src/core/types.ts', 'type-import')?.runtime, false);
  assert.ok(find('src/util/index.ts', 'src/util/util.ts', 'reexport'), 'a re-export');
  assert.equal(find('src/lazy.ts', 'src/util/util.ts', 'dynamic')?.runtime, false, 'a lazy import is not a load-time dependency');
  const run = find('src/core/run.ts', 'src/util/util.ts', 'import');
  assert.deepEqual(run?.names, ['util']);
  assert.deepEqual(run?.lines, [1]);
  assert.equal(run?.confidence, 'high');
});

test('dependency cycles are reported at file and module level, and mark their edges', async () => {
  const doc = await build(APP);
  const file = doc.cycles.find((c) => c.level === 'file');
  assert.deepEqual(file?.members, ['file:src/core/back.ts', 'file:src/core/run.ts']);
  assert.equal(file?.certainty, 'confirmed');
  assert.ok(file?.path && file.path[0] === file.path[file.path.length - 1], 'the path is a closed loop');
  assert.ok(doc.edges.filter((e) => e.inCycle).length >= 2);
  assert.equal(doc.nodes.find((n) => n.id === 'file:src/core/run.ts')?.roles.includes('in-cycle'), true);
  assert.equal(doc.metrics.cycles.files, 1);

  const modules = await build({ 'src/index.ts': "import './a/x';\n", 'src/a/x.ts': "import { y } from '../b/y';\nexport const x = y;\n", 'src/b/y.ts': "import { x } from '../a/x';\nexport const y = 1; export const z = x;\n" });
  assert.equal(modules.cycles.filter((c) => c.level === 'module').length, 1);
  assert.deepEqual(modules.cycles.find((c) => c.level === 'module')?.members, ['module:a', 'module:b']);
  assert.ok(modules.moduleEdges.some((e) => e.inCycle));
});

test('dead-code leads carry a certainty, a location and evidence; nothing is "confirmed"; a derived claim is never above medium', async () => {
  const doc = await build({ ...APP, 'src/util/helper.ts': 'export const used = 1;\nexport const neverImported = 2;\n', 'src/core/types.ts': "import { used } from '../util/helper';\nexport type Opts = { a: number };\nexport const u = used;\n", 'src/dead1.ts': "import { d2 } from './dead2';\nexport const d1 = d2;\n", 'src/dead2.ts': "import { d1 } from './dead1';\nexport const d2 = 1;\nexport const keep = d1;\n" });
  valid(doc);
  const by = (category: string) => doc.dead.filter((d) => d.category === category);
  assert.ok(by('orphan-file').some((d) => d.file === 'src/orphan.ts'));
  const unused = by('unused-export').find((d) => d.symbol === 'neverImported');
  assert.ok(unused && unused.line === 2 && unused.file === 'src/util/helper.ts', 'an unused export has its path and line');
  assert.ok(by('unreachable-module').some((d) => d.file === 'src/dead1.ts'), 'a file imported only by dead code is found by reachability');
  for (const d of doc.dead) {
    assert.notEqual(d.certainty, 'confirmed', `${d.id}: absence is never confirmed`);
    assert.ok(d.evidence.length > 0, `${d.id} says why`);
    if (d.category === 'unreachable-module' || d.category === 'unused-export') assert.ok(['medium', 'low', 'unknown'].includes(d.certainty), `${d.id} is ${d.certainty}`);
  }
});

test('an incomplete scan turns absence claims into "unknown" and says why the analysis is partial', async () => {
  const doc = await build(APP, { maxFiles: 3 });
  assert.equal(doc.analysis.status, 'partial');
  assert.equal(doc.analysis.complete, false);
  assert.ok(doc.analysis.reasons.some((r) => r.code === 'truncated'), JSON.stringify(doc.analysis.reasons));
  assert.ok(doc.analysis.coverage.unindexedFiles > 0);
  assert.equal(doc.repository.files, 3);
  const absence = doc.dead.filter((d) => d.category === 'orphan-file' || d.category === 'unused-export' || d.category === 'unreachable-module');
  assert.ok(absence.length > 0);
  for (const d of absence) assert.equal(d.certainty, 'unknown', `${d.id} must not claim more than the scan saw`);
  for (const f of doc.findings.filter((x) => x.rule === 'orphan-file' || x.rule === 'dead-export')) assert.equal(f.certainty, 'unknown');
  valid(doc);
});

test('unresolved and unsupported imports become explicit nodes and edges, with a reason and a lowered confidence when the scan is partial', async () => {
  const doc = await build({ 'src/index.ts': "import './missing';\nimport { x } from '@alias/thing';\nexport const y = x;\n", 'tsconfig.json': '{}' });
  const missing = doc.edges.find((e) => e.kind === 'unresolved' && e.target.endsWith('::./missing'));
  assert.ok(missing, JSON.stringify(doc.edges.map((e) => e.target)));
  assert.equal(missing.via, 'import', 'schema 1.2.0: an unresolved edge says how the specifier was imported');
  assert.equal(missing.runtime, true, 'schema 1.2.0: a bare load-time import of a missing file is a runtime dependency');
  assert.equal(missing.nameCount, 0, 'an unresolved edge binds no known names');
  const alias = doc.edges.find((e) => e.kind === 'unresolved' && e.target.endsWith('::@alias/thing'));
  assert.ok(alias === undefined || alias.runtime === true, 'an unresolved named import also runs at load time');
  assert.deepEqual(missing.flags, ['not-found']);
  assert.ok(doc.dead.some((d) => d.category === 'unresolved-import' && d.line === 1));
  valid(doc);
});

test('files in a language the tool does not read are listed as not analysed, and have no node and no complexity', async () => {
  const doc = await build({ 'src/index.ts': "import './widget.vue';\nexport const a = 1;\n", 'src/widget.vue': '<template></template><script>export default {}</script>\n', 'src/other.ts': 'export const b = 2;\n' });
  assert.ok(doc.analysis.unsupportedLanguages.includes('.vue'), JSON.stringify(doc.analysis.unsupportedLanguages));
  assert.equal(doc.nodes.some((n) => n.path?.endsWith('.vue')), false);
  assert.equal(doc.complexity.functions.some((f) => f.file.endsWith('.vue')), false);
  for (const d of doc.dead.filter((x) => x.category === 'orphan-file')) assert.notEqual(d.certainty, 'high', 'a file only a .vue file may import cannot be called unused with high confidence');
});

test('a file with syntax errors is marked, its complexity is partial, and edges from it are less certain', async () => {
  const doc = await build({ 'src/index.ts': "import { a } from './a';\nexport function broken(x) { if (x) { return (1 + ; }\nexport const b = a;\n", 'src/a.ts': 'export const a = 1;\n' });
  const node = doc.nodes.find((n) => n.id === 'file:src/index.ts');
  assert.notEqual(node?.analysis?.status, 'ok');
  assert.ok(node?.analysis?.detail);
  assert.equal(node?.complexity?.partial, true);
  assert.equal(doc.analysis.status, 'partial');
  assert.ok(doc.analysis.parseIssues.some((p) => p.path === 'src/index.ts'));
  assert.equal(doc.edges.find((e) => e.source === 'file:src/index.ts' && e.target === 'file:src/a.ts')?.confidence, 'medium');
});

test('duplicate clusters list every implementation with its location, similarity, and what differs', async () => {
  const body = 'const t = s.trim(); if (t.length > 3) { return t.toUpperCase().slice(0, 10) + t.toLowerCase().slice(0, 10) + String(t.length); } return t;';
  const doc = await build({ 'src/a.ts': `export function fmtA(s: string) { ${body} }\n`, 'src/b.ts': `export function fmtB(s: string) { ${body} }\n`, 'src/index.ts': "import { fmtA } from './a';\nimport { fmtB } from './b';\nconsole.log(fmtA, fmtB);\n" });
  const cluster = doc.duplicates.find((c) => c.rule === 'duplicate-body');
  assert.ok(cluster, JSON.stringify(doc.duplicates));
  assert.deepEqual(cluster.members.map((m) => m.file).sort(), ['src/a.ts', 'src/b.ts']);
  assert.equal(cluster.similarity, 1);
  assert.ok(cluster.members.every((m) => m.line === 1 && m.name.startsWith('fmt')));
  assert.equal(cluster.comparisons.length, 1);
  assert.equal(doc.nodes.find((n) => n.id === 'file:src/a.ts')?.duplicateClusters, 1);
  assert.ok(doc.findings.some((f) => f.id === cluster.findingId));
  valid(doc);
});

test('complexity: per-function records, file and module aggregates, large functions, hotspots, and the metric explains itself', async () => {
  const branches = Array.from({ length: 14 }, (_, i) => `if (x === ${i}) { return ${i}; }`).join(' ');
  const long = Array.from({ length: 110 }, (_, i) => `  total += ${i};`).join('\n');
  const doc = await build({ 'src/index.ts': "import { heavy, big } from './heavy';\nconsole.log(heavy(1), big());\n", 'src/heavy.ts': `export function heavy(x: number) { ${branches} return -1; }\nexport function big() {\n  let total = 0;\n${long}\n  return total;\n}\nexport function tiny() { return 1; }\n` });
  const heavy = doc.complexity.functions.find((f) => f.name === 'heavy');
  assert.equal(heavy?.cc, 15);
  assert.equal(heavy?.band, 'moderate');
  assert.equal(doc.complexity.functions[0].name, 'heavy', 'sorted by complexity, highest first');
  assert.ok(heavy?.reasons.some((r) => /above the threshold of 10/.test(r)));
  const big = doc.complexity.functions.find((f) => f.name === 'big');
  assert.equal(big?.large, true, 'a long function is listed even though it is simple');
  assert.equal(doc.complexity.functions.some((f) => f.name === 'tiny'), false, 'below the listing floor and not large');
  const file = doc.nodes.find((n) => n.id === 'file:src/heavy.ts');
  assert.deepEqual({ ...file?.complexity }, { status: 'measured', functions: 3, max: 15, total: 15 + 1 + 1, mean: 5.67, over: 1 });
  assert.equal(doc.complexity.totals.over, 1);
  assert.equal(doc.complexity.totals.functions, 3);
  assert.ok(doc.complexity.metric.limitations.length > 0 && doc.complexity.metric.counted.length > 0);
  assert.equal((await build({ 'src/index.ts': "import { heavy } from './heavy';\nheavy(1);\n", 'src/heavy.ts': `export function heavy(x: number) { ${branches} return -1; }\n` }, {}, { complexityThreshold: 20 })).complexity.totals.over, 0, 'the threshold is configurable');
});

test('large graphs stay valid, deterministic and bounded: lists are capped and say how much was left out, nodes and edges are never cut', async () => {
  const files: Record<string, string> = { 'src/index.ts': "import './m0/f0';\n" };
  for (let m = 0; m < 30; m++) {
    for (let f = 0; f < 40; f++) {
      const next = f + 1 < 40 ? `import './f${f + 1}';\n` : m + 1 < 30 ? `import '../m${m + 1}/f0';\n` : '';
      files[`src/m${m}/f${f}.ts`] = `${next}export const v${m}_${f} = ${f};\nexport function fn${f}(a: number) { if (a > 1) { return a; } return ${f}; }\n`;
    }
  }
  const started = Date.now();
  const doc = await build(files, {}, { maxItems: 100 });
  assert.ok(Date.now() - started < 60_000, `took ${Date.now() - started} ms`);
  assert.equal(doc.nodes.filter((n) => n.kind === 'file').length, 1201);
  assert.equal(doc.metrics.edges.filePairs, 1200);
  assert.ok(doc.findings.length <= 100 && doc.metrics.sections.findings.total >= doc.metrics.sections.findings.included);
  assert.ok(doc.metrics.sections.findings.total > 100, 'there were more findings than the cap');
  assert.equal(doc.metrics.groups.modules, 31);
  valid(doc);
  const again = JSON.parse(JSON.stringify(await buildGraphForWorkspace(context(workspace(files)), { maxItems: 100 }))) as GraphDocument;
  const first = JSON.parse(JSON.stringify(doc)) as GraphDocument;
  first.repository.name = again.repository.name = '';
  assert.deepEqual(first, again, 'a second build of the same content is identical');
});

test('a filter narrows the lists but never the description of the whole analysis, and records itself', async () => {
  const doc = await build(APP);
  const view = filterGraph(doc, { paths: ['src/core/**'], minSeverity: 'medium' });
  assert.ok(view.nodes.every((n) => n.kind !== 'file' || n.path?.startsWith('src/core/')));
  assert.ok(view.edges.every((e) => view.nodes.some((n) => n.id === e.source)));
  assert.deepEqual(view.options.filter, { paths: ['src/core/**'], minSeverity: 'medium' });
  assert.equal(view.repository.files, doc.repository.files, 'the repository totals are those of the whole analysis');
  assert.equal(view.analysis.status, doc.analysis.status);
  assert.deepEqual(view.complexity.totals, doc.complexity.totals);
  assert.ok(view.analysis.notes.some((n) => /filtered view/.test(n)));
  assert.ok(view.metrics.sections.nodes.included < view.metrics.sections.nodes.total);
  valid(view);
  assert.ok(filterGraph(doc, { cyclesOnly: true }).nodes.every((n) => n.kind !== 'file' || n.roles.includes('in-cycle')));
  assert.ok(filterGraph(doc, { minCertainty: 'high' }).dead.every((d) => d.certainty === 'high'));
  assert.equal(filterGraph(doc, {}), doc, 'an empty filter returns the document itself');
});

test('--no-external leaves package nodes out; with them, each package is one node used by the files that import it', async () => {
  const files = { 'src/index.ts': "import fs from 'node:fs';\nimport { z } from 'zod';\nexport const a = [fs, z];\n", 'src/b.ts': "import { z } from 'zod';\nexport const b = z;\n", 'package.json': '{"name":"x"}' };
  const withExt = await build(files);
  const zod = withExt.nodes.find((n) => n.id === 'ext:zod');
  assert.equal(zod?.degree.in, 2);
  assert.equal(withExt.edges.filter((e) => e.target === 'ext:zod').length, 2);
  assert.equal(withExt.nodes.some((n) => n.id === 'ext:node:fs'), false, 'built-in modules are not packages');
  const without = await build(files, {}, { includeExternal: false });
  assert.equal(without.nodes.some((n) => n.kind === 'external'), false);
});

test('layering: an import against configured layers is marked on its edge with its source and certainty', async () => {
  const doc = await build({
    '.guardianrc': JSON.stringify({ maturity: { layers: [{ name: 'api', paths: ['src/api/**'] }, { name: 'domain', paths: ['src/domain/**'] }] } }),
    'src/index.ts': "import './api/a';\n",
    'src/api/a.ts': "import { d } from '../domain/d';\nexport const a = d;\n",
    'src/domain/d.ts': "import { a } from '../api/a';\nexport const d = 1; export const back = a;\n",
  });
  const up = doc.edges.find((e) => e.source === 'file:src/domain/d.ts' && e.target === 'file:src/api/a.ts');
  assert.deepEqual(up?.layer, { from: 'domain', to: 'api', direction: 'up', source: 'configured', certainty: 'high' });
  const down = doc.edges.find((e) => e.source === 'file:src/api/a.ts' && e.target === 'file:src/domain/d.ts');
  assert.equal(down?.layer?.direction, 'down');
  assert.equal(doc.metrics.layering.source, 'configured');
  assert.equal(doc.metrics.layering.violations, 1);
  assert.ok(doc.nodes.find((n) => n.id === 'file:src/domain/d.ts')?.layer === 'domain');
});

// ---- Milestone 5 hardening: edge metrics, import kinds and per-function certainty (run with the real parser) ----

const KINDS: Record<string, string> = {
  'package.json': '{"name":"app","dependencies":{"lodash":"1","zod":"1","left-pad":"1","chalk":"1"}}',
  'src/index.ts': "import { a } from './a';\nimport type { T } from './t';\nexport * from './re';\nconst r = require('./req');\nconst d = () => import('./dyn');\nimport './missing';\nimport _ from 'lodash';\nimport type { Z } from 'zod';\nconst lazy = () => import('left-pad');\nconst c = require('chalk');\nexport { a, r, d, lazy, c };\nexport type Both = T | Z | typeof _;\n",
  'src/a.ts': 'export const a = 1;\n',
  'src/t.ts': 'export type T = number;\n',
  'src/re.ts': 'export const re = 1;\n',
  'src/req.ts': 'module.exports = 1;\n',
  'src/dyn.ts': 'export const dyn = 1;\n',
};

test('edge metrics add up to the edge list for every kind, and external packages keep how they are imported', async () => {
  const doc = await build(KINDS);
  valid(doc);
  assert.equal(doc.metrics.edges.total, doc.edges.length);
  assert.equal(Object.values(doc.metrics.edges.byKind).reduce((a, b) => a + b, 0), doc.edges.length);
  for (const [kind, n] of Object.entries(doc.metrics.edges.byKind)) assert.equal(doc.edges.filter((e) => e.kind === kind).length, n, kind);
  const via = (pkg: string) => doc.edges.find((e) => e.kind === 'external' && e.target.endsWith(pkg));
  assert.equal(via('lodash')?.via, 'import');
  assert.equal(via('lodash')?.runtime, true);
  assert.equal(via('zod')?.via, 'type-import');
  assert.equal(via('zod')?.runtime, false);
  assert.equal(via('left-pad')?.via, 'dynamic');
  assert.equal(via('left-pad')?.runtime, false, 'a lazy import does not run at load time');
  assert.equal(via('chalk')?.via, 'require');
  assert.equal(via('chalk')?.runtime, true);
  assert.ok(doc.metrics.edges.byKind.unresolved >= 1);
  for (const k of ['import', 'type-import', 'reexport', 'require', 'dynamic'] as const) assert.ok(doc.metrics.edges.byKind[k] >= 1, k);
});

test('a syntax error in one function does not lower the certainty of a clean function in the same file', async () => {
  const body = (n: number) => Array.from({ length: n }, (_, i) => `  if (x > ${i}) { x++; }`).join('\n');
  const doc = await build({ 'package.json': '{"name":"a"}', 'src/index.ts': `export function clean(x: number) {\n${body(12)}\n  return x;\n}\nexport function broken(x: number) {\n${body(6)}\n  if (x > ( {\n  return x;\n}\n` });
  const clean = doc.complexity.functions.find((f) => f.name === 'clean');
  assert.ok(clean, 'the clean function is listed');
  assert.equal(clean?.partial, false);
  assert.equal(clean?.certainty, 'confirmed');
  const node = doc.nodes.find((n) => n.path === 'src/index.ts');
  assert.equal(node?.complexity?.status, 'measured');
});

test('an incomplete scan keeps every absence-based lead unknown', async () => {
  const doc = await build({ ...APP, 'src/broken.ts': 'export const x = (;\n' });
  assert.equal(doc.analysis.complete, false);
  for (const d of doc.dead) assert.equal(d.certainty, 'unknown', `${d.category} ${d.file ?? d.module}`);
});
