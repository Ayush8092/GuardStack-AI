import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { parseCachedInfo } from '../src/core/ast/cached-info.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { compareParameters, sketchSimilarity } from '../src/core/ast/similarity.js';
import { closeDb, openDb } from '../src/db/client.js';
import { CACHE_VERSION } from '../src/db/schema.js';
import { parseConfig } from '../src/utils/config.js';
import { duplicateFixtures, type DuplicateFixture } from './fixtures/duplicates.js';
import { cleanup, context, workspace, privateStateHome , write } from './helpers.js';

after(cleanup);

const FAMILY: Record<string, keyof DuplicateFixture['expected']> = {
  'duplicate-body': 'exact',
  'similar-structure': 'structural',
  'near-duplicate': 'near',
  'redundant-wrapper': 'wrapper',
};
const KINDS = ['exact', 'structural', 'near', 'wrapper'] as const;

async function run(files: Record<string, string>, config: Record<string, unknown> = {}): Promise<Finding[]> {
  const ctx = context(workspace(files), config);
  return analyzeProject(await indexProject(ctx), ctx.config).findings;
}
const family = (findings: Finding[]): Finding[] => findings.filter((f) => f.rule in FAMILY);
const find = (findings: Finding[], rule: string, needle: string): Finding => {
  const hit = findings.find((f) => f.rule === rule && f.key.includes(needle));
  assert.ok(hit, `${rule} finding for ${needle} in ${JSON.stringify(findings.map((f) => f.key))}`);
  return hit;
};

test('precision and recall per detection type on labelled positive and negative fixtures', async () => {
  const score = new Map(KINDS.map((k) => [k, { tp: 0, fp: [] as string[], fn: [] as string[] }]));
  for (const fixture of duplicateFixtures) {
    const reported = family(await run(fixture.files, fixture.config)).map((f) => ({ kind: FAMILY[f.rule] as (typeof KINDS)[number], key: f.key }));
    for (const kind of KINDS) {
      const row = score.get(kind)!;
      const expected = new Set(fixture.expected[kind] ?? []);
      const got = new Set(reported.filter((r) => r.kind === kind).map((r) => r.key));
      for (const key of got) (expected.has(key) ? (row.tp++, 0) : row.fp.push(`${fixture.name}: ${key}`));
      for (const key of expected) if (!got.has(key)) row.fn.push(`${fixture.name}: ${key}`);
    }
  }
  const lines = KINDS.map((k) => {
    const r = score.get(k)!;
    const precision = r.tp / (r.tp + r.fp.length || 1);
    const recall = r.tp / (r.tp + r.fn.length || 1);
    return `${k.padEnd(11)} tp=${r.tp} fp=${r.fp.length} fn=${r.fn.length} precision=${precision.toFixed(2)} recall=${recall.toFixed(2)}`;
  });
  console.log(`\nDuplicate-family accuracy (${duplicateFixtures.length} fixtures)\n${lines.join('\n')}\n`);
  for (const k of KINDS) {
    const r = score.get(k)!;
    assert.deepEqual(r.fp, [], `${k} false positives`);
    assert.deepEqual(r.fn, [], `${k} false negatives`);
    assert.ok(r.tp > 0, `${k} has at least one true positive in the fixtures`);
  }
});

test('near-duplicates are never presented as confirmed: low confidence, low severity, score, locations, differences and explanation', async () => {
  const f = duplicateFixtures.find((x) => x.name.startsWith('near: same skeleton'))!;
  const finding = find(await run(f.files), 'near-duplicate', 'summarizeOrders');
  assert.equal(finding.confidence, 'low');
  assert.equal(finding.severity, 'low');
  assert.equal(finding.method, 'token-similarity');
  assert.match(finding.message, /not a confirmed duplicate/);
  assert.match(finding.message, /similarity 0\.\d\d/);
  assert.match(finding.message, /src\/a\.ts:\d+/);
  assert.match(finding.message, /src\/b\.ts:\d+/);
  const d = finding.duplicate!;
  assert.equal(d.detection, 'near');
  assert.equal(d.confidence, 'low');
  assert.ok(d.similarity >= 0.82 && d.similarity < 1, String(d.similarity));
  assert.ok(['token-overlap-exact', 'token-overlap-estimated'].includes(d.similarityMethod));
  assert.equal(d.locations.length, 2);
  assert.ok(d.locations.every((l) => l.file && l.line > 0 && l.name));
  assert.equal(d.comparisons.length, 1);
  assert.ok(d.comparisons[0].parameters.reference.length === 1 && d.comparisons[0].parameters.other.length === 1);
  assert.ok(d.reuse, 'a function to reuse is named');
  assert.ok(finding.evidence.some((e) => e.startsWith('difference:')), 'meaningful differences are listed');
  assert.ok(d.caveats.some((c) => /similar is not equivalent/.test(c)));
  // The differing property and the differing names are reported, local renames are not.
  assert.ok(finding.evidence.some((e) => /names used only in the (first|second): .*paid|calls|size/.test(e) || /size:/.test(e)));
});

test('exact and structural findings carry structured evidence and a reuse suggestion', async () => {
  const findings = await run({
    'src/utils/orders.ts': duplicateFixtures[0].files['src/a.ts'].replace('totalA', 'total'),
    'src/feature/copy.ts': duplicateFixtures[0].files['src/b.ts'].replace('totalB', 'localTotal'),
    'src/main.ts': "import { total } from './utils/orders';\nimport { localTotal } from './feature/copy';\nconsole.log(total([1]), localTotal([1]));\n",
  });
  const exact = find(findings, 'duplicate-body', 'localTotal');
  const d = exact.duplicate!;
  assert.equal(d.detection, 'exact');
  assert.equal(d.similarity, 1);
  assert.equal(d.similarityMethod, 'identical-text');
  assert.equal(d.locations.length, 2);
  assert.equal(d.reuse!.location.name, 'total', 'the exported, imported, shared-directory copy is the one to keep');
  assert.ok(d.reuse!.reasons.includes('imported by other files'));
  assert.match(exact.remediation, /Keep total/);
  assert.equal(d.comparisons[0].parameters.verdict, 'identical');
  assert.ok(exact.evidence.some((e) => e.startsWith('suggested implementation to reuse')));

  const c = duplicateFixtures.find((x) => x.name.startsWith('structural: renamed'))!;
  const s = find(await run(c.files), 'similar-structure', 'totalC');
  assert.equal(s.duplicate!.detection, 'structural');
  assert.equal(s.confidence, 'medium');
  assert.equal(s.duplicate!.comparisons.some((x) => x.parameters.verdict === 'renamed'), true, 'renamed parameters are reported as renamed');
});

test('framework and UI conventions lower confidence instead of claiming a mistake', async () => {
  const f = duplicateFixtures.find((x) => x.name.startsWith('framework:'))!;
  const finding = find(await run(f.files), 'similar-structure', 'AdminCard');
  assert.equal(finding.confidence, 'low');
  assert.equal(finding.severity, 'low');
  assert.ok(finding.evidence.some((e) => /UI components/.test(e)));
});

test('redundant wrappers: confidence follows how much was resolved and whether the name is public', async () => {
  const conf = async (name: string, key: string): Promise<string> => find(await run(duplicateFixtures.find((x) => x.name.startsWith(name))!.files), 'redundant-wrapper', key).confidence;
  assert.equal(await conf('wrapper: private forwarder', 'calculate'), 'high');
  assert.equal(await conf('wrapper: arrow forwarder', 'merge'), 'medium');
  assert.equal(await conf('wrapper: exported alias', 'makeSlug'), 'low');
  assert.equal(await conf('wrapper: callee that cannot', 'parseConfig'), 'low');
  const unresolved = find(await run(duplicateFixtures.find((x) => x.name.startsWith('wrapper: callee that cannot'))!.files), 'redundant-wrapper', 'parseConfig');
  assert.match(unresolved.message, /^Possible redundant wrapper/);
  assert.equal(unresolved.duplicate!.detection, 'wrapper');
  assert.equal(unresolved.duplicate!.comparisons.length, 0, 'nothing was compared when the callee is unresolved');
});

test('adapters are never reported as redundant wrappers, one by one', async () => {
  const f = duplicateFixtures.find((x) => x.name.startsWith('negative: adapters'))!;
  const findings = await run(f.files);
  assert.deepEqual(findings.filter((x) => x.rule === 'redundant-wrapper').map((x) => x.key), []);
  const py = duplicateFixtures.find((x) => x.name.startsWith('negative: Python adapters'))!;
  assert.deepEqual((await run(py.files)).filter((x) => x.rule === 'redundant-wrapper'), []);
});

test('the same name twice in one file gets two identities, and the identity survives edits that move lines', async () => {
  const f = duplicateFixtures.find((x) => x.name.startsWith('exact: same-named'))!;
  const before = find(await run(f.files), 'duplicate-body', 'build#1');
  assert.equal(before.key, 'duplicate-body|pkg/a.py:build#1,pkg/b.py:make');
  const moved = await run({ ...f.files, 'pkg/a.py': `# a header comment\n# and another\n\n${f.files['pkg/a.py']}` });
  assert.equal(find(moved, 'duplicate-body', 'build#1').key, before.key, 'no line number in the key');
  assert.ok(!family(moved).some((x) => x.key.includes('pkg/a.py:build,')), 'the first build is not confused with the second');
});

test('a duplicated class is one finding, and data-holder classes with accessors only are not duplicates', async () => {
  const classes = duplicateFixtures.find((x) => x.name.startsWith('exact: two identical classes'))!;
  const keys = family(await run(classes.files)).map((x) => x.key);
  assert.deepEqual(keys, ['duplicate-body|src/a.ts:PriceA,src/b.ts:PriceB']);
  const accessors = duplicateFixtures.find((x) => x.name.startsWith('negative: trivial accessors'))!;
  assert.deepEqual(family(await run(accessors.files)), []);
});

test('near-duplicate is configurable: threshold, severity and off', async () => {
  const f = duplicateFixtures.find((x) => x.name.startsWith('near: same skeleton'))!;
  assert.equal(family(await run(f.files)).length, 1, 'on by default');
  assert.equal(family(await run(f.files, { nearDuplicateThreshold: 0.99 })).length, 0, 'a stricter threshold hides it');
  assert.equal(family(await run(f.files, { rules: { 'near-duplicate': 'off' } })).length, 0, 'the rule can be turned off');
  assert.equal(find(await run(f.files, { rules: { 'near-duplicate': 'medium' } }), 'near-duplicate', 'summarize').severity, 'medium');
  assert.equal(parseConfig({}).nearDuplicateThreshold, 0.82);
  assert.throws(() => parseConfig({ nearDuplicateThreshold: 0.2 }));
  assert.throws(() => parseConfig({ nearDuplicateThreshold: 1.5 }));
});

test('calibration: every labelled near pair scores above the threshold and every labelled non-pair below it', async () => {
  const scores: { name: string; score: number; want: boolean }[] = [];
  for (const fixture of duplicateFixtures) {
    const ctx = context(workspace(fixture.files), { nearDuplicateThreshold: 0.5 });
    const findings = analyzeProject(await indexProject(ctx), ctx.config).findings.filter((x) => x.rule === 'near-duplicate');
    const wanted = new Set(fixture.expected.near ?? []);
    for (const x of findings) scores.push({ name: x.key, score: x.duplicate!.similarity, want: wanted.has(x.key) });
  }
  const low = Math.min(...scores.filter((s) => s.want).map((s) => s.score));
  const high = Math.max(...scores.filter((s) => !s.want).map((s) => s.score));
  console.log(`near-duplicate calibration: lowest true pair ${low}, highest false pair ${high}, threshold 0.82`);
  assert.ok(high < 0.82 && low >= 0.82, `threshold 0.82 separates ${high} from ${low}`);
});

test('similarity math: exact for small sets, bounded for sketches, parameter verdicts', () => {
  assert.deepEqual(sketchSimilarity([1, 2, 3, 4], [3, 4, 5, 6]), { score: 2 / 6, estimated: false });
  assert.deepEqual(sketchSimilarity([1, 2], [1, 2]), { score: 1, estimated: false });
  assert.equal(sketchSimilarity([], []).score, 0);
  const big = Array.from({ length: 128 }, (_, i) => i * 2);
  const other = Array.from({ length: 128 }, (_, i) => i * 2 + (i % 4 === 0 ? 1 : 0));
  const r = sketchSimilarity(big, other);
  assert.equal(r.estimated, true);
  assert.ok(r.score > 0.5 && r.score < 1);
  assert.equal(compareParameters(['a:number'], ['b:number']).verdict, 'renamed');
  assert.equal(compareParameters(['a:number'], ['a:string']).verdict, 'types-differ');
  assert.equal(compareParameters(['a'], ['a', 'b']).verdict, 'count-differs');
  assert.equal(compareParameters(['a=:number'], ['a=:number']).verdict, 'identical');
  assert.equal(compareParameters(undefined, ['a']).verdict, 'unknown');
});

// ---- cache ----------------------------------------------------------------------------------------------------------------

test('new symbol facts survive the cache round trip and a second run reads them back unchanged', async () => {
  const f = duplicateFixtures.find((x) => x.name.startsWith('exact: two identical classes'))!;
  const ctx = context(workspace(f.files));
  const first = await indexProject(ctx);
  const info = first.files.find((x) => x.path === 'src/a.ts')!;
  const sym = info.symbols.find((s) => s.name === 'PriceA')!;
  assert.ok(sym.members && sym.members.length === 2 && sym.members[0].sketch && sym.members[0].params);
  const parsed = parseCachedInfo(JSON.stringify(info), 'src/a.ts');
  assert.deepEqual(parsed, info);
  const second = await indexProject(ctx);
  assert.deepEqual(second.files.find((x) => x.path === 'src/a.ts'), info, 'served from the cache with every fact');
  assert.deepEqual(analyzeProject(second, ctx.config).findings.map((x) => x.key), analyzeProject(first, ctx.config).findings.map((x) => x.key));
});

test('a file edit invalidates its cached facts', async () => {
  const f = duplicateFixtures[0];
  const root = workspace(f.files);
  const ctx = context(root);
  assert.ok(analyzeProject(await indexProject(ctx), ctx.config).findings.some((x) => x.rule === 'duplicate-body'));
  write(root, 'src/b.ts', f.files['src/b.ts'].replace('sum += item * 2;', 'sum += item * 9 + item;'));
  const after = analyzeProject(await indexProject(ctx), ctx.config).findings;
  assert.ok(!after.some((x) => x.rule === 'duplicate-body'), 'the edited copy is no longer identical');
});

test('cached results with malformed duplicate facts are rejected, not trusted', () => {
  const base = { path: 'a.ts', lang: 'typescript', bytes: 1, lines: 1, imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false };
  const sym = { name: 'f', kind: 'function', line: 1, signature: 'function f()' };
  const ok = (extra: Record<string, unknown>): boolean => parseCachedInfo(JSON.stringify({ ...base, symbols: [{ ...sym, ...extra }] }), 'a.ts') !== null;
  assert.equal(ok({}), true, 'a symbol without the new facts is still valid');
  assert.equal(ok({ params: ['a'], calls: ['x'], free: ['y'], tokens: 40, sketch: [1, 2, 3], jsx: true, forwards: { callee: 'g' } }), true);
  assert.equal(ok({ sketch: ['x'] }), false);
  assert.equal(ok({ sketch: [-1] }), false);
  assert.equal(ok({ sketch: Array.from({ length: 129 }, (_, i) => i) }), false);
  assert.equal(ok({ params: [1] }), false);
  assert.equal(ok({ tokens: 'many' }), false);
  assert.equal(ok({ jsx: false }), false);
  assert.equal(ok({ forwards: { callee: 3 } }), false);
  assert.equal(ok({ members: [{ name: 'm', line: 1, sketch: ['x'] }] }), false);
  assert.equal(ok({ members: [{ name: 'm', line: 1, params: [] }] }), true);
  assert.equal(ok({ members: 'nope' }), false);
});

test('a version 7 cache is rebuilt once (and lands on the current version): file rows dropped, usage kept, version raised, and the rebuild is idempotent', async () => {
  const home = privateStateHome('guardian-dup-home-');
  const saved = process.env.GUARDIAN_STATE_HOME;
  process.env.GUARDIAN_STATE_HOME = home;
  try {
    assert.equal(CACHE_VERSION, 14);
    const root = workspace({ 'a.ts': 'export const a = 1;\n' });
    fs.mkdirSync(path.join(root, '.guardian'), { mode: 0o700 });
    const raw = new Database(path.join(root, '.guardian', 'cache.db'));
    raw.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, info TEXT NOT NULL);
      CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tool TEXT NOT NULL, raw_tokens INTEGER NOT NULL, sent_tokens INTEGER NOT NULL);
      CREATE TABLE usage_archive (id INTEGER PRIMARY KEY, calls INTEGER NOT NULL, raw_tokens INTEGER NOT NULL, sent_tokens INTEGER NOT NULL)`);
    raw.prepare('INSERT INTO files VALUES (?, ?, 1, 1, ?)').run('a.ts', 'h', '{"old":"shape"}');
    raw.prepare('INSERT INTO usage (at, tool, raw_tokens, sent_tokens) VALUES (1, ?, 100, 40)').run('optimize_prompt');
    raw.pragma('user_version = 7');
    raw.close();

    const db = openDb(root);
    assert.equal(db.pragma('user_version', { simple: true }), CACHE_VERSION);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n, 0, 'old-shape rows are gone');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM usage').get() as { n: number }).n, 1, 'statistics survive');
    closeDb(db);

    const again = openDb(root);
    assert.equal(again.pragma('user_version', { simple: true }), CACHE_VERSION);
    assert.equal((again.prepare('SELECT COUNT(*) AS n FROM usage').get() as { n: number }).n, 1);
    closeDb(again);
  } finally {
    if (saved === undefined) delete process.env.GUARDIAN_STATE_HOME;
    else process.env.GUARDIAN_STATE_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
