import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capCertainty, deriveDead } from '../src/core/graph/dead.js';
import { edgeMetrics } from '../src/core/graph/build.js';
import { measureFile } from '../src/core/graph/complexity.js';
import { filterGraph } from '../src/core/graph/filter.js';
import { checkGraphDocument } from '../src/core/graph/validate.js';
import type { GraphDocument, GraphEdge } from '../src/core/graph/schema.js';

// Logic tests on hand-made inputs: no parser, no database. The same behaviour is also exercised end to end in graph-document.test.ts.

const edge = (id: string, kind: GraphEdge['kind'], extra: Partial<GraphEdge> = {}): GraphEdge => ({ id, source: 'file:a.ts', target: 'file:b.ts', kind, lines: [1], names: [], confidence: 'high', ...extra }) as GraphEdge;

test('edge metrics: total is the number of records, byKind sums to it, and every kind is counted', () => {
  const edges = [
    edge('1', 'import', { runtime: true }),
    edge('2', 'type-import', { runtime: false }),
    edge('3', 'reexport', { runtime: true }),
    edge('4', 'require', { runtime: true }),
    edge('5', 'dynamic', { runtime: false }),
    edge('6', 'external', { runtime: true, via: 'import', target: 'ext:x' }),
    edge('7', 'external', { runtime: false, via: 'type-import', target: 'ext:y' }),
    edge('8', 'external', { runtime: false, via: 'dynamic', target: 'ext:z' }),
    edge('9', 'unresolved', { target: 'unresolved:q' }),
  ];
  const m = edgeMetrics(edges, 4);
  assert.equal(m.total, edges.length);
  assert.equal(Object.values(m.byKind).reduce((a, b) => a + b, 0), m.total);
  assert.deepEqual(m.byKind, { import: 1, 'type-import': 1, reexport: 1, require: 1, dynamic: 1, external: 3, unresolved: 1 });
  assert.equal(m.runtime, 4);
  assert.equal(m.typeOnly, 2, 'a type-only file edge and a type-only package edge');
  assert.equal(m.filePairs, 4);
  assert.equal(edgeMetrics([], 0).total, 0);
});

test('capCertainty never changes unknown and never raises anything', () => {
  for (const cap of ['unknown', 'low', 'medium', 'high', 'confirmed'] as const) assert.equal(capCertainty('unknown', cap), 'unknown');
  assert.equal(capCertainty('high', 'unknown'), 'unknown');
  assert.equal(capCertainty('medium', 'low'), 'low');
  assert.equal(capCertainty('low', 'high'), 'low');
  assert.equal(capCertainty('confirmed', 'medium'), 'medium');
});

const file = (path: string, extra: Record<string, unknown> = {}): never =>
  ({ path, lang: 'ts', bytes: 1, lines: 10, symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false, ...extra }) as never;

function dead(complete: boolean, over: { unsupported?: number; files?: never[]; foreign?: string[] } = {}) {
  const files = over.files ?? [file('src/main.ts'), file('src/used.ts'), file('src/lonely.ts')];
  const project = { files, complete, foreignExtensions: over.foreign ?? [] } as never;
  const analysis = {
    edges: [{ source: 'src/main.ts', target: 'src/used.ts' }, { source: 'src/lonely.ts', target: 'src/used.ts' }],
    entryFiles: ['src/main.ts'],
    graph: { nodes: [] },
    unsupported: Array.from({ length: over.unsupported ?? 0 }, () => ({})),
    unresolved: [],
  } as never;
  return deriveDead({ project, analysis, findings: [], findingId: () => 'finding:x', moduleOf: () => 'module:src', isTest: () => false, groups: [], moduleHasEntry: new Set() });
}

test('unreachable leads: an incomplete scan stays unknown whatever else applies, a complete scan is capped by what the tool cannot see', () => {
  const partial = dead(false, { unsupported: 3, foreign: ['.vue'] }).items.filter((d) => d.category === 'unreachable-module');
  assert.ok(partial.length > 0);
  for (const d of partial) {
    assert.equal(d.certainty, 'unknown');
    assert.match(d.message, /incomplete/);
  }
  const clean = dead(true).items.filter((d) => d.category === 'unreachable-module');
  assert.deepEqual(clean.map((d) => d.file), ['src/lonely.ts']);
  assert.equal(clean[0]?.certainty, 'medium');
  assert.doesNotMatch(clean[0]?.message ?? '', /incomplete/);
  assert.equal(dead(true, { unsupported: 1 }).items.find((d) => d.file === 'src/lonely.ts')?.certainty, 'low', 'an alias the tool cannot resolve could reach the file');
  const loader = file('src/main.ts', { dynamicLoads: [{ line: 4, kind: 'require', prefix: undefined }] });
  assert.equal(dead(true, { files: [loader, file('src/used.ts'), file('src/lonely.ts')] }).items.find((d) => d.file === 'src/lonely.ts')?.certainty, 'low', 'a computed load in the same directory');
});

test('complexity: a clean function keeps its certainty when the file has a syntax error elsewhere', () => {
  const info = { functions: [{ name: 'clean', kind: 'function', line: 1, end: 20, cc: 12 }, { name: 'broken', kind: 'function', line: 30, end: 50, cc: 15, partial: true }] };
  const f = file('src/a.ts', { complexity: info, parse: { errors: 1 } });
  const r = measureFile(f, { complexity: 10, largeLines: 100, minListed: 5 });
  assert.equal(r.node.status, 'measured');
  assert.equal((r.node as { partial?: boolean }).partial, true, 'the file is partial');
  const clean = r.records.find((x) => x.name === 'clean');
  const broken = r.records.find((x) => x.name === 'broken');
  assert.equal(clean?.partial, false);
  assert.equal(clean?.certainty, 'confirmed');
  assert.equal(broken?.partial, true);
  assert.equal(broken?.certainty, 'low');
  const over = measureFile(file('src/b.ts', { complexity: info, parse: { limit: true } }), { complexity: 10, largeLines: 100, minListed: 5 });
  assert.equal(over.node.status, 'unavailable');
  assert.deepEqual(over.records, []);
});

function doc(): GraphDocument {
  const node = (id: string, p: string) => ({ id, kind: 'file', label: p, path: p, module: 'module:src' });
  return {
    schema: 'guardstack.graph', schemaVersion: '1.2.0',
    options: {}, analysis: { notes: [] }, metrics: { sections: {}, edges: edgeMetrics([edge('e1', 'import', { runtime: true, source: 'file:src/a.ts', target: 'file:src/b.ts' })], 1) },
    nodes: [node('file:src/a.ts', 'src/a.ts'), node('file:src/b.ts', 'src/b.ts')],
    edges: [edge('e1', 'import', { runtime: true, source: 'file:src/a.ts', target: 'file:src/b.ts' })],
    groups: [{ id: 'module:src', kind: 'module', label: 'src' }], moduleEdges: [],
    cycles: [{ id: 'c1', level: 'file', size: 2, members: ['file:src/a.ts', 'file:src/b.ts'], certainty: 'confirmed', severity: 'medium', findingId: 'f1' }],
    findings: [
      { id: 'f1', rule: 'circular-dependency', severity: 'medium', certainty: 'confirmed', file: 'src/a.ts' },
      { id: 'f2', rule: 'orphan-file', severity: 'low', certainty: 'unknown', file: 'src/b.ts' },
    ],
    dead: [
      { id: 'd1', category: 'orphan-file', certainty: 'unknown', file: 'src/b.ts', findingId: 'f2' },
      { id: 'd2', category: 'unreachable-module', certainty: 'low', file: 'src/b.ts' },
    ],
    duplicates: [], complexity: { functions: [{ id: 'fn1', node: 'file:src/a.ts', file: 'src/a.ts', certainty: 'low' }, { id: 'fn2', node: 'file:src/a.ts', file: 'src/a.ts', certainty: 'confirmed' }] },
    hotspots: [],
  } as unknown as GraphDocument;
}

test('filters: certainty applies to every list, a rule filter follows the finding a record names', () => {
  const byCertainty = filterGraph(doc(), { minCertainty: 'medium' });
  assert.deepEqual(byCertainty.findings.map((f) => f.id), ['f1']);
  assert.deepEqual(byCertainty.dead, []);
  assert.deepEqual(byCertainty.complexity.functions.map((f) => f.id), ['fn2']);
  const byRule = filterGraph(doc(), { rules: ['orphan-file'] });
  assert.deepEqual(byRule.findings.map((f) => f.id), ['f2']);
  assert.deepEqual(byRule.dead.map((d) => d.id), ['d1'], 'the derived lead has no rule, so a rule filter leaves it out');
  assert.deepEqual(byRule.cycles, []);
  const both = filterGraph(doc(), { rules: ['circular-dependency'], minCertainty: 'high' });
  assert.deepEqual(both.cycles.map((c) => c.id), ['c1']);
  assert.deepEqual(both.findings.map((f) => f.id), ['f1']);
  assert.equal(filterGraph(doc(), {}).findings.length, 2, 'an empty filter keeps everything');
});

test('validation: metrics that disagree with the edge list are reported', () => {
  assert.deepEqual(checkGraphDocument(doc()), []);
  const bad = doc();
  bad.metrics.edges.total = 5;
  assert.ok(checkGraphDocument(bad).some((p) => /byKind adds up/.test(p)));
  assert.ok(checkGraphDocument(bad).some((p) => /document has 1 edges/.test(p)));
  const wrongKind = doc();
  wrongKind.edges[0] = { ...wrongKind.edges[0]!, via: 'import' };
  assert.ok(checkGraphDocument(wrongKind).some((p) => /not an external or unresolved edge/.test(p)));
  const old = doc();
  old.schemaVersion = '2.0.0';
  assert.ok(checkGraphDocument(old).some((p) => /major version/.test(p)));
});
