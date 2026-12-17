import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { MAX_UNITS_PER_FILE, measureComplexity } from '../src/core/ast/complexity.js';
import { parseCachedInfo } from '../src/core/ast/cached-info.js';
import { loadLanguages, parseFile } from '../src/core/ast/parser.js';
import type { FileInfo, Lang } from '../src/core/ast/types.js';

before(async () => {
  await loadLanguages(['typescript', 'tsx', 'javascript', 'python']);
});

const measure = (lang: Lang, path: string, source: string): Record<string, number> => {
  const info = parseFile(path, lang, source);
  assert.ok(info?.complexity, `no complexity for ${path}`);
  return Object.fromEntries(info.complexity.functions.map((f) => [f.name, f.cc]));
};

test('a function with no decision has complexity 1, and each documented JavaScript construct adds exactly one', () => {
  const cc = measure(
    'typescript',
    'a.ts',
    [
      'export function plain(a) { return a; }',
      'export function ifs(a) { if (a) { return 1; } else if (a === 2) { return 2; } return 3; }',
      'export function loops(a) { for (let i = 0; i < 1; i++) {} for (const x of a) {} for (const k in a) {} while (a) { break; } do { a = 0; } while (a); }',
      'export function sw(a) { switch (a) { case 1: return 1; case 2: return 2; default: return 0; } }',
      'export function trap(a) { try { a(); } catch (e) { return 1; } finally { a = 0; } return a ? 1 : 2; }',
      'export function logic(a, b) { return (a && b) || (a ?? b); }',
      'export function assign(a) { a ||= 1; a &&= 2; a ??= 3; return a; }',
      'export function ignored(a = 1, b?) { return a?.b?.c + (await_(b)); }',
    ].join('\n'),
  );
  assert.equal(cc.plain, 1);
  assert.equal(cc.ifs, 3, 'if + else if');
  assert.equal(cc.loops, 6, 'for, for-of, for-in, while, do-while');
  assert.equal(cc.sw, 3, 'two cases, default is not counted');
  assert.equal(cc.trap, 3, 'catch and ?: count, try and finally do not');
  assert.equal(cc.logic, 4, '&&, ||, ??');
  assert.equal(cc.assign, 4, '||=, &&=, ??=');
  assert.equal(cc.ignored, 1, 'default parameters and optional chaining are not counted');
});

test('methods, class fields, bound arrows and object methods are units; their names say where they are', () => {
  const cc = measure(
    'typescript',
    'b.ts',
    [
      'class K {',
      '  m(a) { return a ? 1 : 2; }',
      '  n = (z) => z || 1;',
      '  get g() { return 1; }',
      '  declare(): void;',
      '}',
      'const obj = { run(a) { return a && 1; }, go: (b) => b ? 1 : 0 };',
      'const arrow = (x) => { if (x) { return 1; } return 0; };',
    ].join('\n'),
  );
  assert.deepEqual(cc, { 'K.m': 2, 'K.n': 2, 'K.g': 1, run: 2, go: 2, arrow: 2 });
});

test('a nested named function is its own unit; an anonymous callback counts toward the function that contains it', () => {
  const cc = measure(
    'javascript',
    'c.js',
    ['function outer(list) {', '  function inner(v) { return v || 1; }', '  return list.map((q) => (q > 0 ? q : -q)).filter((q) => q && inner(q));', '}'].join('\n'),
  );
  assert.equal(cc.outer, 1 + 1 + 1, 'the ternary and the && of the two callbacks, but not inner\'s ||');
  assert.equal(cc['outer.inner'], 2);
});

test('a free-standing anonymous function (a route handler) is reported, not dropped', () => {
  const cc = measure('javascript', 'd.js', "app.get('/', (req, res) => { if (req.a) res.send(1); });");
  assert.deepEqual(cc, { '(anonymous)': 2 });
});

test('the same constructs are measured in TSX, and JSX conditionals count', () => {
  const info = parseFile('e.tsx', 'tsx', 'export const View = ({ a, b }: { a: boolean; b: boolean }) => <div>{a && <span />}{b ? <i /> : null}</div>;\n');
  assert.deepEqual(info?.complexity?.functions.map((f) => [f.name, f.cc]), [['View', 3]]);
});

test('Python: if, elif, loops, except, conditional expression, and/or, comprehension clauses and match cases', () => {
  const cc = measure(
    'python',
    'a.py',
    [
      'def f(a, b):',
      '    if a and b or a:',
      '        pass',
      '    elif b:',
      '        pass',
      '    for i in range(3):',
      '        while i:',
      '            break',
      '    xs = [i for i in range(3) if i]',
      '    try:',
      '        pass',
      '    except ValueError:',
      '        pass',
      '    return 1 if a else 2',
      '',
      'class C:',
      '    def m(self, v):',
      '        match v:',
      '            case 1:',
      '                return 1',
      '            case _:',
      '                return 0',
      '        def inner():',
      '            return lambda q: q or 1',
      '    async def n(self):',
      '        pass',
    ].join('\n'),
  );
  assert.equal(cc.f, 11);
  assert.equal(cc['C.m'], 2, 'case 1 counts, the wildcard does not; inner is separate');
  assert.equal(cc['C.m.inner'], 2, 'the lambda is part of inner');
  assert.equal(cc['C.n'], 1);
});

test('line ranges are the function\'s own, and the list is sorted by line', () => {
  const info = parseFile('f.ts', 'typescript', 'export function a() {\n  return 1;\n}\n\nexport function b() {\n  return 2;\n}\n');
  assert.deepEqual(info?.complexity?.functions.map((f) => [f.name, f.line, f.end]), [['a', 1, 3], ['b', 5, 7]]);
});

test('a function in a file with syntax errors is flagged partial where the damage is inside it, and the file keeps its parse record', () => {
  const info = parseFile('g.ts', 'typescript', 'export function good(a) { return a ? 1 : 2; }\nexport function bad(a) { if (a) { return (1 + ; }\n');
  assert.ok(info?.parse, 'the file is recorded as damaged');
  assert.equal(info.complexity?.functions.find((f) => f.name === 'good')?.partial, undefined);
  assert.ok(info.complexity?.functions.some((f) => f.name === 'bad' && f.partial === true));
});

test('a language that is not measured gets no value at all, never an estimate', () => {
  const root = { type: 'program', children: [] } as unknown as Parameters<typeof measureComplexity>[0]['root'];
  assert.equal(measureComplexity({ root, lang: 'ruby' as Lang }), undefined);
});

test('a file with more units than the limit keeps the first ones and says so', () => {
  const source = Array.from({ length: MAX_UNITS_PER_FILE + 5 }, (_, i) => `function f${String(i).padStart(5, '0')}() { return ${i}; }`).join('\n');
  const info = parseFile('h.js', 'javascript', source);
  assert.equal(info?.complexity?.functions.length, MAX_UNITS_PER_FILE);
  assert.equal(info?.complexity?.truncated, true);
});

test('cached results: a result with complexity is accepted, a malformed complexity record is not, and an older result without it still is', () => {
  const base: FileInfo = { path: 'a.ts', lang: 'typescript', bytes: 1, lines: 1, symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false };
  const ok = (extra: Record<string, unknown>): boolean => parseCachedInfo(JSON.stringify({ ...base, ...extra }), 'a.ts') !== null;
  assert.equal(ok({}), true);
  assert.equal(ok({ complexity: { functions: [{ name: 'f', kind: 'function', line: 1, end: 2, cc: 3 }] } }), true);
  assert.equal(ok({ complexity: { functions: [{ name: 'f', kind: 'function', line: 1, end: 2, cc: 0 }] } }), false, 'complexity starts at 1');
  assert.equal(ok({ complexity: { functions: [{ name: 'f', kind: 'lambda', line: 1, end: 2, cc: 1 }] } }), false);
  assert.equal(ok({ complexity: { functions: [{ name: 'f', kind: 'function', line: 5, end: 2, cc: 1 }] } }), false, 'a function cannot end before it starts');
  assert.equal(ok({ complexity: { functions: 'many' } }), false);
  assert.equal(ok({ complexity: { functions: Array.from({ length: 1001 }, () => ({ name: 'f', kind: 'function', line: 1, end: 1, cc: 1 })) } }), false);
});

test('Python lambdas: module-level, assigned and class-attribute lambdas are units; a nested anonymous lambda counts toward its function', () => {
  const cc = measure(
    'python',
    'l.py',
    [
      'f = lambda a, b: a if a and b else b',
      'g = lambda x: x',
      'sorted([1, 2], key=lambda v: v or 0)',
      'def outer(p):',
      '    h = lambda q: q or 1',
      '    return sorted([p], key=lambda r: r if r else 0)',
      'class K:',
      '    attr = lambda self: self or 1',
      'def deep(z):',
      '    return (lambda a: (lambda b: b or a)(z))(z or 1)',
    ].join('\n'),
  );
  assert.equal(cc.f, 3, 'conditional expression and the `and`');
  assert.equal(cc.g, 1);
  assert.equal(cc['(anonymous)'], 2, 'a free-standing lambda passed as an argument at module level');
  assert.equal(cc.outer, 2, 'the key lambda is part of outer; the assigned lambda is not');
  assert.equal(cc['outer.h'], 2, 'an assigned lambda inside a function is its own unit');
  assert.equal(cc['K.attr'], 2);
  assert.equal(cc.deep, 3, 'base 1, the `or` in the call argument and the `or` inside the nested anonymous lambda');
});
