import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { findDuplicates, type DuplicateDraft, type DuplicateInput } from '../src/core/ast/duplicates.js';
import { indexProject } from '../src/core/ast/indexer.js';
import type { FileInfo, ImportRef, Member, Sym } from '../src/core/ast/types.js';
import { cleanup, context, info, workspace } from './helpers.js';

after(cleanup);

// Structural duplicates and inheritance. A base method and the override in a subclass, or the methods of several implementations of one
// interface, have the same shape by design; two classes that merely both extend something do not. The unit tests build the facts by
// hand (the heritage is in the class signature, as the extractors store it); the parsed tests run the real indexer.

const SHAPE = 'shape-1';
const method = (name: string, structHash = SHAPE, line = 2): Member => ({ name, line, structHash });
// Every method gets its own body hash, so only the structural rule can fire.
const uniqueBody = (m: Member, owner: string): Member => ({ ...m, bodyHash: `${owner}.${m.name}.${m.structHash}` });
const cls = (name: string, heritage: string, members: Member[], extra: Partial<Sym> = {}): Sym => ({
  name,
  kind: 'class',
  line: 1,
  signature: `class ${name}${heritage ? ` ${heritage}` : ''}`,
  members: members.map((m) => uniqueBody(m, name)),
  ...extra,
});
// An interface lists the names it declares in its signature (`interface Shape { area }`), as the extractor stores it; none listed is an empty one.
const iface = (name: string, heritage = '', declared: string[] = []): Sym => ({
  name,
  kind: 'interface',
  line: 1,
  signature: `interface ${name}${heritage ? ` ${heritage}` : ''}${declared.length ? ` { ${declared.join(', ')} }` : ''}`,
});
const file = (path: string, symbols: Sym[], imports: ImportRef[] = [], more: Partial<FileInfo> = {}): FileInfo => ({ ...info(path), symbols, imports, ...more });
const imp = (source: string, names: string[], typeOnly = false): ImportRef => ({ source, names, line: 1, kind: 'import', typeOnly, bindings: names.map((n) => ({ local: n, imported: n })) });

const TARGETS: Record<string, string> = { './base': 'src/base.ts', './shape': 'src/shape.ts', './index': 'src/index.ts', './a': 'src/a.ts', './b': 'src/b.ts' };
const input = (files: FileInfo[]): DuplicateInput => ({
  files,
  id: (p) => p,
  isTest: () => false,
  isFrameworkFile: () => false,
  isRuntimeDir: () => false,
  genericNames: new Set(),
  exportUsed: () => false,
  importTargets: (_f, i) => (TARGETS[i.source] ? [TARGETS[i.source]] : []),
  nearThreshold: 0.5,
});
const structural = (files: FileInfo[]): DuplicateDraft[] => findDuplicates(input(files)).filter((d) => d.rule === 'similar-structure');
const keys = (drafts: DuplicateDraft[]): string[] => drafts.map((d) => d.key);

// ---------------------------------------------------------------- base methods and subclass overrides

test('a base method and its subclass override (same file) are not structural duplicates', () => {
  const drafts = structural([file('src/a.ts', [cls('Base', '', [method('total')]), cls('Sub', 'extends Base', [method('total')])])]);
  assert.deepEqual(keys(drafts), []);
});

test('a base method and its override in another file, imported by name or as a type, are not structural duplicates', () => {
  const base = file('src/base.ts', [cls('Base', '', [method('total')], { exportName: 'Base' })]);
  for (const typeOnly of [false, true]) {
    const sub = file('src/a.ts', [cls('Sub', 'extends Base', [method('total')])], [imp('./base', ['Base'], typeOnly)]);
    assert.deepEqual(keys(structural([base, sub])), [], `typeOnly=${typeOnly}`);
  }
});

test('an override reached through a re-export barrel, an alias or a namespace import is still recognised', () => {
  const base = file('src/base.ts', [cls('Base', '', [method('total')], { exportName: 'Base' })]);
  const barrel = file('src/index.ts', [], [], { reexports: [{ source: './base', imported: '*', exported: '*' }] });
  const viaBarrel = file('src/a.ts', [cls('Sub', 'extends Base', [method('total')])], [imp('./index', ['Base'])]);
  assert.deepEqual(keys(structural([base, barrel, viaBarrel])), [], 'barrel');

  const aliased = file('src/a.ts', [cls('Sub', 'extends Root', [method('total')])], [{ source: './base', names: ['Base'], line: 1, kind: 'import', typeOnly: false, bindings: [{ local: 'Root', imported: 'Base' }] }]);
  assert.deepEqual(keys(structural([base, aliased])), [], 'alias');

  const ns = file('src/a.ts', [cls('Sub', 'extends lib.Base', [method('total')])], [{ source: './base', names: [], line: 1, kind: 'import', typeOnly: false, bindings: [{ local: 'lib', imported: '*' }] }]);
  assert.deepEqual(keys(structural([base, ns])), [], 'namespace');
});

test('overrides down a chain (grandchild against the root) and sibling overrides are not structural duplicates', () => {
  const chain = file('src/a.ts', [cls('Root', '', [method('total')]), cls('Mid', 'extends Root', [method('other', 'other-shape')]), cls('Leaf', 'extends Mid', [method('total')])]);
  assert.deepEqual(keys(structural([chain])), [], 'root and leaf');
  const siblings = file('src/a.ts', [cls('Root', '', [method('total', 'root-shape')]), cls('Left', 'extends Root', [method('total')]), cls('Right', 'extends Root', [method('total')])]);
  assert.deepEqual(keys(structural([siblings])), [], 'two overrides of a method the common base declares');
});

test('Python base lists are read: a subclass override is related, classes with other bases are not', () => {
  const py = (path: string, symbols: Sym[]): FileInfo => ({ ...info(path, 'python'), symbols });
  assert.deepEqual(keys(structural([py('pkg/a.py', [cls('Base', '', [method('total')]), cls('Sub', '(Base)', [method('total')])])])), []);
  assert.deepEqual(keys(structural([py('pkg/a.py', [cls('A', '(Left, metaclass=Meta)', [method('total')]), cls('B', '(Right)', [method('total')])])])).length, 1, 'unrelated Python bases');
});

// ---------------------------------------------------------------- unrelated classes

test('unrelated classes with matching method shapes are still reported, with or without heritage clauses', () => {
  const plain = structural([file('src/a.ts', [cls('Alpha', '', [method('total')]), cls('Beta', '', [method('total')])])]);
  assert.deepEqual(keys(plain), ['similar-structure|src/a.ts:Alpha.total,src/a.ts:Beta.total']);

  // Both have a heritage clause, but not the same one: the old `every(heritage)` check hid this.
  const both = structural([file('src/a.ts', [cls('Alpha', 'extends Parser', [method('total')]), cls('Beta', 'extends Printer', [method('total')])])]);
  assert.deepEqual(keys(both), ['similar-structure|src/a.ts:Alpha.total,src/a.ts:Beta.total']);

  // Only one has a heritage clause, and it is not related to the other.
  const one = structural([file('src/a.ts', [cls('Alpha', 'extends Parser', [method('total')]), cls('Beta', '', [method('total')])])]);
  assert.equal(one.length, 1);
});

test('same-named methods in unrelated subclasses of different imported bases are reported', () => {
  const files = [
    file('src/base.ts', [cls('Base', '', [method('other', 'x')], { exportName: 'Base' })]),
    file('src/shape.ts', [cls('Shape', '', [method('other', 'y')], { exportName: 'Shape' })]),
    file('src/a.ts', [cls('A', 'extends Base', [method('total')])], [imp('./base', ['Base'])]),
    file('src/b.ts', [cls('B', 'extends Shape', [method('total')])], [imp('./shape', ['Shape'])]),
  ];
  assert.deepEqual(keys(structural(files)), ['similar-structure|src/a.ts:A.total,src/b.ts:B.total']);
});

test('a same-shaped method with another name is not an override, even in a subclass', () => {
  const drafts = structural([file('src/a.ts', [cls('Base', '', [method('total')]), cls('Sub', 'extends Base', [method('sum')])])]);
  assert.deepEqual(keys(drafts), ['similar-structure|src/a.ts:Base.total,src/a.ts:Sub.sum']);
});

test('two classes that extend the same unresolved class (Error, a framework base) are reported unless the base is known to declare the method', () => {
  const drafts = structural([file('src/a.ts', [cls('NotFound', 'extends Error', [method('describe')]), cls('Forbidden', 'extends Error', [method('describe')])])]);
  assert.deepEqual(keys(drafts), ['similar-structure|src/a.ts:Forbidden.describe,src/a.ts:NotFound.describe']);
  // Error really declares toString, so overriding it in two subclasses is an override and not a copy.
  const overrides = structural([file('src/a.ts', [cls('NotFound', 'extends Error', [method('toString')]), cls('Forbidden', 'extends Error', [method('toString')])])]);
  assert.deepEqual(keys(overrides), []);
});

test('type arguments and generic constraints do not confuse the heritage clause', () => {
  const related = structural([file('src/a.ts', [cls('Base', '', [method('total')]), cls('Sub', 'extends Base<string>', [method('total')])])]);
  assert.deepEqual(keys(related), []);
  // `T extends Base` is a constraint, not a base class: Holder is not a subclass of Base.
  const constraint = structural([file('src/a.ts', [cls('Base', '', [method('total')]), cls('Holder', '', [method('total')], { signature: 'class Holder<T extends Base>' })])]);
  assert.equal(constraint.length, 1);
});

// ---------------------------------------------------------------- interfaces

test('multiple implementations of one interface (declared locally or imported as a type) are not structural duplicates', () => {
  const local = file('src/a.ts', [iface('Shape', '', ['area']), cls('Circle', 'implements Shape', [method('area')]), cls('Square', 'implements Shape', [method('area')]), cls('Tri', 'implements Shape', [method('area')])]);
  assert.deepEqual(keys(structural([local])), [], 'local interface');

  const shape = file('src/shape.ts', [iface('Shape', '', ['area'])]);
  const circle = file('src/a.ts', [cls('Circle', 'implements Shape', [method('area')])], [imp('./shape', ['Shape'], true)]);
  const square = file('src/b.ts', [cls('Square', 'implements Shape', [method('area')])], [imp('./shape', ['Shape'], true)]);
  assert.deepEqual(keys(structural([shape, circle, square])), [], 'imported interface');

  // Heritage with both clauses: `extends Base implements Shape`.
  const both = file('src/a.ts', [iface('Shape', '', ['area']), cls('Base', '', []), cls('Circle', 'extends Base implements Shape', [method('area')]), cls('Square', 'implements Shape', [method('area')])]);
  assert.deepEqual(keys(structural([both])), [], 'one implements through extends and implements');
});

test('implementations of different interfaces are reported, and so is an implementation against an unrelated plain class', () => {
  const different = structural([file('src/a.ts', [iface('Shape', '', ['area']), iface('Solid', '', ['area']), cls('Circle', 'implements Shape', [method('area')]), cls('Cube', 'implements Solid', [method('area')])])]);
  assert.deepEqual(keys(different), ['similar-structure|src/a.ts:Circle.area,src/a.ts:Cube.area']);
  const plain = structural([file('src/a.ts', [iface('Shape', '', ['area']), cls('Circle', 'implements Shape', [method('area')]), cls('Helper', '', [method('area')])])]);
  assert.equal(plain.length, 1);
});

test('interfaces that extend each other relate their implementations', () => {
  const files = [file('src/a.ts', [iface('Shape', '', ['area']), iface('Solid', 'extends Shape'), cls('Circle', 'implements Shape', [method('area')]), cls('Cube', 'implements Solid', [method('area')])])];
  assert.deepEqual(keys(structural(files)), []);
});

// ---------------------------------------------------------------- mixed groups, classes, safety

test('a group mixing related and unrelated copies is reported for the unrelated match and says the related pair was set aside', () => {
  const drafts = structural([
    file('src/a.ts', [cls('Base', '', [method('total')]), cls('Sub', 'extends Base', [method('total')])]),
    file('src/b.ts', [cls('Other', '', [method('total')])]),
  ]);
  assert.equal(drafts.length, 1);
  const d = drafts[0];
  assert.deepEqual(keys(drafts), ['similar-structure|src/a.ts:Base.total,src/a.ts:Sub.total,src/b.ts:Other.total']);
  assert.ok(d.evidence.some((e) => /related by inheritance/.test(e) && /Base\.total and Sub\.total/.test(e)), d.evidence.join('\n'));
  assert.ok(d.duplicate?.caveats.some((c) => /related by inheritance/.test(c)));
  assert.equal(d.confidence, 'medium', 'being related to each other does not weaken the match with the unrelated copy');
});

test('two subclasses of one base plus an unrelated class: the unrelated class matches both', () => {
  const drafts = structural([
    file('src/a.ts', [cls('Base', '', []), cls('One', 'extends Base', [method('total')]), cls('Two', 'extends Base', [method('total')]), cls('Loner', '', [method('total')])]),
  ]);
  assert.equal(drafts.length, 1);
  assert.deepEqual(keys(drafts), ['similar-structure|src/a.ts:Loner.total,src/a.ts:One.total,src/a.ts:Two.total']);
});

test('whole classes that are related by inheritance are not reported when the base declares what the subclass redefines, and unrelated whole classes are', () => {
  const classShape = 'class-shape';
  const withShape = (c: Sym): Sym => ({ ...c, structHash: classShape });
  const related = structural([file('src/a.ts', [withShape(cls('Base', '', [method('a', 'm1')])), withShape(cls('Sub', 'extends Base', [method('a', 'm2')]))])]);
  assert.deepEqual(keys(related), [], 'Sub redefines a, which Base declares');
  const noOverride = structural([file('src/a.ts', [withShape(cls('Base', '', [method('a', 'm1')])), withShape(cls('Sub', 'extends Base', [method('b', 'm2')]))])]);
  assert.deepEqual(keys(noOverride), ['similar-structure|src/a.ts:Base,src/a.ts:Sub'], 'Sub redefines nothing Base declares');
  const emptyBase = structural([file('src/a.ts', [withShape(cls('Base', '', [])), withShape(cls('Sub', 'extends Base', [method('b', 'm2')]))])]).filter((d) => d.key.includes('Base'));
  assert.ok(emptyBase.every((d) => !/overrides/.test(d.evidence.join(' '))), 'an empty base gives no override evidence');
  const unrelated = structural([file('src/a.ts', [withShape(cls('Left', 'extends X', [method('a', 'm1')])), withShape(cls('Right', 'extends Y', [method('b', 'm2')]))])]);
  assert.deepEqual(keys(unrelated), ['similar-structure|src/a.ts:Left,src/a.ts:Right']);
});

test('cyclic or self-referencing heritage terminates', () => {
  // A and B inherit from each other: they are related (whatever the cycle means), and finding that out must stop.
  const cyclic = file('src/a.ts', [cls('A', 'extends B', [method('total')]), cls('B', 'extends A', [method('total')])]);
  assert.deepEqual(keys(structural([cyclic])), []);
  // A class that extends itself is related to nothing else.
  const selfRef = file('src/a.ts', [cls('C', 'extends C', [method('total')]), cls('D', '', [method('total')])]);
  assert.deepEqual(keys(structural([selfRef])), ['similar-structure|src/a.ts:C.total,src/a.ts:D.total']);
});

test('exact duplicates and functions are unaffected: identical text in related classes is still an exact duplicate, plain functions still match', () => {
  const sameBody = (): Member => ({ name: 'total', line: 2, structHash: SHAPE, bodyHash: 'same-text' });
  const drafts = findDuplicates(input([file('src/a.ts', [{ ...cls('Base', '', []), members: [sameBody()] }, { ...cls('Sub', 'extends Base', []), members: [sameBody()] }])]));
  assert.equal(drafts.filter((d) => d.rule === 'duplicate-body').length, 1, 'exact detection is not weakened');

  const fns = findDuplicates(input([
    file('src/a.ts', [{ name: 'one', kind: 'function', line: 1, signature: 'function one()', structHash: 'f', bodyHash: 'b1' }]),
    file('src/b.ts', [{ name: 'two', kind: 'function', line: 1, signature: 'function two()', structHash: 'f', bodyHash: 'b2' }]),
  ])).filter((d) => d.rule === 'similar-structure');
  assert.deepEqual(keys(fns), ['similar-structure|src/a.ts:one,src/b.ts:two']);
});

test('the result does not depend on the order of the files', () => {
  const files = [
    file('src/a.ts', [cls('Base', '', [method('total')]), cls('Sub', 'extends Base', [method('total')])]),
    file('src/b.ts', [cls('Other', '', [method('total')])]),
  ];
  const forward = structural(files);
  const backward = structural([...files].reverse());
  assert.deepEqual(keys(forward), keys(backward));
  assert.deepEqual(forward.map((d) => d.confidence), backward.map((d) => d.confidence));
});


// ---------------------------------------------------------------- inheritance correction: the shared ancestor has to declare the method

test('siblings are reported when their common base does not declare the method, and suppressed when it does', () => {
  const absent = structural([file('src/a.ts', [cls('Root', '', [method('other', 'other-shape')]), cls('Left', 'extends Root', [method('total')]), cls('Right', 'extends Root', [method('total')])])]);
  assert.deepEqual(keys(absent), ['similar-structure|src/a.ts:Left.total,src/a.ts:Right.total'], 'Root has no total');
  const empty = structural([file('src/a.ts', [cls('Root', '', []), cls('Left', 'extends Root', [method('total')]), cls('Right', 'extends Root', [method('total')])])]);
  assert.equal(empty.length, 1, 'Root has no members at all');
  const declared = structural([file('src/a.ts', [cls('Root', '', [method('total', 'root-shape')]), cls('Left', 'extends Root', [method('total')]), cls('Right', 'extends Root', [method('total')])])]);
  assert.deepEqual(keys(declared), []);
});

test('a base member known only from the signature counts as declared, and an abstract class (whose abstract members the extractor does not record) is not assumed to declare nothing', () => {
  const abstract = structural([file('src/a.ts', [cls('Root', 'abstract', [], { signature: 'abstract class Root { total }' }), cls('Left', 'extends Root', [method('total')]), cls('Right', 'extends Root', [method('total')])])]);
  assert.deepEqual(keys(abstract), []);
  const other = structural([file('src/a.ts', [cls('Root', '', [], { signature: 'class Root { size }' }), cls('Left', 'extends Root', [method('total')]), cls('Right', 'extends Root', [method('total')])])]);
  assert.equal(other.length, 1, 'Root declares size, not total');
});

test('a base declaring the method only higher up the chain still makes the siblings overrides', () => {
  const files = [file('src/a.ts', [cls('Root', '', [method('total', 'root-shape')]), cls('Mid', 'extends Root', []), cls('Left', 'extends Mid', [method('total')]), cls('Right', 'extends Mid', [method('total')])])];
  assert.deepEqual(keys(structural(files)), []);
});

test('empty interfaces, and interfaces that declare other members, do not hide duplicates', () => {
  const emptyShape = structural([file('src/a.ts', [iface('Marker'), cls('Circle', 'implements Marker', [method('area')]), cls('Square', 'implements Marker', [method('area')])])]);
  assert.deepEqual(keys(emptyShape), ['similar-structure|src/a.ts:Circle.area,src/a.ts:Square.area'], 'empty interface');
  const otherMember = structural([file('src/a.ts', [iface('Named', '', ['name']), cls('Circle', 'implements Named', [method('area')]), cls('Square', 'implements Named', [method('area')])])]);
  assert.equal(otherMember.length, 1, 'the interface declares name, not area');
  const declared = structural([file('src/a.ts', [iface('Named', '', ['name', 'area']), cls('Circle', 'implements Named', [method('area')]), cls('Square', 'implements Named', [method('area')])])]);
  assert.deepEqual(keys(declared), [], 'the interface declares area');
});

test('an imported empty interface does not hide duplicates either', () => {
  const shape = file('src/shape.ts', [iface('Shape')]);
  const circle = file('src/a.ts', [cls('Circle', 'implements Shape', [method('area')])], [imp('./shape', ['Shape'], true)]);
  const square = file('src/b.ts', [cls('Square', 'implements Shape', [method('area')])], [imp('./shape', ['Shape'], true)]);
  assert.deepEqual(keys(structural([shape, circle, square])), ['similar-structure|src/a.ts:Circle.area,src/b.ts:Square.area']);
});

test('a member list the extractor cut short cannot rule a name out, so the name counts as declared', () => {
  const names = Array.from({ length: 10 }, (_, i) => `m${i}`);
  const cut = { ...iface('Wide'), signature: `interface Wide { ${names.join(', ')}, … }` };
  const files = [file('src/a.ts', [cut, cls('Circle', 'implements Wide', [method('area')]), cls('Square', 'implements Wide', [method('area')])])];
  assert.deepEqual(keys(structural(files)), []);
});

test('Error does not hide duplicates, but it does not hide a mixed group either', () => {
  const drafts = structural([
    file('src/a.ts', [cls('NotFound', 'extends Error', [method('describe')]), cls('Forbidden', 'extends Error', [method('describe')])]),
    file('src/b.ts', [cls('Report', '', [method('describe')])]),
  ]);
  assert.equal(drafts.length, 1);
  assert.deepEqual(keys(drafts), ['similar-structure|src/a.ts:Forbidden.describe,src/a.ts:NotFound.describe,src/b.ts:Report.describe']);
  assert.ok(!drafts[0].evidence.some((e) => /related by inheritance/.test(e)), 'Error does not make the two related, so nothing is set aside');
});

test('a mixed group names each pair it set aside and why, and keeps every member that matches something unrelated', () => {
  const drafts = structural([
    file('src/a.ts', [
      iface('Shape', '', ['area']),
      cls('Base', '', [method('area')]),
      cls('Sub', 'extends Base', [method('area')]),
      cls('Circle', 'implements Shape', [method('area')]),
      cls('Square', 'implements Shape', [method('area')]),
    ]),
    file('src/b.ts', [cls('Loner', '', [method('area')])]),
  ]);
  assert.equal(drafts.length, 1);
  const d = drafts[0];
  assert.deepEqual(keys(drafts), ['similar-structure|src/a.ts:Base.area,src/a.ts:Circle.area,src/a.ts:Square.area,src/a.ts:Sub.area,src/b.ts:Loner.area']);
  const note = d.evidence.find((e) => /related by inheritance/.test(e)) ?? '';
  assert.match(note, /pair\(s\) in this group are related by inheritance/);
  assert.match(note, /Sub\.area overrides Base\.area/);
  assert.ok(d.evidence.some((e) => /Loner\.area/.test(e)), 'the unrelated member is part of the evidence');
  assert.equal(d.confidence, 'medium');
});

test('a related pair alone is suppressed even when an empty-interface pair sits in the same group', () => {
  // Base/Sub override: set aside. Circle/Square only share an empty interface: they still match each other, so the group is reported.
  const drafts = structural([file('src/a.ts', [iface('Marker'), cls('Base', '', [method('area')]), cls('Sub', 'extends Base', [method('area')]), cls('Circle', 'implements Marker', [method('area')]), cls('Square', 'implements Marker', [method('area')])])]);
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].evidence.some((e) => /Sub\.area overrides Base\.area/.test(e)));
  assert.ok(!drafts[0].evidence.some((e) => /Circle\.area and Square\.area \(/.test(e)), 'the empty interface is not offered as a reason');
});

test('genuine overrides are still suppressed: direct, down a chain, through an extended interface, and in Python', () => {
  assert.deepEqual(keys(structural([file('src/a.ts', [cls('Base', '', [method('total')]), cls('Sub', 'extends Base', [method('total')])])])), []);
  const chain = file('src/a.ts', [cls('Root', '', [method('total')]), cls('Mid', 'extends Root', []), cls('Leaf', 'extends Mid', [method('total')])]);
  assert.deepEqual(keys(structural([chain])), []);
  const viaInterface = file('src/a.ts', [iface('Shape', '', ['area']), iface('Solid', 'extends Shape'), cls('Cube', 'implements Solid', [method('area')]), cls('Ball', 'implements Solid', [method('area')])]);
  assert.deepEqual(keys(structural([viaInterface])), [], 'Solid inherits area from Shape');
  const py = (path: string, symbols: Sym[]): FileInfo => ({ ...info(path, 'python'), symbols });
  assert.deepEqual(keys(structural([py('pkg/a.py', [cls('Base', '', [method('total')]), cls('Left', '(Base)', [method('total')]), cls('Right', '(Base)', [method('total')])])])), []);
  const pyEmpty = structural([py('pkg/a.py', [cls('Base', '', []), cls('Left', '(Base)', [method('total')]), cls('Right', '(Base)', [method('total')])])]);
  assert.equal(pyEmpty.length, 1, 'Python base that declares nothing');
});

test('findings and evidence do not depend on file order or on heavy heritage chains', () => {
  const files = [
    file('src/a.ts', [iface('Marker'), cls('Circle', 'implements Marker', [method('area')]), cls('Square', 'implements Marker', [method('area')])]),
    file('src/b.ts', [cls('Root', '', [method('area', 'r')]), cls('Sub', 'extends Root', [method('area')])]),
  ];
  const forward = structural(files);
  const backward = structural([...files].reverse());
  assert.deepEqual(keys(forward), keys(backward));
  assert.deepEqual(forward.map((d) => [...d.evidence].sort()), backward.map((d) => [...d.evidence].sort()));
  const deep = Array.from({ length: 200 }, (_, i) => cls(`C${i}`, i === 0 ? '' : `extends C${i - 1}`, i === 0 ? [method('total')] : []));
  assert.doesNotThrow(() => structural([file('src/a.ts', [...deep, cls('Leaf', 'extends C199', [method('total')])])]));
});

// ---------------------------------------------------------------- parsed source

const ts = (...lines: string[]): string => `${lines.join('\n')}\n`;
async function structuralOf(files: Record<string, string>): Promise<string[]> {
  const ctx = context(workspace(files));
  return analyzeProject(await indexProject(ctx), ctx.config).findings.filter((f) => f.rule === 'similar-structure').map((f) => f.key);
}
// The same syntax tree with other local names and literals, so it is a structural match and not an exact one.
const body = (acc: string, item: string, k: number, bias: number): string[] => [
  `  total(items: number[]): number {`,
  `    let ${acc} = 0;`,
  `    for (const ${item} of items) {`,
  `      if (${item} > ${bias}) {`,
  `        ${acc} += ${item} * ${k};`,
  `      } else {`,
  `        ${acc} -= ${item} + ${k};`,
  `      }`,
  `    }`,
  `    return ${acc} + ${bias};`,
  `  }`,
];

test('parsed source: base and override are not reported, unrelated classes and subclasses of different bases are', async () => {
  const baseAndSub = await structuralOf({
    'src/a.ts': ts('export class Base {', ...body('sum', 'item', 2, 10), '}', 'export class Sub extends Base {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(baseAndSub, [], 'override of a base method');

  const unrelated = await structuralOf({
    'src/a.ts': ts('export class Billing {', ...body('sum', 'item', 2, 10), '}', 'export class Ledger {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(unrelated, ['similar-structure|src/a.ts:Billing,src/a.ts:Ledger'], 'whole classes are one finding, not one per method');

  const differentBases = await structuralOf({
    'src/a.ts': ts('class Reader {}', 'class Writer {}', 'export class Billing extends Reader {', ...body('sum', 'item', 2, 10), '}', 'export class Ledger extends Writer {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(differentBases, ['similar-structure|src/a.ts:Billing,src/a.ts:Ledger']);
});

test('parsed source: implementations of one interface, imported as a type from another file, are not reported', async () => {
  const keysFound = await structuralOf({
    'src/shape.ts': ts('export interface Shape {', '  total(items: number[]): number;', '}'),
    'src/a.ts': ts("import type { Shape } from './shape';", 'export class Circle implements Shape {', ...body('sum', 'item', 2, 10), '}'),
    'src/b.ts': ts("import type { Shape } from './shape';", 'export class Square implements Shape {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(keysFound, []);
});

test('parsed source: a subclass in another file that extends an imported base is not reported against it', async () => {
  const found = await structuralOf({
    'src/base.ts': ts('export class Base {', ...body('sum', 'item', 2, 10), '}'),
    'src/a.ts': ts("import { Base } from './base';", 'export class Sub extends Base {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(found, []);
});

test('parsed source: siblings of an empty interface or of Error are reported; siblings of an interface that declares the method are not', async () => {
  const emptyMarker = await structuralOf({
    'src/shape.ts': ts('export interface Marker {}'),
    'src/a.ts': ts("import type { Marker } from './shape';", 'export class Circle implements Marker {', ...body('sum', 'item', 2, 10), '}'),
    'src/b.ts': ts("import type { Marker } from './shape';", 'export class Square implements Marker {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(emptyMarker, ['similar-structure|src/a.ts:Circle,src/b.ts:Square'], 'empty interface');

  const errors = await structuralOf({
    'src/a.ts': ts('export class NotFound extends Error {', ...body('sum', 'item', 2, 10), '}', 'export class Forbidden extends Error {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(errors, ['similar-structure|src/a.ts:Forbidden,src/a.ts:NotFound'], 'Error');

  const siblings = await structuralOf({
    'src/a.ts': ts('class Root {}', 'export class Left extends Root {', ...body('sum', 'item', 2, 10), '}', 'export class Right extends Root {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(siblings, ['similar-structure|src/a.ts:Left,src/a.ts:Right'], 'a base that declares nothing');
});

test('parsed source: siblings overriding a method the base declares, including an abstract one, are not reported', async () => {
  const concrete = await structuralOf({
    'src/a.ts': ts('class Root {', '  total(items: number[]): number {', '    return items.length;', '  }', '}', 'export class Left extends Root {', ...body('sum', 'item', 2, 10), '}', 'export class Right extends Root {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(concrete, [], 'concrete base method');
  const abstract = await structuralOf({
    'src/a.ts': ts('abstract class Root {', '  abstract total(items: number[]): number;', '}', 'export class Left extends Root {', ...body('sum', 'item', 2, 10), '}', 'export class Right extends Root {', ...body('acc', 'x', 3, 99), '}'),
  });
  assert.deepEqual(abstract, [], 'abstract base method');
});

// ---------------------------------------------------------------- an ancestor has to declare the method (direct and multi-level)

test('a descendant method is reported against an ancestor that does not declare it, and suppressed against one that does', () => {
  const other = (c: string, h: string, ms: Member[]): Sym => cls(c, h, ms);
  // Direct: the base class has other members, or none, but not `total`.
  const baseWithoutIt = structural([file('src/a.ts', [other('Base', '', [method('size', 'size-shape')]), other('Sub', 'extends Base', [method('total')]), other('Copy', '', [method('total')])])]);
  assert.deepEqual(keys(baseWithoutIt), ['similar-structure|src/a.ts:Copy.total,src/a.ts:Sub.total'], 'Copy is not an override and Base has no total');
  const emptyBase = structural([file('src/a.ts', [other('Base', '', []), other('Sub', 'extends Base', [method('total')]), other('Copy', '', [method('total')])])]);
  assert.equal(emptyBase.length, 1);
  // Direct with the declaration: the pair is an override, the unrelated copy still matches.
  const declared = structural([file('src/a.ts', [other('Base', '', [method('total')]), other('Sub', 'extends Base', [method('total')]), other('Copy', '', [method('total')])])]);
  assert.deepEqual(keys(declared), ['similar-structure|src/a.ts:Base.total,src/a.ts:Copy.total,src/a.ts:Sub.total']);
  assert.ok(declared[0].evidence.some((e) => /Sub\.total overrides Base\.total/.test(e)));
});

test('multi-level inheritance: the override is checked against the class that declares the method, not against the chain between', () => {
  // Leaf extends Mid extends Root. Only Root declares total: Leaf.total overrides it; Mid declares nothing.
  const chain = (rootDeclares: boolean, midDeclares: boolean): FileInfo =>
    file('src/a.ts', [cls('Root', '', rootDeclares ? [method('total')] : [method('size', 'size-shape')]), cls('Mid', 'extends Root', midDeclares ? [method('total')] : []), cls('Leaf', 'extends Mid', [method('total')])]);
  assert.deepEqual(keys(structural([chain(true, false)])), [], 'Root declares total, Leaf overrides it two levels down');
  assert.deepEqual(keys(structural([chain(false, true)])), [], 'Mid declares total and Leaf overrides it');
  assert.deepEqual(keys(structural([chain(true, true)])), [], 'both declare it');
  // Nobody up the chain declares total: Leaf.total matches an unrelated copy and nothing is set aside for it.
  const none = structural([file('src/a.ts', [cls('Root', '', [method('size', 'size-shape')]), cls('Mid', 'extends Root', []), cls('Leaf', 'extends Mid', [method('total')]), cls('Copy', '', [method('total')])])]);
  assert.deepEqual(keys(none), ['similar-structure|src/a.ts:Copy.total,src/a.ts:Leaf.total']);
  // A descendant and an ancestor whose shapes match only through a member the ancestor does not have are different things.
  const nothingToOverride = structural([file('src/a.ts', [cls('Root', '', []), cls('Mid', 'extends Root', []), cls('Leaf', 'extends Mid', [method('total')]), cls('Copy', 'extends Root', [method('total')])])]);
  assert.equal(nothingToOverride.length, 1, 'siblings under an empty Root');
});

test('multi-level and direct inheritance across files, through an import', () => {
  const root = file('src/base.ts', [cls('Root', '', [method('total')], { exportName: 'Root' })]);
  const mid = file('src/a.ts', [cls('Mid', 'extends Root', [], { exportName: 'Mid' })], [imp('./base', ['Root'])]);
  const leaf = file('src/b.ts', [cls('Leaf', 'extends Mid', [method('total')])], [imp('./a', ['Mid'])]);
  assert.deepEqual(keys(structural([root, mid, leaf])), [], 'Root declares total, reached through Mid');
  const emptyRoot = file('src/base.ts', [cls('Root', '', [], { exportName: 'Root' })]);
  const copy = file('src/c.ts', [cls('Copy', '', [method('total')])]);
  assert.deepEqual(keys(structural([emptyRoot, mid, leaf, copy])), ['similar-structure|src/b.ts:Leaf.total,src/c.ts:Copy.total']);
});

test('cycles still terminate and stay related only through a declaring class', () => {
  const cyclic = file('src/a.ts', [cls('A', 'extends B', [method('total')]), cls('B', 'extends A', [method('total')]), cls('C', 'extends C', [method('total')])]);
  assert.doesNotThrow(() => structural([cyclic]));
  assert.deepEqual(keys(structural([file('src/a.ts', [cls('A', 'extends B', [method('total')]), cls('B', 'extends A', [method('total')])])])), []);
});

// ---------------------------------------------------------------- near-duplicate and repeated-logic use the same evidence

const nearBody = (k: string, extra: boolean): string[] => [
  `  process(accountId: string) {`,
  `    const ${k}One = ${k}Load(accountId);`,
  `    ${k}Send(${k}One, '${k}');`,
  `    const ${k}Two = ${k}One.items.filter((x: any) => x.${k}Flag).map((x: any) => ${k}Pick(x, ${k}One));`,
  `    for (const entry of ${k}Two) {`,
  `      ${k}Save(entry, ${k}Two.length);`,
  `      ${k}Count[entry.${k}Id] = (${k}Count[entry.${k}Id] ?? 0) + 1;`,
  `    }`,
  ...(extra ? [`    ${k}Audit(${k}Two, accountId);`] : []),
  `    while (${k}Two.length > 100) {`,
  `      ${k}Two.pop();`,
  `    }`,
  `    return ${k}Two;`,
  `  }`,
];
async function rulesOf(files: Record<string, string>, rule: string): Promise<string[]> {
  const ctx = context(workspace(files));
  return analyzeProject(await indexProject(ctx), ctx.config).findings.filter((f) => f.rule === rule).map((f) => f.key);
}
const nearCase = (leftHeritage: string, rightHeritage: string, root: string): Record<string, string> => ({
  'src/a.ts': ts(root, `export class Left ${leftHeritage} {`, ...nearBody('left', false), '}', `export class Right ${rightHeritage} {`, ...nearBody('left', true), '}'),
});

test('near-duplicate: same-named methods of classes with unrelated or empty bases are reported, overrides of a declared method are not', async () => {
  const unrelated = await rulesOf(nearCase('extends Reader', 'extends Writer', 'class Reader {}\nclass Writer {}'), 'near-duplicate');
  assert.equal(unrelated.length, 1, `different bases: ${JSON.stringify(unrelated)}`);
  const emptyRoot = await rulesOf(nearCase('extends Root', 'extends Root', 'class Root {}'), 'near-duplicate');
  assert.equal(emptyRoot.length, 1, `a common base that declares nothing: ${JSON.stringify(emptyRoot)}`);
  const error = await rulesOf(nearCase('extends Error', 'extends Error', ''), 'near-duplicate');
  assert.equal(error.length, 1, `Error: ${JSON.stringify(error)}`);
  const declared = await rulesOf(nearCase('extends Root', 'extends Root', 'class Root {\n  process(a: string) {\n    return a;\n  }\n}'), 'near-duplicate');
  assert.deepEqual(declared, [], 'Root declares process');
  const iface = await rulesOf(nearCase('implements Job', 'implements Job', 'interface Job {\n  process(a: string): unknown;\n}'), 'near-duplicate');
  assert.deepEqual(iface, [], 'Job declares process');
  const emptyIface = await rulesOf(nearCase('implements Job', 'implements Job', 'interface Job {}'), 'near-duplicate');
  assert.equal(emptyIface.length, 1, 'an empty interface');
  // Plain classes, as before.
  const plain = await rulesOf(nearCase('', '', ''), 'near-duplicate');
  assert.equal(plain.length, 1);
});

const shared = (k: string): string[] => [
  `    const ${k} = fetchAccount(accountId);`,
  `    if (!${k} || ${k}.status === 'closed') {`,
  `      audit('missing', accountId);`,
  `      throw new Error('Account not available: ' + accountId);`,
  `    }`,
  `    const ${k}Owner = ${k}.owner;`,
];
const ownA = (k: string): string[] => [
  `    const ${k}One = ${k}Load(accountId);`,
  `    ${k}Send(${k}One, '${k}');`,
  `    for (const entry of ${k}One.items) {`,
  `      ${k}Save(entry, ${k}One.length);`,
  `    }`,
];
const ownB = (k: string): string[] => [
  `    while (${k}Queue.length > 100) {`,
  `      ${k}Queue.pop();`,
  `    }`,
  `    try {`,
  `      ${k}Done(accountId, ${k}Queue.length);`,
  `    } catch (err) {`,
  `      ${k}Fail(err, ${k}Queue);`,
  `    }`,
  `    ${k}Log(accountId, ${k}Queue.map((q: any) => ${k}Name(q)));`,
];
const repeatedCase = (leftHeritage: string, rightHeritage: string, root: string): Record<string, string> => ({
  'src/svc.ts': 'export const fetchAccount = (id: string) => ({ id, status: "open", owner: "o" });\nexport const audit = (a: string, b: string) => void [a, b];\n',
  'src/a.ts': ts("import { fetchAccount, audit } from './svc';", root, `export class Left ${leftHeritage} {`, '  process(accountId: string) {', ...ownA('left'), ...shared('acct'), '    return 1;', '  }', '}', `export class Right ${rightHeritage} {`, '  process(accountId: string) {', ...shared('acct'), ...ownB('right'), '    return 2;', '  }', '}'),
});

test('repeated-logic: a block shared by same-named methods is reported unless they override one declared method', async () => {
  const unrelated = await rulesOf(repeatedCase('extends Reader', 'extends Writer', 'class Reader {}\nclass Writer {}'), 'repeated-logic');
  assert.equal(unrelated.length, 1, `different bases: ${JSON.stringify(unrelated)}`);
  const emptyRoot = await rulesOf(repeatedCase('extends Root', 'extends Root', 'class Root {}'), 'repeated-logic');
  assert.equal(emptyRoot.length, 1, 'a common base that declares nothing');
  const declared = await rulesOf(repeatedCase('extends Root', 'extends Root', 'class Root {\n  process(a: string) {\n    return a;\n  }\n}'), 'repeated-logic');
  assert.deepEqual(declared, [], 'Root declares process');
  const plain = await rulesOf(repeatedCase('', '', ''), 'repeated-logic');
  assert.equal(plain.length, 1);
});
