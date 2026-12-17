import assert from 'node:assert/strict';
import vm from 'node:vm';
import { after, test } from 'node:test';
import { CLIENT_SCRIPT, EDGE_TEXT_SCRIPT } from '../src/core/graph/report-client.js';
import { renderReport } from '../src/core/graph/report.js';
import { buildGraphForWorkspace } from '../src/core/graph/run.js';
import type { GraphDocument, GraphEdge } from '../src/core/graph/schema.js';
import { GRAPH_JSON_SCHEMA } from '../src/core/graph/schema.js';
import { checkGraphDocument, validateAgainstSchema } from '../src/core/graph/validate.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// M5 end to end, on a parsed project (no synthetic facts): source -> analysis -> graph document -> JSON round trip -> schema and structural
// validation -> HTML report. It pins what the JSON carries (imported names, exact nameCount beyond the 12-name list and the analysis's
// 100-name cap, unresolved-edge via/runtime/reason) AND that the HTML report shows it, which it did not before this test existed: the file
// inspector used to drop external and unresolved edges, so none of this metadata was visible in the report.

const MANY = Array.from({ length: 130 }, (_, i) => `n${i + 1}`);
const FILES = {
  'package.json': JSON.stringify({ name: 'm5e2e', version: '1.0.0', type: 'module', dependencies: { lodash: '^4', zod: '^3', 'big-lib': '^1' } }),
  'src/a.ts': [
    "import { debounce, chunk } from 'lodash';",
    "import _ from 'lodash';",
    "import * as z from 'zod';",
    "import type { Foo } from './missing-type';",
    "import './missing-load';",
    `import { big1, ${MANY.join(', ')} } from 'big-lib';`,
    "export const load = () => import('./missing-lazy');",
    'export function a() { return debounce(chunk, 1) && z && _ && n1; }',
  ].join('\n'),
  'src/b.ts': "import { a } from './a';\nexport const b = () => a();\n",
};

const embedded = (html: string, id: string): unknown => {
  const match = new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`).exec(html);
  assert.ok(match, `no ${id} element`);
  return JSON.parse(match[1]);
};

async function build(): Promise<GraphDocument> {
  return buildGraphForWorkspace(context(workspace(FILES)));
}
const edge = (doc: GraphDocument, kind: string, target: string): GraphEdge => {
  const found = doc.edges.find((e) => e.kind === kind && e.target.endsWith(target));
  assert.ok(found, `no ${kind} edge to ${target}`);
  return found;
};

test('the exported JSON keeps imported names and an exact nameCount on external edges', async () => {
  const doc = await build();
  const big = edge(doc, 'external', 'ext:big-lib');
  assert.equal(big.nameCount, 131, 'exact, beyond both the 12-name list and the 100-name cap of the analysis');
  assert.equal(big.names.length, 12);
  assert.deepEqual(big.names, [...big.names].sort(), 'sorted');
  assert.deepEqual(edge(doc, 'external', 'ext:lodash').names, ['chunk', 'debounce', 'default']);
  assert.equal(edge(doc, 'external', 'ext:lodash').nameCount, 3);
  assert.deepEqual(edge(doc, 'external', 'ext:zod').names, ['*']);
});

test('unresolved edges say how the import was written, whether it runs at load time, and why it failed', async () => {
  const doc = await build();
  const view = (spec: string) => {
    const e = edge(doc, 'unresolved', `::${spec}`);
    return [e.via, e.runtime, e.flags?.[0]];
  };
  assert.deepEqual(view('./missing-load'), ['import', true, 'not-found']);
  assert.deepEqual(view('./missing-type'), ['type-import', false, 'not-found']);
  assert.deepEqual(view('./missing-lazy'), ['dynamic', false, 'not-found']);
});

test('the document validates against the schema and its structural rules, before and after a JSON round trip', async () => {
  const doc = await build();
  assert.equal(doc.schemaVersion, '1.2.0');
  assert.deepEqual(validateAgainstSchema(doc as never, GRAPH_JSON_SCHEMA as never), []);
  assert.deepEqual(checkGraphDocument(doc), []);
  const again = JSON.parse(JSON.stringify(doc)) as GraphDocument;
  assert.deepEqual(validateAgainstSchema(again as never, GRAPH_JSON_SCHEMA as never), []);
  assert.deepEqual(checkGraphDocument(again), []);
  assert.deepEqual(again, doc, 'nothing is lost or changed by serialising');
});

test('a document that lies about nameCount or an unresolved edge is rejected', async () => {
  const doc = JSON.parse(JSON.stringify(await build())) as GraphDocument;
  const big = doc.edges.find((e) => e.target === 'ext:big-lib');
  assert.ok(big);
  (big as { nameCount: unknown }).nameCount = 'many';
  assert.notDeepEqual(validateAgainstSchema(doc as never, GRAPH_JSON_SCHEMA as never), []);
  (big as { nameCount: unknown }).nameCount = 131;
  const lost = doc.edges.find((e) => e.kind === 'unresolved');
  assert.ok(lost);
  (lost as { via: unknown }).via = 'telepathy';
  assert.notDeepEqual(validateAgainstSchema(doc as never, GRAPH_JSON_SCHEMA as never), []);
});

test('the HTML report embeds the same document and the script that renders its package and unresolved edges', async () => {
  const doc = await build();
  const html = renderReport(doc);
  const data = embedded(html, 'graph-data') as { graph: GraphDocument };
  assert.deepEqual(data.graph, JSON.parse(JSON.stringify(doc)), 'the report data is exactly the exported document');
  // The inspector must actually list them (a regression guard: they were filtered out and never shown).
  // The call sites, not the definitions: `function listPackages(` alone would still match after the inspector stopped using it.
  for (const call of ['side.appendChild(listPackages(pkgs))', 'side.appendChild(listUnresolved(lost))', 'text: describePackageEdge(e)', 'text: describeUnresolvedEdge(e)', 'text: unresolvedSpecifier(e)']) assert.ok(CLIENT_SCRIPT.includes(call), `the report script no longer calls ${call}`);
  assert.ok(CLIENT_SCRIPT.includes(EDGE_TEXT_SCRIPT), 'the tested helpers are the ones the report ships');
  assert.doesNotMatch(CLIENT_SCRIPT, /`|\$\{/, 'plain strings only, after interpolation');
  assert.doesNotThrow(() => new vm.Script(CLIENT_SCRIPT));
});

test('the text the report shows for those edges, produced by the shipped helpers on the real edges', async () => {
  const doc = JSON.parse(JSON.stringify(await build())) as GraphDocument;
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(`${EDGE_TEXT_SCRIPT}; this.pkg = describePackageEdge; this.lost = describeUnresolvedEdge; this.spec = unresolvedSpecifier;`, sandbox);
  const pkg = sandbox.pkg as (e: GraphEdge) => string;
  const lost = sandbox.lost as (e: GraphEdge) => string;
  const spec = sandbox.spec as (e: GraphEdge) => string;

  const big = pkg(edge(doc, 'external', 'ext:big-lib'));
  assert.match(big, /and 119 more \(131 names in all\)/, 'the cut list states the exact remainder');
  assert.match(big, /^import: big1, /);
  assert.equal(pkg(edge(doc, 'external', 'ext:lodash')), 'import: chunk, debounce, default');
  assert.equal(pkg(edge(doc, 'external', 'ext:zod')), 'import: *');

  assert.equal(spec(edge(doc, 'unresolved', '::./missing-load')), './missing-load');
  assert.equal(lost(edge(doc, 'unresolved', '::./missing-load')), 'import, load time, line 5, not-found');
  assert.equal(lost(edge(doc, 'unresolved', '::./missing-type')), 'type-import, not at load time, line 4, not-found');
  assert.equal(lost(edge(doc, 'unresolved', '::./missing-lazy')), 'dynamic, not at load time, line 7, not-found');
});

test('edge text helpers cope with older documents and odd input (no via, no runtime, no names, a specifier containing "::")', () => {
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(`${EDGE_TEXT_SCRIPT}; this.pkg = describePackageEdge; this.lost = describeUnresolvedEdge; this.spec = unresolvedSpecifier;`, sandbox);
  const pkg = sandbox.pkg as (e: unknown) => string;
  const lost = sandbox.lost as (e: unknown) => string;
  const spec = sandbox.spec as (e: unknown) => string;
  assert.equal(pkg({ names: [] , nameCount: 0 }), 'import, no names (side-effect import)');
  assert.equal(pkg({ via: 'dynamic', runtime: false }), 'dynamic, not at load time, no names (side-effect import)');
  assert.equal(pkg({ via: 'require', runtime: true, names: ['a'] }), 'require: a', 'a 1.1.0 edge without nameCount falls back to the list');
  assert.equal(lost({ target: 'unresolved:a.ts::x', lines: [] }), 'import', 'a 1.1.0 unresolved edge has no via or runtime');
  assert.equal(spec({ target: 'unresolved:src/a.ts::virtual::thing' }), 'thing', 'the specifier follows the last separator');
  assert.equal(spec({ target: 'unresolved:nothing' }), 'unresolved:nothing');
});
