import type { Node } from '@vscode/tree-sitter-wasm';
import { hasParseError } from './health.js';
import type { ParseInput } from './parser.js';
import type { ComplexityInfo, FunctionMetric, Lang } from './types.js';
import { lineOf } from './util.js';

// Cyclomatic complexity (McCabe) measured on the Tree-sitter syntax tree, per function-like unit.
//
// WHAT IS COUNTED. A unit starts at 1. Every construct below adds 1, wherever it occurs inside the unit's own body:
//   JavaScript / TypeScript / TSX   if (an `else if` is its own `if`), for, for...in, for...of, while, do...while, every `case` label
//                                   of a switch (not `default`), catch, `a ? b : c`, `&&`, `||`, `??`, and the assignments `&&=`, `||=`, `??=`.
//   Python                          if, elif, for, while, except (and except*), `x if c else y`, `and`, `or`, every `for` and every `if` of a
//                                   comprehension or generator expression, and every `case` of a match statement except the wildcard `case _`.
//
// WHAT IS NOT COUNTED. try/finally, else, default, with, await, `?.` and default parameter values (they hide a branch, but the
// metric would no longer be the classical decision-point count), early returns and `throw` (a function with several exits is not
// penalised for them), and anything in a type position (conditional types, unions).
//
// WHAT A UNIT IS. A function declaration, a method, or a function expression or arrow function that is bound to a name (a variable,
// an object key, a class field, an assignment target). The decisions of a nested unit belong to the nested unit, not to the unit that
// contains it. An anonymous function (a callback passed as an argument, an IIFE) is not a unit of its own when it sits inside another
// unit: its decisions count toward the enclosing unit, because it is part of that unit's flow. An anonymous function with no enclosing
// unit (a route handler registered at module level) is reported as its own unit named `(anonymous)`. Python `lambda` follows the same
// rules: bound to a name it is a unit of kind `arrow` named after its target, free-standing it is `(anonymous)`, and inside a function
// it counts toward that function (an assigned lambda inside a function is its own unit, like a bound arrow in JavaScript). Code outside every function
// (module top level, class bodies, Python module and class bodies) is not measured.
//
// LIMITS. This is a count of decision points in the syntax tree. It is not cognitive complexity, it does not look at nesting, it does
// not evaluate conditions, and it cannot see branching hidden behind a call, a dynamic dispatch or a framework convention. A unit
// whose tree contains a parse error is flagged `partial`: its true complexity may be higher. Only the languages listed above are
// measured; any other language has no complexity at all (never an estimate).

export const COMPLEXITY_LANGUAGES: readonly Lang[] = ['typescript', 'tsx', 'javascript', 'python'];

// Units kept per file. A generated file with thousands of tiny functions would otherwise make one cached result very large.
export const MAX_UNITS_PER_FILE = 1000;

const JS_FUNCTION = new Set(['function_declaration', 'generator_function_declaration', 'function_expression', 'function', 'generator_function', 'arrow_function', 'method_definition']);
const JS_CLASS = new Set(['class_declaration', 'abstract_class_declaration', 'class']);
const JS_BRANCH = new Set(['if_statement', 'for_statement', 'for_in_statement', 'while_statement', 'do_statement', 'switch_case', 'catch_clause', 'ternary_expression']);
const JS_LOGICAL = new Set(['&&', '||', '??']);
const JS_LOGICAL_ASSIGN = new Set(['&&=', '||=', '??=']);
const PY_BRANCH = new Set(['if_statement', 'elif_clause', 'for_statement', 'while_statement', 'except_clause', 'except_group_clause', 'conditional_expression', 'for_in_clause', 'if_clause']);

type Unit = { name: string; kind: FunctionMetric['kind']; node: Node; cc: number };
type Frame = { node: Node; unit: Unit | null; cls: string | null };

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 80);
const textOf = (node: Node | null | undefined): string => (node ? clean(node.text) : '');

// The name a function expression or arrow function was bound to, or undefined when it is anonymous.
function boundName(fn: Node): string | undefined {
  const own = fn.childForFieldName('name');
  if (own && fn.type !== 'arrow_function') return textOf(own) || undefined;
  const parent = fn.parent;
  if (!parent) return undefined;
  if (parent.type === 'variable_declarator' && parent.childForFieldName('value')?.equals(fn)) {
    const name = parent.childForFieldName('name');
    return name?.type === 'identifier' ? textOf(name) : undefined;
  }
  if (parent.type === 'assignment_expression' && parent.childForFieldName('right')?.equals(fn)) return textOf(parent.childForFieldName('left')) || undefined;
  if (parent.type === 'pair' && parent.childForFieldName('value')?.equals(fn)) return textOf(parent.childForFieldName('key')) || undefined;
  if ((parent.type === 'public_field_definition' || parent.type === 'field_definition') && parent.childForFieldName('value')?.equals(fn)) {
    return textOf(parent.childForFieldName('name') ?? parent.childForFieldName('property')) || undefined;
  }
  return undefined;
}

function jsUnit(node: Node, cls: string | null, outer: Unit | null): Unit | null {
  let name: string | undefined;
  let kind: FunctionMetric['kind'];
  if (node.type === 'method_definition') {
    name = textOf(node.childForFieldName('name')) || undefined;
    if (!name || !node.childForFieldName('body')) return null;
    kind = 'method';
  } else if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
    name = textOf(node.childForFieldName('name')) || 'default';
    kind = 'function';
  } else {
    name = boundName(node);
    kind = name ? (node.type === 'arrow_function' ? 'arrow' : 'function') : 'anonymous';
  }
  if (kind === 'anonymous') {
    // A callback inside a unit is part of that unit. Only a free-standing anonymous function becomes a unit.
    if (outer) return null;
    name = '(anonymous)';
  }
  const inClass = cls !== null && (kind === 'method' || (kind !== 'anonymous' && node.parent?.type.endsWith('field_definition') === true));
  const base = inClass ? `${cls}.${name}` : (name as string);
  return { name: outer && kind !== 'anonymous' ? `${outer.name}.${base}` : base, kind, node, cc: 1 };
}

// A Python lambda follows the same rule as a JavaScript anonymous function. One bound to a name (`f = lambda x: ...`, `self.f = lambda: ...`,
// a class attribute) is a unit named after its target; a free-standing one (module level, a default argument, a call argument with no
// enclosing function) is reported as `(anonymous)`; one inside a function is part of that function and is not a unit.
function pyLambdaUnit(node: Node, cls: string | null, outer: Unit | null): Unit | null {
  const parent = node.parent;
  let name: string | undefined;
  if (parent?.type === 'assignment' && parent.childForFieldName('right')?.equals(node)) {
    const left = parent.childForFieldName('left');
    if (left && (left.type === 'identifier' || left.type === 'attribute')) name = textOf(left) || undefined;
  }
  if (!name) return outer ? null : { name: '(anonymous)', kind: 'anonymous', node, cc: 1 };
  const base = cls !== null && outer === null ? `${cls}.${name}` : name;
  return { name: outer ? `${outer.name}.${base}` : base, kind: 'arrow', node, cc: 1 };
}

function pyUnit(node: Node, cls: string | null, outer: Unit | null): Unit {
  const name = textOf(node.childForFieldName('name')) || '(anonymous)';
  const base = cls !== null ? `${cls}.${name}` : name;
  return { name: outer ? `${outer.name}.${base}` : base, kind: cls !== null ? 'method' : 'function', node, cc: 1 };
}

const isWildcardCase = (node: Node): boolean => {
  const patterns = node.namedChildren.filter((c): c is Node => c !== null && c.type === 'case_pattern');
  return patterns.length === 1 && patterns[0].text.trim() === '_' && node.childForFieldName('guard') === null;
};

// Iterative: syntax trees can be deeper than the call stack. Bounded by the tree-size budget the parser already enforced.
export function measureComplexity({ root, lang }: Pick<ParseInput, 'root' | 'lang'>): ComplexityInfo | undefined {
  if (!COMPLEXITY_LANGUAGES.includes(lang)) return undefined;
  const python = lang === 'python';
  const units: Unit[] = [];
  const stack: Frame[] = [{ node: root, unit: null, cls: null }];

  for (let frame = stack.pop(); frame; frame = stack.pop()) {
    const { node } = frame;
    let { unit, cls } = frame;
    const type = node.type;

    if (python ? type === 'function_definition' || type === 'lambda' : JS_FUNCTION.has(type)) {
      const made = python ? (type === 'lambda' ? pyLambdaUnit(node, cls, unit) : pyUnit(node, cls, unit)) : jsUnit(node, cls, unit);
      if (made) {
        units.push(made);
        unit = made;
        // A class name applies to the methods directly inside the class, not to what is declared inside a method.
        cls = null;
      }
    } else if (python ? type === 'class_definition' : JS_CLASS.has(type)) {
      cls = textOf(node.childForFieldName('name')) || '(anonymous class)';
    } else if (unit) {
      if (python) {
        if (PY_BRANCH.has(type)) unit.cc++;
        else if (type === 'boolean_operator') unit.cc++;
        else if (type === 'case_clause' && !isWildcardCase(node)) unit.cc++;
      } else if (JS_BRANCH.has(type)) {
        unit.cc++;
      } else if (type === 'binary_expression') {
        if (JS_LOGICAL.has(node.childForFieldName('operator')?.text ?? '')) unit.cc++;
      } else if (type === 'augmented_assignment_expression') {
        if (JS_LOGICAL_ASSIGN.has(node.childForFieldName('operator')?.text ?? '')) unit.cc++;
      }
    }

    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push({ node: child, unit, cls });
    }
  }

  const functions: FunctionMetric[] = units
    .map((u): FunctionMetric => ({
      name: u.name,
      kind: u.kind,
      line: lineOf(u.node),
      end: u.node.endPosition.row + 1,
      cc: u.cc,
      ...(hasParseError(u.node) ? { partial: true as const } : {}),
    }))
    .sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.cc - b.cc);

  return functions.length > MAX_UNITS_PER_FILE ? { functions: functions.slice(0, MAX_UNITS_PER_FILE), truncated: true } : { functions };
}
