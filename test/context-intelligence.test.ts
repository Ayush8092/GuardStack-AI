import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/core/ast/analysis.js';
import type { FileInfo, ImportRef, Sym } from '../src/core/ast/types.js';
import { ruleSentences } from '../src/core/ast/util.js';
import { describeAccount, makeAccount } from '../src/core/context/account.js';
import { DuplicateTracker, describeBarrel, rulesOf, suppressDuplicates, type Entry } from '../src/core/context/compress.js';
import { selectDependencies } from '../src/core/context/deps.js';
import { ambiguityOf, missingIdentifiers, retrieveRanked } from '../src/core/context/ranking.js';
import { buildPlan, observedConventions, renderPlanSections } from '../src/core/context/refine-sections.js';
import { buildUsageIndex, type Resolve } from '../src/core/context/usage.js';
import { buildContext } from '../src/core/prompt/compressor.js';
import { renderFind } from '../src/core/prompt/find.js';
import { retrieve } from '../src/core/prompt/relevance.js';
import type { Project } from '../src/core/ast/indexer.js';
import { estimateTokens } from '../src/utils/tokens.js';

// These tests build the index by hand, so they need neither a parser nor a database: they exercise the ranking, dependency
// selection, compression and token accounting exactly as the tools use them.

const imp = (source: string, ...names: string[]): ImportRef => ({ source, names, line: 1, kind: 'import', typeOnly: false });
const sym = (name: string, signature: string, extra: Partial<Sym> = {}): Sym => ({ name, kind: 'function', line: 1, signature, exportName: name, ...extra });
const file = (path: string, symbols: Sym[], imports: ImportRef[] = [], bytes = 800): FileInfo => ({
  path, lang: 'typescript', bytes, lines: 20, symbols, imports, reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false,
});

// A resolver for './x' and '../dir/x' style specifiers over a fixed file list.
function resolverFor(files: FileInfo[]): Resolve {
  const paths = new Set(files.map((f) => f.path));
  return (from, i) => {
    const parts = from.path.split('/').slice(0, -1);
    for (const seg of i.source.split('/')) {
      if (seg === '..') parts.pop();
      else if (seg !== '.') parts.push(seg);
    }
    const base = parts.join('/');
    const hit = [`${base}.ts`, `${base}/index.ts`].find((p) => paths.has(p));
    return { targets: hit ? [{ file: hit, names: i.names }] : [] };
  };
}

function setup(files: FileInfo[]) {
  const { graph } = analyze(files, {});
  const usage = buildUsageIndex(files, resolverFor(files));
  const project = { root: '/x', files, tsconfigs: [], packages: [], foreignExtensions: [], knownPaths: files.map((f) => f.path), eligible: files.length, truncated: false, skipped: [], configProblems: [], parseIssues: [], unindexed: 0, complete: true } as unknown as Project;
  return { graph, usage, project };
}

const dateProject = (): FileInfo[] => [
  file('src/utils/date.ts', [
    sym('formatDate', 'function formatDate(d: Date, o: Options): string', {
      doc: 'Formats a date for display.', notes: ['Must never be called with unsanitized input.'], calls: ['padTwo'], free: ['padTwo'], bodyHash: 'same',
    }),
    sym('padTwo', 'function padTwo(n: number): string', { exportName: undefined }),
  ], [imp('../types', 'Options')]),
  file('src/types.ts', [sym('Options', 'interface Options { locale, utc }', { kind: 'interface' })]),
  file('src/legacy/dates.ts', [sym('formatDate', 'function formatDate(d: Date, o: Options): string', { doc: 'Formats a date for display.', notes: ['Must never be called with unsanitized input.'], bodyHash: 'same' })]),
  file('src/main.ts', [sym('main', 'function main()', { calls: ['formatDate'], free: ['formatDate'] })], [imp('./utils/date', 'formatDate')]),
  file('src/other.ts', [sym('chargeCustomer', 'function chargeCustomer(id: string): void'), sym('refund', 'function refund(id: string): void')]),
];

// ---- Comment preservation ----------------------------------------------------------------------------------------------------

test('a rule on the second line of a doc comment is kept as a note, and ordinary sentences are not', () => {
  const notes = ruleSentences('/**\n * Builds the query.\n * Must never be called with unsanitized input.\n * Pretty output is nice.\n * Throws when the table name is empty.\n */');
  assert.deepEqual(notes, ['Must never be called with unsanitized input.', 'Throws when the table name is empty.']);
  assert.equal(ruleSentences('Adds two numbers.'), undefined);
  assert.equal(ruleSentences('x '.repeat(10) + 'never ' + 'a'.repeat(300))?.[0].length, 200, 'a note is capped at 200 characters');
  assert.equal(ruleSentences(Array.from({ length: 9 }, (_, i) => `Rule ${i} must hold.`).join(' '))?.length, 4, 'at most four notes');
});

test('rulesOf adds the doc comment when it is itself a rule, once', () => {
  assert.deepEqual(rulesOf({ doc: 'Never log the token.', notes: ['Never log the token.'] }), ['Never log the token.']);
  assert.deepEqual(rulesOf({ doc: 'Adds numbers.', notes: [] }), []);
  assert.deepEqual(rulesOf({ doc: 'Do not call twice.', notes: [] }), ['Do not call twice.']);
});

// ---- Ranking ------------------------------------------------------------------------------------------------------------------

test('usage re-ranks inside a strength tier, with a stated reason, and never lifts a weak match over a strong one', () => {
  const files = [
    file('src/a/fmt.ts', [sym('formatLabel', 'function formatLabel(s: string): string')]),
    file('src/b/fmt.ts', [sym('formatLabel', 'function formatLabel(s: string): string')]),
    file('src/c/use1.ts', [sym('u1', 'function u1()', { calls: ['formatLabel'], free: ['formatLabel'] })], [imp('../b/fmt', 'formatLabel')]),
    file('src/c/use2.ts', [sym('u2', 'function u2()', { calls: ['formatLabel'], free: ['formatLabel'] })], [imp('../b/fmt', 'formatLabel')]),
  ];
  const { graph, usage } = setup(files);
  const result = retrieveRanked(files, graph, usage, 'format a label', 8);
  assert.equal(result.symbols[0].file.path, 'src/b/fmt.ts', 'the copy that is actually used comes first');
  assert.ok(result.symbols[0].signals.some((s) => /used by 2 other files/.test(s)));
  assert.ok(result.symbols[0].reasons.some((s) => /used by 2/.test(s)), 'signals are part of the reasons');
  const strengths = result.symbols.map((s) => s.strength);
  assert.deepEqual(strengths, [...strengths].sort((a, b) => (a === b ? 0 : a === 'strong' ? -1 : 1)), 'strong before weak');
  assert.ok(result.symbols[0].finalScore <= result.symbols[0].baseScore * 1.2 + 1e-9, 'the adjustment is capped at 20%');
});

test('a request that matches nothing returns no candidates and is not confident', () => {
  const files = dateProject();
  const { graph, usage } = setup(files);
  const result = retrieveRanked(files, graph, usage, 'quantum entanglement scheduler');
  assert.equal(result.confident, false);
  assert.deepEqual(result.symbols, []);
  assert.equal(result.status, 'none');
});

test('ambiguous matches are reported and missing identifiers are reported as missing', () => {
  const files = [
    file('src/a/fmt.ts', [sym('formatLabel', 'function formatLabel(s: string): string')]),
    file('src/b/fmt.ts', [sym('formatLabel', 'function formatLabel(s: string): string')]),
  ];
  const { graph, usage } = setup(files);
  const result = retrieveRanked(files, graph, usage, 'format a label');
  assert.equal(ambiguityOf(result.symbols).ambiguous, true);
  assert.equal(ambiguityOf(result.symbols.slice(0, 1)).ambiguous, false);

  const query = retrieve(files, graph, 'call `getUserById` and formatLabel').query;
  assert.deepEqual(missingIdentifiers(files, query), ['getUserById']);
});

// ---- Dependency-aware selection -----------------------------------------------------------------------------------------------

test('types in the signature, helpers and callers are selected; a type that is not in the index is reported, not invented', () => {
  const files = dateProject();
  const { graph, usage } = setup(files);
  const root = retrieveRanked(files, graph, usage, 'format the date for display').symbols[0];
  const deps = selectDependencies([root], files, usage, graph, { budgetTokens: 2000 });
  assert.deepEqual(deps.dependencies.map((d) => `${d.kind}:${d.name}`).sort(), ['helper:padTwo', 'type:Options']);
  assert.equal(deps.dependencies.find((d) => d.name === 'Options')?.file, 'src/types.ts');
  assert.deepEqual(deps.callers.map((c) => c.file), ['src/main.ts']);

  const external = [file('src/x.ts', [sym('run', 'function run(c: ZodThing): void')], [imp('zod', 'ZodThing')])];
  const ctx = setup(external);
  const hit = retrieveRanked(external, ctx.graph, ctx.usage, 'use `run`').symbols[0];
  const sel = selectDependencies([hit], external, ctx.usage, ctx.graph, { budgetTokens: 500 });
  assert.deepEqual(sel.dependencies, []);
  assert.deepEqual(sel.unresolved.map((u) => [u.name, u.reason]), [['ZodThing', 'external-package']]);
});

test('a dependency cycle never repeats context, and the depth and token budgets are enforced and counted', () => {
  const files = [
    file('src/run.ts', [sym('runTask', 'function runTask(): void', { calls: ['stepA'], free: ['stepA'] }), sym('stepA', 'function stepA(): void', { exportName: undefined, calls: ['stepB', 'runTask'], free: ['stepB', 'runTask'] }), sym('stepB', 'function stepB(): void', { exportName: undefined, calls: ['stepC', 'stepA'], free: ['stepC', 'stepA'] }), sym('stepC', 'function stepC(): void', { exportName: undefined })]),
  ];
  const { graph, usage } = setup(files);
  const root = retrieveRanked(files, graph, usage, 'run task').symbols.find((s) => s.sym.name === 'runTask')!;
  const full = selectDependencies([root], files, usage, graph, { budgetTokens: 5000, depth: 5 });
  const names = full.dependencies.map((d) => d.name);
  assert.deepEqual([...names].sort(), ['stepA', 'stepB', 'stepC']);
  assert.equal(new Set(names).size, names.length, 'each symbol appears once');
  assert.ok(full.omitted.alreadyIncluded > 0, 'the references that closed the cycle were skipped and counted');

  const shallow = selectDependencies([root], files, usage, graph, { budgetTokens: 5000, depth: 1 });
  assert.deepEqual(shallow.dependencies.map((d) => d.name), ['stepA']);
  assert.ok(shallow.omitted.depthLimit > 0);

  const tight = selectDependencies([root], files, usage, graph, { budgetTokens: 1, depth: 5 });
  assert.deepEqual(tight.dependencies, []);
  assert.ok(tight.omitted.overBudget > 0);
});

// ---- Duplicate suppression and compression -----------------------------------------------------------------------------------

const entry = (over: Partial<Entry>): Entry => ({ key: 'a::f', file: 'a.ts', name: 'f', line: 1, kind: 'function', signature: 'function f()', exported: true, role: 'export', notes: [], order: 0, ...over });

test('identical bodies are listed once and the other places are named; a copy with a different rule is kept', () => {
  const a = entry({ key: 'a::f', file: 'a.ts', bodyHash: 'h', order: 0 });
  const b = entry({ key: 'b::f', file: 'b.ts', bodyHash: 'h', order: 1 });
  const c = entry({ key: 'c::f', file: 'c.ts', bodyHash: 'h', order: 2, notes: ['Never call this in a transaction.'] });
  const result = suppressDuplicates([b, a, c]);
  assert.deepEqual(result.kept.map((e) => e.file).sort(), ['a.ts', 'c.ts']);
  assert.deepEqual(result.suppressed.map((e) => e.file), ['b.ts']);
  assert.deepEqual(result.alsoIn.get('a::f')?.map((d) => [d.file, d.match]), [['b.ts', 'identical-body']]);

  const shape = suppressDuplicates([entry({ key: 'x', file: 'x.ts', structHash: 's' }), entry({ key: 'y', file: 'y.ts', structHash: 's', order: 1 }), entry({ key: 'z', file: 'z.ts', name: 'g', structHash: 's', order: 2 })]);
  assert.deepEqual(shape.suppressed.map((e) => e.file), ['y.ts'], 'same name and shape is suppressed');
  assert.ok(shape.similar.has('z'), 'a different name with the same shape is only pointed at');
  assert.ok(shape.kept.some((e) => e.file === 'z.ts'));

  const tracker = new DuplicateTracker();
  assert.equal(tracker.isDuplicate(a), false);
  assert.equal(tracker.isDuplicate(a), false, 'the same symbol offered twice is not its own duplicate');
});

test('a module made only of re-exports collapses to one line', () => {
  const barrel = { ...file('src/index.ts', []), reexports: [{ source: './a', imported: 'x', exported: 'x' }, { source: './b', imported: '*', exported: '*' }] };
  assert.equal(describeBarrel(barrel), 're-exports ./a (x), ./b (*)');
  assert.equal(describeBarrel(file('src/c.ts', [sym('f', 'function f()')])), undefined);
});

test('the map lists the best match first with its reasons, rules, dependencies and callers, and says what it left out', () => {
  const files = dateProject();
  const { graph, project } = setup(files);
  const built = buildContext(project, graph, { query: 'format the date for display', budgetTokens: 4000 });
  const lines = built.text.split('\n');
  assert.ok(lines.some((l) => l.startsWith('## Best matches')));
  assert.ok(built.text.indexOf('src/utils/date.ts') < built.text.indexOf('src/other.ts'));
  assert.match(built.text, /rule: Must never be called with unsanitized input\./);
  assert.match(built.text, /why: .*format/);
  assert.match(built.text, /type src\/types\.ts:1/);
  assert.match(built.text, /helper src\/utils\/date\.ts:1/);
  assert.match(built.text, /## Callers/);
  assert.match(built.text, /same code also in: src\/legacy\/dates\.ts:1 \(identical body\)/);
  assert.equal((built.text.match(/function formatDate\(/g) ?? []).length, 1, 'the duplicate implementation is not listed again');
  assert.match(built.text, /src\/other\.ts: chargeCustomer, refund/, 'unrelated exports are names only');

  const r = built.report;
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.compression.sourceFilesModified, 0);
  assert.equal(r.compression.duplicatesSuppressed[0].suppressed.length, 1);
  assert.equal(r.compression.exportsTrimmedToNames, 2);
  assert.equal(r.selected[0].name, 'formatDate');
  assert.deepEqual(r.selected[0].rules, ['Must never be called with unsanitized input.']);
  assert.equal(r.index.complete, true);
});

test('a rule is never dropped by compression, even under a very small budget', () => {
  const files = dateProject();
  const { graph, project } = setup(files);
  const built = buildContext(project, graph, { query: 'format the date for display', budgetTokens: 500 });
  assert.match(built.text, /Must never be called with unsanitized input\./);
  assert.match(built.text, /formatDate/);
});

test('with no query the map keeps its old shape, signatures are not trimmed, and a tiny budget leaves files out and says so', () => {
  const files = dateProject();
  const { graph, project } = setup(files);
  const plain = buildContext(project, graph, { budgetTokens: 4000 });
  assert.equal(plain.report.status, 'no-query');
  assert.equal(plain.report.compression.exportsTrimmedToNames, 0);
  assert.match(plain.text, /src\/other\.ts\n {2}function chargeCustomer/);
  const tiny = buildContext(project, graph, { budgetTokens: 30 });
  assert.match(tiny.text, /left out/);
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.report.omissions.filesOmittedForBudget > 0);
  assert.ok(tiny.report.tokens.omittedTokens > 0);
});

test('no confident match is stated in the map and nothing is invented', () => {
  const files = dateProject();
  const { graph, project } = setup(files);
  const built = buildContext(project, graph, { query: 'quantum entanglement scheduler', budgetTokens: 4000 });
  assert.match(built.text, /## No confident match/);
  assert.equal(built.report.confident, false);
  assert.deepEqual(built.report.selected, []);
});

test('a partial index is reported in the structured result', () => {
  const files = dateProject();
  const { graph, project } = setup(files);
  const partial = { ...project, complete: false, unindexed: 40, eligible: 45, stopped: 'time-limit' } as unknown as Project;
  const built = buildContext(partial, graph, { query: 'format date', budgetTokens: 4000 });
  assert.equal(built.report.index.complete, false);
  assert.equal(built.report.index.unindexedFiles, 40);
  assert.equal(built.report.index.stoppedBecause, 'time-limit');
  assert.ok(built.report.warnings.some((w) => /partial/.test(w)));
});

// ---- Token account ------------------------------------------------------------------------------------------------------------

test('the token account adds up, is labelled an estimate and never claims a negative saving', () => {
  const files = dateProject();
  const { graph, project } = setup(files);
  const { tokens } = buildContext(project, graph, { query: 'format the date for display', budgetTokens: 4000 }).report;
  assert.equal(tokens.estimate, true);
  assert.equal(tokens.tokenizer, null);
  assert.equal(tokens.selectedTokens, tokens.compressedTokens + tokens.duplicateTokensRemoved + tokens.trimmedTokens);
  assert.ok(tokens.duplicateTokensRemoved > 0 && tokens.trimmedTokens > 0);
  assert.equal(tokens.savedTokens, Math.max(0, tokens.originalTokens - tokens.finalTokens));
  assert.equal(tokens.budgetUtilizationPercent, Math.round((tokens.compressedTokens / 4000) * 100));
  assert.ok(tokens.scopeTokens >= tokens.originalTokens);

  const worse = makeAccount({ originalTokens: 50, scopeTokens: 50, compressedTokens: 100, duplicateTokensRemoved: 0, trimmedTokens: 0, omittedTokens: 0, finalTokens: 100, budgetTokens: 80 });
  assert.equal(worse.savedTokens, 0);
  assert.equal(worse.overBudget, true);
  assert.match(describeAccount(worse), /no saving/);
  assert.match(describeAccount(worse), /Estimated, not provider usage/);
  assert.match(describeAccount(tokens), /\d+% fewer/);
});

// ---- Very large repositories --------------------------------------------------------------------------------------------------

test('a very large index stays within the budget and finishes quickly', () => {
  const files: FileInfo[] = [];
  for (let i = 0; i < 4000; i++) {
    files.push(file(`src/m${i % 40}/f${i}.ts`, [sym(`helper${i}`, `function helper${i}(a: string): string`, { bodyHash: i % 7 === 0 ? 'dup' : undefined }), sym(`other${i}`, `function other${i}(): void`)], i > 0 ? [imp(`../m${(i - 1) % 40}/f${i - 1}`, `helper${i - 1}`)] : []));
  }
  files.push(file('src/date/format.ts', [sym('formatDate', 'function formatDate(d: Date): string', { doc: 'Formats a date.' })]));
  const { graph, project } = setup(files);
  const started = Date.now();
  const built = buildContext(project, graph, { query: 'format a date', budgetTokens: 1500 });
  assert.ok(Date.now() - started < 15_000, 'finished in reasonable time');
  assert.ok(built.sentTokens <= 1500, `sent ${built.sentTokens}`);
  assert.equal(built.report.selected[0].name, 'formatDate');
  assert.ok(built.report.omissions.filesOmittedForBudget > 0);
});

// ---- Refined prompt sections --------------------------------------------------------------------------------------------------

test('the refinement plan is built only from the index: nothing is named that was not indexed', () => {
  const files = dateProject();
  files[0].imports.push(imp('zod', 'z'));
  const { graph, usage } = setup(files);
  const retrieval = retrieveRanked(files, graph, usage, 'format the date for display and call `renderInvoicePdf`');
  const plan = buildPlan(files, graph, usage, retrieval);
  const text = renderPlanSections(plan, { partialIndex: false, criteria: 0 }).join('\n');

  assert.deepEqual(plan.filesLikelyToChange.map((f) => f.path), ['src/utils/date.ts', 'src/legacy/dates.ts'], 'both copies of the matched function are listed');
  assert.deepEqual(plan.packages.map((p) => p.name), ['zod']);
  assert.deepEqual(plan.types.map((t) => t.name), ['Options']);
  assert.deepEqual(plan.notFound, ['renderInvoicePdf']);
  assert.match(text, /## Not found in the index[\s\S]*renderInvoicePdf is named in the request but no indexed symbol has that name/);
  assert.match(text, /rule from formatDate \(src\/utils\/date\.ts\): Must never be called with unsanitized input\./);
  assert.match(text, /No indexed test imports src\/utils\/date\.ts/);
  assert.match(text, /states no explicit acceptance criteria/);
  for (const heading of ['Existing types and contracts to reuse', 'Files likely to need changes', 'Dependencies already in use', 'Architectural constraints', 'Implementation requirements', 'Avoid duplicate functionality', 'Testing and acceptance']) {
    assert.ok(text.includes(`## ${heading}`), heading);
  }
  // Every function name that appears in an entry exists in the index.
  const indexed = new Set(files.flatMap((f) => f.symbols.map((s) => s.name)));
  for (const item of [...plan.reuse, ...plan.possible]) assert.ok(indexed.has(item.name));
});

test('a vague request produces no invented files, and says so', () => {
  const files = dateProject();
  const { graph, usage } = setup(files);
  const plan = buildPlan(files, graph, usage, retrieveRanked(files, graph, usage, 'make it better'));
  assert.deepEqual(plan.reuse, []);
  assert.deepEqual(plan.filesLikelyToChange, []);
  const text = renderPlanSections(plan, { partialIndex: true, criteria: 2 }).join('\n');
  assert.match(text, /No existing file was identified with confidence/);
  assert.match(text, /Check every acceptance criterion/);
});

test('conventions are only stated with counts, and need at least three source files', () => {
  assert.deepEqual(observedConventions(dateProject().slice(0, 2)), []);
  const many = ['a-b', 'c-d', 'e-f', 'g-h'].map((n) => file(`src/${n}.ts`, [sym(`${n.replace('-', '')}Fn`, 'function f()')]));
  const conventions = observedConventions([...many, file('test/a.test.ts', [])]);
  assert.ok(conventions.some((c) => /kebab-case \(4 of 4/.test(c)));
  assert.ok(conventions.some((c) => /1 test file exist; 1 in test\//.test(c) || /1 test file/.test(c)));
});

test('find output names callers, rules and the types a candidate needs', () => {
  const files = dateProject();
  const { graph, usage } = setup(files);
  const retrieval = retrieveRanked(files, graph, usage, 'format the date for display');
  assert.ok(retrieval.symbols[0].callers.some((c) => c.file === 'src/main.ts'));
  const text = renderFind({
    schemaVersion: 1, query: 'q', confident: true, status: 'strong', omitted: 0, related: [], ambiguity: { ambiguous: false, between: [] }, notFound: [], warnings: [],
    index: { complete: true, indexedFiles: 5, eligibleFiles: 5, unindexedFiles: 0, filesWithParseProblems: 0 },
    candidates: [{ name: 'formatDate', file: 'src/utils/date.ts', line: 1, signature: 'function formatDate()', exported: true, strength: 'strong', matchedIn: ['name'], score: 5, reasons: ['x'], rules: ['Never log it.'], callerCount: 1, callers: [{ file: 'src/main.ts', symbols: [] }], dependsOn: [{ kind: 'type', name: 'Options', file: 'src/types.ts', line: 1, signature: 'interface Options' }] }],
  });
  assert.match(text, /rule: Never log it\./);
  assert.match(text, /used by: src\/main\.ts/);
  assert.match(text, /needs: type Options \(src\/types\.ts:1\)/);
  assert.ok(estimateTokens(text) > 0);
});
