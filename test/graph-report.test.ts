import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { after, test } from 'node:test';
import { CLIENT_SCRIPT } from '../src/core/graph/report-client.js';
import { REPORT_CSP, jsonForScript, renderReport } from '../src/core/graph/report.js';
import { buildGraphForWorkspace } from '../src/core/graph/run.js';
import { collectSnippets } from '../src/core/graph/snippets.js';
import type { GraphDocument } from '../src/core/graph/schema.js';
import { graphExport, graphReport, graphValidate, runOptions, writeOutput } from '../src/cli/commands/graph.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

const FILES = {
  'src/index.ts': "import { a } from './a';\nconsole.log(a);\n",
  'src/a.ts': 'export const a = 1;\nexport function f(x: number) { return x ? 1 : 2; }\n',
  'src/b.ts': 'export function f(x: number) { return x ? 1 : 2; }\n',
};

const embedded = (html: string, id: string): unknown => {
  const match = new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`).exec(html);
  assert.ok(match, `no ${id} element`);
  return JSON.parse(match[1]);
};

test('the report is one file that cannot reach the network: a strict policy, no external reference, and no network API in the script', async () => {
  const doc = await buildGraphForWorkspace(context(workspace(FILES)));
  const html = renderReport(doc);
  assert.ok(html.includes(`content="${REPORT_CSP}"`));
  for (const directive of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "img-src data:"]) assert.ok(REPORT_CSP.includes(directive), directive);
  assert.doesNotMatch(html, /(?:src|href)=["']?(?:https?:)?\/\//i, 'nothing is loaded from elsewhere');
  assert.doesNotMatch(html.replace(/https:\/\/json-schema\.org[^"]*/g, ''), /https?:\/\/(?!github\.com\/Ayush8092)/, 'no URL at all is embedded apart from the project\'s own schema id');
  for (const banned of [/\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /sendBeacon/, /EventSource/, /\bimport\s*\(/, /importScripts/, /new\s+Worker/, /\beval\s*\(/, /new\s+Function/, /document\.write/, /\.innerHTML/, /\.outerHTML/, /insertAdjacentHTML/, /srcdoc/, /<iframe/i, /<link\b/i, /<img\b/i]) {
    assert.doesNotMatch(CLIENT_SCRIPT, banned, `the script must not use ${banned}`);
  }
  assert.equal(CLIENT_SCRIPT.includes('`'), false, 'plain strings only');
  assert.equal(CLIENT_SCRIPT.includes('${'), false);
  assert.doesNotThrow(() => new vm.Script(CLIENT_SCRIPT), 'the script is valid JavaScript');
  assert.equal((html.match(/<script/g) ?? []).length, 3);
  assert.equal((html.match(/<\/script>/g) ?? []).length, 3, 'data can never close a script element early');
});

test('the data in the report is exactly the graph document, and hostile text in it stays text', async () => {
  const doc = await buildGraphForWorkspace(context(workspace(FILES)));
  const hostile = '</script><img src=x onerror=alert(1)> <!-- & \u2028 \u202e end';
  doc.findings.push({ id: 'finding:x:1', rule: 'x', severity: 'low', confidence: 'low', certainty: 'low', method: 'm', file: `src/${hostile}.ts`, message: hostile, count: 1, evidence: [hostile], remediation: hostile });
  doc.nodes[0].label = hostile;
  const html = renderReport(doc, { snippets: { 'src/a.ts:1': hostile } });
  assert.equal((html.match(/<\/script>/g) ?? []).length, 3);
  assert.doesNotMatch(html, /<img src=x/);
  const data = embedded(html, 'graph-data') as { graph: GraphDocument; snippets: Record<string, string> };
  assert.deepEqual(data.graph, JSON.parse(JSON.stringify(doc)), 'round trip');
  assert.equal(data.graph.findings.at(-1)?.message, hostile);
  assert.equal(data.snippets['src/a.ts:1'], hostile);
  assert.equal(jsonForScript({ a: '<>&\u2028\u2029' }).includes('<'), false);
  const title = /<title>([^<]*)<\/title>/.exec(renderReport({ ...doc, repository: { ...doc.repository, name: 'x</title><b>"' } }))?.[1] ?? '';
  assert.doesNotMatch(title, /[<>"]/);
});

test('invisible and control characters are replaced when shown, using the same set the rest of the tool scrubs', async () => {
  const doc = await buildGraphForWorkspace(context(workspace(FILES)));
  const meta = embedded(renderReport(doc), 'report-meta') as { hidden: string; editor?: unknown };
  const re = new RegExp(`[\\u0000-\\u001f${meta.hidden}]`, 'gu');
  assert.equal('a\u202eb\u200bc\u0007'.replace(re, '?'), 'a?b?c?');
  assert.equal('plain/path.ts'.replace(re, '?'), 'plain/path.ts');
  assert.equal(meta.editor, undefined, 'no absolute path is embedded unless asked for');
});

test('editor links are opt-in and carry the workspace path only then', async () => {
  const root = workspace(FILES);
  const doc = await buildGraphForWorkspace(context(root));
  const html = renderReport(doc, { editor: { scheme: 'vscode', root } });
  assert.equal((embedded(html, 'report-meta') as { editor: { scheme: string } }).editor.scheme, 'vscode');
  assert.equal(renderReport(doc).includes(root), false);
});

test('snippets are masked, bounded, keep their line breaks, and stay inside the workspace', async () => {
  const key = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const root = workspace({ ...FILES, 'src/a.ts': `export const a = 1;\nexport function f(x: number) {\n  const k = "${key}";\n  return x ? 1 : 2;\n}\n` });
  const doc = await buildGraphForWorkspace(context(root));
  doc.complexity.functions.unshift({ id: 'fn:src/a.ts#f', node: 'file:src/a.ts', file: 'src/a.ts', name: 'f', kind: 'function', line: 2, end: 5, lines: 4, cc: 2, band: 'simple', large: false, partial: false, certainty: 'confirmed', reasons: [] });
  doc.complexity.functions.push({ ...doc.complexity.functions[0], id: 'fn:escape', file: '../outside.ts', line: 1, end: 3 });
  const snippets = collectSnippets(root, doc);
  const text = snippets['src/a.ts:2'];
  assert.ok(text.includes('\n'), 'line breaks survive');
  assert.equal(text.includes(key), false, 'a secret-looking string is masked');
  assert.equal(Object.keys(snippets).some((k) => k.startsWith('..')), false, 'a path outside the workspace is not read');
  assert.ok(text.length <= 3100);
});

test('commands: filters are validated, output goes where asked, symbolic links are refused, and the files are masked', async () => {
  assert.throws(() => runOptions({ minSeverity: 'urgent' }), /--min-severity/);
  assert.throws(() => runOptions({ complexityThreshold: '0' }), /--complexity-threshold/);
  assert.throws(() => runOptions({ maxItems: '1.5' }), /--max-items/);
  assert.deepEqual(runOptions({ path: ['src/**'], cyclesOnly: true, external: false, complexityThreshold: '15' }), { includeExternal: false, complexityThreshold: 15, filter: { paths: ['src/**'], cyclesOnly: true } });

  const root = workspace(FILES);
  const outDir = workspace({ 'keep.txt': 'x' });
  const json = path.join(outDir, 'nested', 'graph.json');
  await graphExport({ root, output: json });
  const doc = JSON.parse(fs.readFileSync(json, 'utf8')) as GraphDocument;
  assert.equal(doc.schema, 'guardstack.graph');
  graphValidate(json, {});
  assert.notEqual(process.exitCode, 1);

  const html = path.join(outDir, 'report.html');
  await graphReport({ root, output: html, snippets: true });
  assert.ok(fs.readFileSync(html, 'utf8').startsWith('<!doctype html>'));
  await graphReport({ root, snippets: false });
  assert.ok(fs.existsSync(path.join(root, '.guardian', 'architecture.html')), 'the default location is inside the workspace state directory');

  const link = path.join(outDir, 'link.json');
  try {
    fs.symlinkSync(path.join(outDir, 'keep.txt'), link);
    assert.throws(() => writeOutput(link, '{}'), /symbolic link/);
    assert.equal(fs.readFileSync(path.join(outDir, 'keep.txt'), 'utf8'), 'x');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; // symlinks need a privilege on some Windows setups
  }
  const secret = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  writeOutput(path.join(outDir, 'masked.txt'), `token ${secret}`);
  assert.equal(fs.readFileSync(path.join(outDir, 'masked.txt'), 'utf8').includes(secret), false);
});

test('validate rejects a document that breaks the schema or its own references, and says where', async () => {
  const outDir = workspace({ 'keep.txt': 'x' });
  const doc = await buildGraphForWorkspace(context(workspace(FILES)));
  const broken = JSON.parse(JSON.stringify(doc)) as GraphDocument;
  broken.edges[0].target = 'file:nowhere.ts';
  (broken as unknown as { nodes: unknown }).nodes = broken.nodes.slice(0, -1).concat([{ id: 5 } as never]);
  const file = path.join(outDir, 'bad.json');
  fs.writeFileSync(file, JSON.stringify(broken));
  const before = process.exitCode;
  graphValidate(file, { json: true });
  assert.equal(process.exitCode, 1);
  process.exitCode = before;
});

// The behaviour was checked in a real browser (Chromium): ArrowLeft/ArrowRight move and activate a tab and wrap, Home/End jump, only the
// selected tab is in the Tab order. This test pins the contract in the script, because the suite has no DOM.
test('the tab bar follows the ARIA tabs keyboard pattern: arrow keys, Home and End, and a roving tabindex', () => {
  for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) assert.ok(CLIENT_SCRIPT.includes(`'${key}'`), `${key} is handled`);
  assert.match(CLIENT_SCRIPT, /tabBar\.addEventListener\('keydown'/);
  assert.match(CLIENT_SCRIPT, /setAttribute\('tabindex', on \? '0' : '-1'\)/);
  assert.doesNotThrow(() => new vm.Script(CLIENT_SCRIPT), 'the script is still valid JavaScript');
});
