import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { GRAPH_JSON_SCHEMA } from '../src/core/graph/schema.js';
import { cleanup, workspace } from './helpers.js';

after(cleanup);

const cli = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off' } });

const FILES = { 'src/index.ts': "import { a } from './a';\nconsole.log(a);\n", 'src/a.ts': 'export const a = 1;\n' };

test('graph export prints one JSON document on stdout, and nothing else', () => {
  const run = cli(workspace(FILES), 'graph', 'export', '--compact');
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.schema, 'guardstack.graph');
  assert.equal(doc.nodes.length, 2);
});

test('graph export is the same bytes twice, and scan --json is unchanged by the new fields', () => {
  const root = workspace(FILES);
  assert.equal(cli(root, 'graph', 'export').stdout, cli(root, 'graph', 'export').stdout);
  const scan = JSON.parse(cli(root, 'scan', '--json').stdout);
  assert.equal('edges' in scan, false);
  assert.equal('entryFiles' in scan, false);
  assert.equal('complexity' in scan, false);
});

test('graph report writes a file and graph validate accepts the export; a bad option exits 2 without writing', () => {
  const root = workspace(FILES);
  const out = path.join(root, 'out');
  const report = cli(root, 'graph', 'report', '-o', path.join(out, 'r.html'));
  assert.equal(report.status, 0, report.stderr);
  assert.ok(fs.readFileSync(path.join(out, 'r.html'), 'utf8').includes('Content-Security-Policy'));
  const exported = cli(root, 'graph', 'export', '-o', path.join(out, 'g.json'));
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'graph', 'validate', path.join(out, 'g.json')], { encoding: 'utf8' }).status, 0);
  const bad = cli(root, 'graph', 'export', '--min-severity', 'urgent', '-o', path.join(out, 'never.json'));
  assert.equal(bad.status, 2);
  assert.equal(fs.existsSync(path.join(out, 'never.json')), false);
});

test('docs/graph.schema.json is the schema the code validates against', () => {
  assert.deepEqual(JSON.parse(fs.readFileSync('docs/graph.schema.json', 'utf8')), JSON.parse(JSON.stringify(GRAPH_JSON_SCHEMA)));
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'graph', 'schema'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), JSON.parse(JSON.stringify(GRAPH_JSON_SCHEMA)));
});

const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', ...args], { encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off' } });

test('graph validate: a missing file exits 2 with a clear message; a document with another major version or bad metrics exits 1', () => {
  const root = workspace(FILES);
  const missing = run('graph', 'validate', path.join(root, 'nope.json'));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /does not exist/);
  const doc = JSON.parse(cli(root, 'graph', 'export').stdout);
  const file = path.join(root, 'g.json');
  fs.writeFileSync(file, JSON.stringify({ ...doc, schemaVersion: '2.0.0' }));
  const major = run('graph', 'validate', file, '--json');
  assert.equal(major.status, 1);
  assert.equal(JSON.parse(major.stdout).valid, false);
  doc.metrics.edges.total += 1;
  fs.writeFileSync(file, JSON.stringify(doc));
  const metrics = run('graph', 'validate', file);
  assert.equal(metrics.status, 1);
  assert.match(metrics.stdout, /metrics\.edges/);
  fs.writeFileSync(file, '{ not json');
  assert.equal(run('graph', 'validate', file).status, 2);
});

test('graph export filters work alone and together, a path filter does not broaden, and cycles-only keeps only cycle members', () => {
  const root = workspace({
    'src/index.ts': "import { a } from './a';\nimport { util } from './util/u';\nconsole.log(a, util);\n",
    'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
    'src/b.ts': "import { a } from './a';\nexport const b = () => a;\n",
    'src/util/u.ts': 'export const util = 1;\n',
  });
  const paths = (...args: string[]) => (JSON.parse(cli(root, 'graph', 'export', '--no-external', ...args).stdout).nodes as { path?: string }[]).map((n) => n.path).sort();
  assert.deepEqual(paths('--path', 'src/util'), ['src/util/u.ts']);
  assert.deepEqual(paths('--path', 'src/a.ts'), ['src/a.ts'], 'a file pattern does not match its neighbours');
  assert.deepEqual(paths('--cycles-only'), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(paths('--cycles-only', '--path', 'src/util'), [], 'filters combine as an intersection');
  assert.equal(run('graph', 'export', '--min-certainty', 'sure', '--root', root).status, 2);
});

test('--min-certainty confirmed is accepted and keeps only confirmed records (cycles), dropping every lead', () => {
  const root = workspace({
    'src/index.ts': "import { a } from './a';\nconsole.log(a);\n",
    'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
    'src/b.ts': "import { a } from './a';\nexport const b = () => a;\nexport const unused = 1;\n",
  });
  const run = cli(root, 'graph', 'export', '--min-certainty', 'confirmed');
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.options.filter.minCertainty, 'confirmed');
  assert.ok(doc.cycles.length >= 1, 'the file cycle is confirmed and kept');
  for (const c of doc.cycles) assert.equal(c.certainty, 'confirmed');
  for (const f of doc.findings) assert.equal(f.certainty, 'confirmed');
  assert.deepEqual(doc.dead, [], 'a no-importer lead is never confirmed');
  assert.equal(cli(root, 'graph', 'export', '--min-certainty', 'sure').status, 2);
});
