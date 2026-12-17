import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDuplicates, MAX_ORIGINS_PER_NAME, MAX_ORIGIN_NAMES, type DuplicateDraft } from '../src/core/ast/duplicates.js';
import type { FileInfo, ImportRef, Sym } from '../src/core/ast/types.js';
import { parseCachedInfo } from '../src/core/ast/cached-info.js';

// The duplicate rules work from the facts stored on symbols, so they can be exercised on hand-built file results without parsing any
// source. These tests are about what the rules do with those facts; what the extractors record from real source is covered by
// test/m1-comment-duplicates.test.ts, which needs the Tree-sitter grammars.

const fn = (name: string, extra: Partial<Sym> = {}): Sym => ({ name, kind: 'function', line: 1, signature: `function ${name}(p)`, bodyHash: 'aaaaaaaaaaaa', params: ['p'], free: ['load'], tokens: 30, ...extra });
const file = (path: string, symbols: Sym[], imports: ImportRef[] = []): FileInfo => ({ path, lang: 'typescript', bytes: 1, lines: 1, symbols, imports, reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false });
const imp = (source: string, local = 'load', imported = local, extra: Partial<ImportRef> = {}): ImportRef => ({ source, names: [imported], line: 1, kind: 'import', typeOnly: false, bindings: [{ local, imported }], ...extra });

// `targets` maps `<importing file>|<specifier>` to the indexed files the import resolves to; anything else is a package or unresolved.
const run = (files: FileInfo[], targets: Record<string, string[]> = {}): DuplicateDraft[] =>
  findDuplicates({
    files,
    id: (p) => p,
    isTest: () => false,
    isFrameworkFile: () => false,
    isRuntimeDir: () => false,
    genericNames: new Set(),
    exportUsed: () => false,
    importTargets: (f, i) => targets[`${f.path}|${i.source}`] ?? [],
    nearThreshold: 0.8,
  });
const rule = (drafts: DuplicateDraft[], name: string): DuplicateDraft[] => drafts.filter((d) => d.rule === name);

// ---------------------------------------------------------------- same text, same-named imports

test('the same body with the same name imported from different modules is not a high-confidence duplicate', () => {
  const drafts = run(
    [file('src/a/read.ts', [fn('readConfig')], [imp('./load')]), file('src/b/read.ts', [fn('readSettings')], [imp('./load')])],
    { 'src/a/read.ts|./load': ['src/a/load.ts'], 'src/b/read.ts|./load': ['src/b/load.ts'] },
  );
  const [exact] = rule(drafts, 'duplicate-body');
  assert.ok(exact, 'still reported: the text is identical');
  assert.equal(exact.confidence, 'medium');
  assert.equal(exact.severity, 'medium');
  assert.equal(exact.duplicate!.confidence, 'medium');
  assert.ok(exact.evidence.some((e) => /confidence lowered: imported name 'load'/.test(e) && /src\/a\/load\.ts/.test(e) && /src\/b\/load\.ts/.test(e)), exact.evidence.join('\n'));
  assert.ok(exact.duplicate!.caveats.some((c) => /refers to a different module/.test(c)));
  assert.match(exact.remediation, /^Check what the imported names refer to in each copy before consolidating/);
});

test('the same body importing the same name from the same module keeps its high confidence', () => {
  const drafts = run(
    [file('src/a/read.ts', [fn('readConfig')], [imp('./load')]), file('src/a/other.ts', [fn('readSettings')], [imp('./load')])],
    { 'src/a/read.ts|./load': ['src/a/load.ts'], 'src/a/other.ts|./load': ['src/a/load.ts'] },
  );
  const [exact] = rule(drafts, 'duplicate-body');
  assert.equal(exact.confidence, 'high');
  assert.equal(exact.severity, 'high');
  assert.doesNotMatch(exact.remediation, /Check what the imported names/);
  assert.ok(!exact.evidence.some((e) => /imported name/.test(e)));
});

test('the same package imported in both files is one origin', () => {
  const drafts = run([file('src/a.ts', [fn('a')], [imp('js-yaml')]), file('src/b.ts', [fn('b')], [imp('js-yaml')])]);
  assert.equal(rule(drafts, 'duplicate-body')[0].confidence, 'high');
});

test('different packages under the same name are different origins', () => {
  const drafts = run([file('src/a.ts', [fn('a')], [imp('js-yaml')]), file('src/b.ts', [fn('b')], [imp('toml')])]);
  const [exact] = rule(drafts, 'duplicate-body');
  assert.equal(exact.confidence, 'medium');
  assert.ok(exact.evidence.some((e) => /'js-yaml' \(a package\) in src\/a\.ts/.test(e) && /'toml' \(a package\) in src\/b\.ts/.test(e)));
});

test('the same relative specifier in different directories is not assumed to be one module when it resolved to nothing', () => {
  const drafts = run([file('src/a/x.ts', [fn('a')], [imp('./load')]), file('src/b/y.ts', [fn('b')], [imp('./load')])]);
  assert.equal(rule(drafts, 'duplicate-body')[0].confidence, 'medium');
  // In one directory the same unresolved specifier is the same module.
  const same = run([file('src/a/x.ts', [fn('a')], [imp('./load')]), file('src/a/y.ts', [fn('b')], [imp('./load')])]);
  assert.equal(rule(same, 'duplicate-body')[0].confidence, 'high');
});

test('the same module but a different imported name is a different origin (an alias hides it)', () => {
  const drafts = run(
    [file('src/a.ts', [fn('a')], [imp('./io', 'load', 'parse')]), file('src/b.ts', [fn('b')], [imp('./io', 'load', 'read')])],
    { 'src/a.ts|./io': ['src/io.ts'], 'src/b.ts|./io': ['src/io.ts'] },
  );
  const [exact] = rule(drafts, 'duplicate-body');
  assert.equal(exact.confidence, 'medium');
  assert.ok(exact.evidence.some((e) => /parse from '\.\/io'/.test(e) && /read from '\.\/io'/.test(e)), exact.evidence.join('\n'));
});

test('an imported name in one copy and a local declaration of that name in the other are different', () => {
  const drafts = run([file('src/a.ts', [fn('a')], [imp('./load')]), file('src/b.ts', [fn('b')], [])], { 'src/a.ts|./load': ['src/load.ts'] });
  const [exact] = rule(drafts, 'duplicate-body');
  assert.equal(exact.confidence, 'medium');
  assert.ok(exact.evidence.some((e) => /not an import in src\/b\.ts/.test(e)));
});

test('a type-only import never makes two bodies differ', () => {
  const drafts = run([file('src/a.ts', [fn('a')], [imp('./one', 'load', 'load', { typeOnly: true })]), file('src/b.ts', [fn('b')], [imp('./two', 'load', 'load', { typeOnly: true })])]);
  assert.equal(rule(drafts, 'duplicate-body')[0].confidence, 'high');
});

test('names the body does not use do not count: only the imports a body refers to are compared', () => {
  const drafts = run(
    [file('src/a.ts', [fn('a')], [imp('./load'), imp('./one', 'unused')]), file('src/b.ts', [fn('b')], [imp('./load'), imp('./two', 'unused')])],
    { 'src/a.ts|./load': ['src/load.ts'], 'src/b.ts|./load': ['src/load.ts'] },
  );
  assert.equal(rule(drafts, 'duplicate-body')[0].confidence, 'high');
});

test('an import from an older result (no bindings) is compared by its imported names', () => {
  const old = (source: string): ImportRef => ({ source, names: ['load'], line: 1, kind: 'import', typeOnly: false });
  const drafts = run([file('src/a.ts', [fn('a')], [old('pkg-one')]), file('src/b.ts', [fn('b')], [old('pkg-two')])]);
  assert.equal(rule(drafts, 'duplicate-body')[0].confidence, 'medium');
});

test('in a group of three where one copy differs, the group is reported once, lowered, and names the odd one out', () => {
  const drafts = run(
    [file('src/a/x.ts', [fn('a')], [imp('./load')]), file('src/a/y.ts', [fn('b')], [imp('./load')]), file('src/c/z.ts', [fn('c')], [imp('./load')])],
    { 'src/a/x.ts|./load': ['src/a/load.ts'], 'src/a/y.ts|./load': ['src/a/load.ts'], 'src/c/z.ts|./load': ['src/c/load.ts'] },
  );
  const exact = rule(drafts, 'duplicate-body');
  assert.equal(exact.length, 1);
  assert.equal(exact[0].confidence, 'medium');
  assert.equal(exact[0].duplicate!.locations.length, 3);
  assert.ok(exact[0].evidence.some((e) => /\(src\/c\/load\.ts\) in src\/c\/z\.ts/.test(e)));
});

test('a group with several distinct origins stays one medium finding and names every origin and the files behind it', () => {
  const files = ['a', 'b', 'c', 'd'].map((d) => file(`src/${d}/x.ts`, [fn(d)], [imp('./load')]));
  const targets: Record<string, string[]> = {};
  for (const d of ['a', 'b', 'c', 'd']) targets[`src/${d}/x.ts|./load`] = [`src/${d === 'd' ? 'c' : d}/load.ts`];
  const drafts = run(files, targets);
  const exact = rule(drafts, 'duplicate-body');
  assert.equal(exact.length, 1, 'one grouped finding, not one per origin');
  assert.equal(exact[0].confidence, 'medium');
  assert.equal(exact[0].duplicate!.locations.length, 4);
  const line = exact[0].evidence.find((e) => /imported name 'load'/.test(e)) ?? '';
  for (const where of ['src/a/load.ts', 'src/b/load.ts', 'src/c/load.ts']) assert.ok(line.includes(where), `${where} in: ${line}`);
  assert.ok(/src\/c\/x\.ts, src\/d\/x\.ts/.test(line), 'the two files that share an origin are listed together');
  assert.match(exact[0].message, /^Textually identical implementation, but imported names refer to different modules/);
});

test('mixed-origin evidence is bounded and says so: every origin of a name up to the cap, the rest counted; names beyond the cap counted', () => {
  const copies = MAX_ORIGINS_PER_NAME + 3;
  const ids = Array.from({ length: copies }, (_, i) => `d${i}`);
  const files = ids.map((d) => file(`src/${d}/x.ts`, [fn(d)], [imp('./load')]));
  const targets: Record<string, string[]> = {};
  for (const d of ids) targets[`src/${d}/x.ts|./load`] = [`src/${d}/load.ts`];
  const [exact] = rule(run(files, targets), 'duplicate-body');
  assert.equal(exact.confidence, 'medium');
  const line = exact.evidence.find((e) => /imported name 'load'/.test(e)) ?? '';
  for (const d of ids.slice(0, MAX_ORIGINS_PER_NAME)) assert.ok(line.includes(`src/${d}/load.ts`), `${d} is named`);
  assert.ok(!line.includes(`src/${ids[MAX_ORIGINS_PER_NAME]}/load.ts`), 'origins beyond the cap are not spelled out');
  assert.match(line, /and 3 more origins not listed/, 'but they are counted');

  // Few origins: every one of them is represented (the cap does not apply).
  const few = ['a', 'b', 'c'];
  const small = rule(run(few.map((d) => file(`src/${d}/x.ts`, [fn(d)], [imp('./load')])), Object.fromEntries(few.map((d) => [`src/${d}/x.ts|./load`, [`src/${d}/load.ts`]]))), 'duplicate-body')[0];
  const smallLine = small.evidence.find((e) => /imported name 'load'/.test(e)) ?? '';
  for (const d of few) assert.ok(smallLine.includes(`src/${d}/load.ts`));
  assert.ok(!/not listed/.test(smallLine));

  // More differing NAMES than the cap: the first MAX_ORIGIN_NAMES are described, the rest counted.
  const names = Array.from({ length: MAX_ORIGIN_NAMES + 2 }, (_, i) => `n${i}`);
  const body = (path: string, dir: string): FileInfo => file(path, [fn(dir, { free: names })], names.map((n) => imp('./m', n)));
  const manyNames = rule(run([body('src/a/x.ts', 'a'), body('src/b/x.ts', 'b')], Object.fromEntries(['a', 'b'].map((d) => [`src/${d}/x.ts|./m`, [`src/${d}/m.ts`]]))), 'duplicate-body')[0];
  const all = manyNames.evidence.join('\n');
  assert.match(all, /and 2 more imported names that differ/);
});

test('a class that extends a base imported from different modules is not a high-confidence duplicate', () => {
  const cls = (name: string): Sym => ({ name, kind: 'class', line: 1, signature: `class ${name} extends Base`, bodyHash: 'cccccccccccc', members: [{ name: 'run', line: 2, params: ['p'], free: [], tokens: 12 }] });
  const drafts = run([file('src/a/a.ts', [cls('Alpha')], [imp('./base', 'Base')]), file('src/b/b.ts', [cls('Beta')], [imp('./base', 'Base')])], { 'src/a/a.ts|./base': ['src/a/base.ts'], 'src/b/b.ts|./base': ['src/b/base.ts'] });
  const [exact] = rule(drafts, 'duplicate-body');
  assert.ok(exact, 'the duplicated class is reported');
  assert.equal(exact.confidence, 'medium');
  assert.ok(exact.evidence.some((e) => /imported name 'Base'/.test(e)));
});

// ---------------------------------------------------------------- the same shape

test('a structural match whose imported names come from different modules is low confidence and says why', () => {
  const shaped = (name: string, hash: string): Sym => fn(name, { bodyHash: hash, structHash: 'ssssssssssss', tokens: 60 });
  const diff = run(
    [file('src/a/x.ts', [shaped('a', 'h1')], [imp('./load')]), file('src/b/y.ts', [shaped('b', 'h2')], [imp('./load')])],
    { 'src/a/x.ts|./load': ['src/a/load.ts'], 'src/b/y.ts|./load': ['src/b/load.ts'] },
  );
  const [structural] = rule(diff, 'similar-structure');
  assert.equal(structural.confidence, 'low');
  assert.ok(structural.evidence.some((e) => /confidence lowered: an imported name refers to a different module/.test(e)), structural.evidence.join('\n'));

  const same = run(
    [file('src/a/x.ts', [shaped('a', 'h1')], [imp('./load')]), file('src/a/y.ts', [shaped('b', 'h2')], [imp('./load')])],
    { 'src/a/x.ts|./load': ['src/a/load.ts'], 'src/a/y.ts|./load': ['src/a/load.ts'] },
  );
  assert.equal(rule(same, 'similar-structure')[0].confidence, 'medium', 'the same origins leave the structural confidence as it was');
});

// ---------------------------------------------------------------- bare calls and wrappers

const wrapperFile = (wrapper: Sym, extra: Sym[] = [], imports: ImportRef[] = []): FileInfo => file('src/app.ts', [wrapper, ...extra], imports);
const target = (returns?: string): Sym => ({ name: 'target', kind: 'function', line: 10, signature: 'function target(x)', params: ['x'], ...(returns ? { returns } : {}) });
const caller = (extra: Partial<Sym> = {}): Sym => ({ name: 'caller', kind: 'function', line: 1, signature: 'function caller(x)', params: ['x'], forwards: { callee: 'target' }, ...extra });
const wrappers = (drafts: DuplicateDraft[]): DuplicateDraft[] => rule(drafts, 'redundant-wrapper');

test('a forward that returns the callee value is a wrapper, as before', () => {
  assert.equal(wrappers(run([wrapperFile(caller(), [target('number')])])).length, 1);
  assert.equal(wrappers(run([wrapperFile(caller(), [target()])])).length, 1, 'no declared types on either side: unchanged');
});

test('a bare statement call is a wrapper only when the wrapped function visibly returns nothing', () => {
  const bare = caller({ forwards: { callee: 'target', discards: true } });
  assert.equal(wrappers(run([wrapperFile(bare, [target('number')])])).length, 0, 'the callee returns a value the wrapper throws away');
  assert.equal(wrappers(run([wrapperFile(bare, [target()])])).length, 0, 'the callee return type is not visible: not enough evidence');
  assert.equal(wrappers(run([wrapperFile(bare, [target('void')])])).length, 1);
  assert.equal(wrappers(run([wrapperFile(bare, [target('Promise<void>')])])).length, 1);
  assert.equal(wrappers(run([wrapperFile(bare, [target('None')])])).length, 1);
});

test('a bare statement call to something that cannot be resolved is not reported at all', () => {
  const bare = caller({ forwards: { callee: 'load', discards: true } });
  assert.equal(wrappers(run([wrapperFile(bare, [], [imp('some-package')])])).length, 0);
  // The `return` form of the same thing keeps the lower-confidence report that was always made.
  const returning = caller({ forwards: { callee: 'load' } });
  const [possible] = wrappers(run([wrapperFile(returning, [], [imp('some-package')])]));
  assert.ok(possible);
  assert.equal(possible.confidence, 'low');
  assert.match(possible.message, /^Possible redundant wrapper/);
});

test('a bare statement call to a global is skipped as before', () => {
  assert.equal(wrappers(run([wrapperFile(caller({ forwards: { callee: 'print', discards: true } }), [target('void')])])).length, 0);
});

// ---------------------------------------------------------------- cached results

test('a cached result may carry discards: true and nothing else under that key', () => {
  const base = { path: 'a.ts', lang: 'typescript', bytes: 1, lines: 1, imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false };
  const sym = { name: 'f', kind: 'function', line: 1, signature: 'function f()' };
  const ok = (forwards: unknown): boolean => parseCachedInfo(JSON.stringify({ ...base, symbols: [{ ...sym, forwards }] }), 'a.ts') !== null;
  assert.equal(ok({ callee: 'g' }), true, 'a version 13 shape is still readable');
  assert.equal(ok({ callee: 'g', discards: true }), true);
  assert.equal(ok({ callee: 'g', discards: false }), false);
  assert.equal(ok({ callee: 'g', discards: 'yes' }), false);
  assert.equal(ok({ callee: 3 }), false);
});
