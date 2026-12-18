import { createHash } from 'node:crypto';
import type { Node } from '@vscode/tree-sitter-wasm';
import { hasParseError } from './health.js';

export type Range = readonly [start: number, end: number];

export function kids(node: Node | null | undefined): Node[] {
  return node ? node.namedChildren.filter((c): c is Node => c !== null) : [];
}

export const text = (node: Node | null | undefined): string => node?.text ?? '';

// The source text of `node` up to `end`, with comments removed. Signatures are built from this so that a comment
// inside a parameter list or type never becomes part of what is displayed or sent to an external model.
export function codeText(node: Node | null | undefined, source: string, end?: number): string {
  if (!node) return '';
  const stop = end ?? node.endIndex;
  const cuts: Range[] = [];
  // Explicit stack (children pushed in reverse so comments are collected in source order): the tree can be far deeper than the call stack.
  const pending: Node[] = [node];
  for (let n = pending.pop(); n; n = pending.pop()) {
    if (n.startIndex >= stop) continue;
    if (n.type === 'comment') {
      cuts.push([n.startIndex, n.endIndex]);
      continue;
    }
    const children = n.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) pending.push(child);
    }
  }

  let out = '';
  let pos = node.startIndex;
  for (const [from, to] of cuts) {
    out += `${source.slice(pos, from)} `;
    pos = to;
  }
  return out + source.slice(pos, stop);
}

export const rangeOf = (node: Node): Range => [node.startIndex, node.endIndex];

export const within = (index: number, ranges: readonly Range[]): boolean => ranges.some(([start, end]) => index >= start && index < end);

export const lineOf = (node: Node): number => node.startPosition.row + 1;

export function oneLine(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const MIN_BODY_CHARS = 120;

// The part of a syntax node the body normalization reads (a real Tree-sitter node has all of it).
export type BodyNode = { type: string; text: string; startIndex: number; endIndex: number; children: (BodyNode | null)[] };

// A comment that a tool or the runtime acts on, so removing it could change what the code means to them: type-checker and linter
// directives, bundler hints (`/*#__PURE__*/`, `/* webpackChunkName: "x" */`, `/* @vite-ignore */`), JSX pragmas, JSDoc type casts,
// source-map comments, coverage pragmas, and the Python equivalents (`# type: ignore`, `# noqa`, `# fmt: off`, `# pragma: no cover`).
// Such comments are kept in the text that is hashed, so two bodies that differ in one are not called identical.
const DIRECTIVE_COMMENT = new RegExp(
  [
    // JavaScript and TypeScript: `@ts-ignore`, `@jsx`, `@vite-ignore`, `@__PURE__`, `@type {T}` casts, `@license`, ...
    String.raw`@(?:ts-|jsx|flow\b|vite-ignore|__|license|preserve|cc_on|type\b|satisfies\b|refresh|ngInject)`,
    // `#__PURE__`, `# sourceMappingURL=`, `# sourceURL=`
    String.raw`#\s?(?:__|sourceMappingURL|sourceURL)`,
    // linters, formatters, coverage tools, bundler magic comments
    String.raw`(?:eslint|tslint|jshint|jslint|biome|deno-lint|prettier-ignore|istanbul|c8\s|v8\s+ignore|noinspection|\$FlowFixMe)`,
    String.raw`(?:webpack[A-Z]|globals?\s|exported\s)`,
    // Python: `# type: ignore`, `# noqa`, `# pylint:`, `# pragma:`, `# fmt: off`, `# mypy:`, encoding cookies
    String.raw`(?:type\s*:|noqa|pylint\s*:|pragma\s*:|fmt\s*:|mypy\s*:|pyright\s*:|ruff\s*:|flake8|isort\s*:|nosec|pyre-|yapf\s*:|coding\s*[:=]|-\*-)`,
  ]
    .map((alt) => `^${alt}`)
    .join('|'),
  'i',
);

export function isDirectiveComment(raw: string): boolean {
  const inner = raw
    .replace(/^\s*(?:\/\/+|\/\*+|#+)/, '')
    .replace(/\*+\/\s*$/, '')
    .trim();
  return DIRECTIVE_COMMENT.test(inner);
}

// The text of a body with its comments replaced by one space each and whitespace collapsed. Comments are found in the syntax tree,
// not in the text, so the inside of a string, a template literal, a regular expression or JSX text is never taken for one.
// Comments that tools act on (see DIRECTIVE_COMMENT) stay. If a comment node does not match the text at its offsets (a build that
// counts positions differently), nothing is removed: the result is then the plain whitespace-normalized text, which can only
// make fewer bodies equal, never more.
export function normalizedBodyText(body: BodyNode): string {
  const cuts: { from: number; to: number; text: string }[] = [];
  const pending: BodyNode[] = [body];
  for (let n = pending.pop(); n; n = pending.pop()) {
    if (n.type === 'comment') {
      if (!isDirectiveComment(n.text)) cuts.push({ from: n.startIndex - body.startIndex, to: n.endIndex - body.startIndex, text: n.text });
      continue;
    }
    const children = n.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) pending.push(child);
    }
  }
  let source = body.text;
  if (cuts.length > 0) {
    const raw = body.text;
    let out = '';
    let pos = 0;
    let ok = true;
    for (const { from, to, text: commentText } of cuts) {
      if (from < pos || to > raw.length || from >= to || raw.slice(from, to) !== commentText) {
        ok = false;
        break;
      }
      out += `${raw.slice(pos, from)} `;
      pos = to;
    }
    if (ok) source = out + raw.slice(pos);
  }
  return source.replace(/\s+/g, ' ').trim();
}

export function bodyHash(body: Node | null): string | undefined {
  // A body that contains a syntax error was cut short or repaired by the parser: equal hashes would prove nothing.
  if (!body || hasParseError(body)) return undefined;
  const normalized = normalizedBodyText(body);
  if (normalized.length < MIN_BODY_CHARS) return undefined;
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}

export function summarizeNames(names: string[], limit = 10): string {
  const shown = names.slice(0, limit).join(', ');
  return names.length > limit ? `${shown}, …` : shown;
}

const MIN_STRUCT_TOKENS = 40;
// Fewer tokens than this and a function is too small for any similarity to mean something.
const MIN_SKETCH_TOKENS = 24;
export const SKETCH_SIZE = 128;
const MAX_NAMES = 40;
const LITERAL_TOKENS: Record<string, string> = {
  string: 'S', template_string: 'S', number: 'N', integer: 'N', float: 'N', regex: 'R', concatenated_string: 'S',
};
const SKIPPED = new Set(['comment', 'type_annotation', 'type_parameters', 'return_type', 'decorator']);

export type Fingerprint = {
  structHash?: string;
  // Bottom-k sketch of the 3-token shingles of the normalized token sequence, ascending. With fewer than SKETCH_SIZE shingles it is the whole set.
  sketch?: number[];
  tokens: number;
  // Names that are not declared inside the function (imports, globals, outer variables), and the names it calls.
  free: string[];
  calls: string[];
  jsx: boolean;
};

const fnv = (value: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

const isFixedName = (node: Node): boolean => {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'attribute') return parent.childForFieldName('attribute')?.equals(node) === true;
  if (parent.type === 'keyword_argument') return parent.childForFieldName('name')?.equals(node) === true;
  return false;
};

const calleeName = (node: Node): string | undefined => {
  const fn = node.childForFieldName('function');
  if (!fn) return undefined;
  if (fn.type === 'identifier') return fn.text;
  if (fn.type === 'member_expression') return fn.childForFieldName('property')?.text;
  if (fn.type === 'attribute') return fn.childForFieldName('attribute')?.text;
  return undefined;
};

const capped = (names: Set<string>): string[] => [...names].filter((n) => n.length <= 60).sort().slice(0, MAX_NAMES);

// The normalized walk shared by the structural hash and the similarity sketch: names declared inside the function (parameters, locals)
// are replaced by their order of appearance, free names, property names and operators are kept, and literals keep only their kind.
// Two functions that differ only in local naming, literal values or type annotations produce the same tokens; anything
// that changes the shape of the code does not. This compares syntax, never behaviour.
function walk(parts: (Node | null)[], isDeclared: (node: Node) => boolean): { tokens: string[]; free: Set<string>; calls: Set<string>; jsx: boolean } | undefined {
  if (parts.some((part) => hasParseError(part))) return undefined;
  const rename = new Map<string, number>();
  const tokens: string[] = [];
  const free = new Set<string>();
  const calls = new Set<string>();
  let jsx = false;

  const CLOSE = Symbol('close');
  // Explicit stack: a node is followed by a CLOSE marker so the closing token lands after its last descendant, exactly where
  // a recursive walk would emit it. Children are pushed in reverse to keep source order.
  const pending: (Node | typeof CLOSE)[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part) pending.push(part);
  }
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (item === CLOSE) {
      tokens.push(')');
      continue;
    }
    const node = item;
    if (SKIPPED.has(node.type)) continue;
    const literal = LITERAL_TOKENS[node.type];
    if (literal) {
      tokens.push(literal);
      continue;
    }
    if (node.childCount === 0) {
      if (node.type === 'identifier' || node.type === 'shorthand_property_identifier' || node.type === 'shorthand_property_identifier_pattern') {
        const name = node.text;
        // A member name (`owner` in Python's `account.owner`) and a keyword-argument name (`timeout=` in `connect(timeout=5)`) are not
        // variables, even when a local has the same name: renaming them would equate different members and different parameters.
        // (JavaScript has a distinct node type for member names, so this only ever applies to Python.)
        if (isFixedName(node)) {
          tokens.push(`id:${name}`);
          free.add(name);
        } else if (isDeclared(node) || rename.has(name)) {
          if (!rename.has(name)) rename.set(name, rename.size);
          tokens.push(`#${rename.get(name)}`);
        } else {
          tokens.push(`id:${name}`);
          free.add(name);
        }
      } else if (node.isNamed) {
        tokens.push(`${node.type}:${node.text}`);
      } else {
        tokens.push(node.type);
      }
      continue;
    }
    if (node.type.startsWith('jsx_')) jsx = true;
    if (node.type === 'call_expression' || node.type === 'call') {
      const callee = calleeName(node);
      if (callee) calls.add(callee);
    }
    tokens.push(`(${node.type}`);
    pending.push(CLOSE);
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) pending.push(child);
    }
  }
  return { tokens, free, calls, jsx };
}

// Hash of a function's parameters and body (not its name or keyword form) over the normalized tokens.
export function structuralHash(parts: (Node | null)[], isDeclared: (node: Node) => boolean): string | undefined {
  const walked = walk(parts, isDeclared);
  if (!walked || walked.tokens.length < MIN_STRUCT_TOKENS) return undefined;
  return createHash('sha1').update(walked.tokens.join(' ')).digest('hex').slice(0, 12);
}

// Everything the duplicate rules need from one function, from a single walk. `structHash` is the same value structuralHash gives.
export function fingerprint(parts: (Node | null)[], isDeclared: (node: Node) => boolean): Fingerprint | undefined {
  const walked = walk(parts, isDeclared);
  if (!walked) return undefined;
  const { tokens } = walked;
  const result: Fingerprint = { tokens: tokens.length, free: capped(walked.free), calls: capped(walked.calls), jsx: walked.jsx };
  if (tokens.length >= MIN_STRUCT_TOKENS) result.structHash = createHash('sha1').update(tokens.join(' ')).digest('hex').slice(0, 12);
  if (tokens.length >= MIN_SKETCH_TOKENS) {
    const shingles = new Set<number>();
    for (let i = 0; i + 3 <= tokens.length; i++) shingles.add(fnv(`${tokens[i]}\u0001${tokens[i + 1]}\u0001${tokens[i + 2]}`));
    result.sketch = [...shingles].sort((a, b) => a - b).slice(0, SKETCH_SIZE);
  }
  return result;
}

// ---- Repeated logic below the level of a whole function.
// A window is WINDOW_STATEMENTS consecutive statements of one function body, normalized like a whole function (local names by order of
// appearance, literals by kind, free names kept). Two functions that share a window repeat the same logic even though the rest of them
// differs. Windows that carry no logic (repeated assignments, accessor chains, one repeated call) are never recorded.
export const WINDOW_STATEMENTS = 3;
const MIN_WINDOW_TOKENS = 36;
const MAX_WINDOW_SOURCE_STATEMENTS = 80;
export const MAX_WINDOWS = 24;
const CONTROL_FLOW = /^\((?:if_statement|for_statement|for_in_statement|while_statement|do_statement|try_statement|switch_statement|with_statement|match_statement)$/;

export type BlockWindow = { h: string; line: number; end: number };

const VARIABLE_NODES = new Set(['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern']);

// Every name the function declares anywhere: its parameters and every variable bound in its body. A run of statements refers to such
// names whether the run declares them or an earlier statement or the parameter list does, so all of them are renamed by order of
// appearance inside the run. Imported, global and called names are never declared here and stay as written, and so do member names.
// The set is a bound on what is normalized: a name that is declared in the function is a local of the function in both languages.
export function localNames(parts: (Node | null)[], isDeclared: (node: Node) => boolean): Set<string> {
  const names = new Set<string>();
  const pending: Node[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part) pending.push(part);
  }
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.childCount === 0) {
      if (VARIABLE_NODES.has(node.type) && !isFixedName(node) && isDeclared(node)) names.add(node.text);
      continue;
    }
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) pending.push(child);
    }
  }
  return names;
}

export function blockWindows(statements: Node[], isDeclared: (node: Node) => boolean, locals: ReadonlySet<string> = new Set()): { windows: BlockWindow[]; truncated: boolean } {
  const declared = (node: Node): boolean => isDeclared(node) || locals.has(node.text);
  const usable = statements.filter((s) => s.type !== 'comment');
  const windows: BlockWindow[] = [];
  let truncated = usable.length > MAX_WINDOW_SOURCE_STATEMENTS;
  const limit = Math.min(usable.length, MAX_WINDOW_SOURCE_STATEMENTS);
  // A window that is the whole body is the function-level hash's job; only proper sub-sequences are recorded.
  for (let i = 0; i + WINDOW_STATEMENTS <= limit; i++) {
    const part = usable.slice(i, i + WINDOW_STATEMENTS);
    if (part.length === usable.length) break;
    const walked = walk(part, declared);
    if (!walked || walked.tokens.length < MIN_WINDOW_TOKENS) continue;
    const control = walked.tokens.some((t) => CONTROL_FLOW.test(t));
    if (!(control ? walked.calls.size >= 1 : walked.calls.size >= 2)) continue;
    if (windows.length >= MAX_WINDOWS) {
      truncated = true;
      break;
    }
    windows.push({ h: createHash('sha1').update(walked.tokens.join(' ')).digest('hex').slice(0, 12), line: lineOf(part[0]), end: lineOf(part[part.length - 1]) + (part[part.length - 1].endPosition.row - part[part.length - 1].startPosition.row) });
  }
  return { windows, truncated };
}

const docLines = (raw: string): string[] =>
  raw
    .replace(/^\s*(?:\/\*+|\/\/+|#+|"""|\'\'\')/, '')
    .replace(/(?:\*+\/|"""|\'\'\')\s*$/, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\*+|\/\/+|#+)\s?/, '').trim())
    .filter((l) => l && !l.startsWith('@') && !/^eslint|^prettier|^ts-|^istanbul/i.test(l));

const cleanDoc = (raw: string): string | undefined => {
  const first = docLines(raw).join(' ').match(/^.*?(?:[.!?](?=\s|$)|$)/)?.[0] ?? '';
  const doc = oneLine(first.trim(), 160);
  return doc.length >= 8 ? doc : undefined;
};

// Sentences of a doc comment that state a rule someone generating code must keep: a safety or security requirement, a
// precondition, a business rule, an error contract or a warning. The summary (first sentence) is kept separately in `doc`
// and is cut at 160 characters; these keep what the summary alone would lose ("must never be called with unsanitized input"
// on the second line). They are stored on the symbol so that context compression can never drop them.
const RULE_SENTENCE =
  /\b(?:must|must not|mustn't|never|always|do not|don't|should not|shouldn't|only|unsafe|unsanitized|unvalidated|untrusted|sanitiz\w*|security|insecure|dangerous|deprecated|warning|caution|careful|invariant|precondition|requires?|required|idempotent|thread[- ]safe|not thread[- ]safe|throws?|raises?|side[- ]effects?|business rule|compliance|gdpr|pii|audit|secrets?|passwords?|credentials?|rate[- ]limit\w*|irreversible|destructive|transaction\w*)\b/i;
export const isRuleText = (sentence: string): boolean => RULE_SENTENCE.test(sentence);
export const MAX_NOTES = 4;
export const MAX_NOTE_CHARS = 200;

export function ruleSentences(raw: string): string[] | undefined {
  const text = docLines(raw).join(' ');
  const notes: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const clean = oneLine(sentence, MAX_NOTE_CHARS);
    if (clean.length < 12 || !RULE_SENTENCE.test(clean)) continue;
    if (!notes.includes(clean)) notes.push(clean);
    if (notes.length >= MAX_NOTES) break;
  }
  return notes.length > 0 ? notes : undefined;
}

// The comment that sits directly above a declaration (or above its `export` wrapper): a JSDoc block or `//` line.
function leadingCommentNode(node: Node): Node | undefined {
  const target = node.parent?.type === 'export_statement' ? node.parent : node;
  const prev = target.previousSibling;
  if (prev?.type !== 'comment' || prev.endPosition.row < target.startPosition.row - 1) return undefined;
  if (/^\/\/\s*(?:@ts-|eslint|prettier|istanbul|#region|#endregion)/.test(prev.text)) return undefined;
  return prev;
}

export function leadingComment(node: Node): string | undefined {
  const comment = leadingCommentNode(node);
  return comment ? cleanDoc(comment.text) : undefined;
}

// Consecutive comment lines directly above a declaration (a `//` paragraph is one comment node per line).
export function leadingNotes(node: Node): string[] | undefined {
  const last = leadingCommentNode(node);
  if (!last) return undefined;
  const parts: string[] = [last.text];
  let current: Node = last;
  for (let i = 0; i < 40; i++) {
    const before = current.previousSibling;
    if (before?.type !== 'comment' || before.endPosition.row < current.startPosition.row - 1) break;
    if (/^\/\/\s*(?:@ts-|eslint|prettier|istanbul|#region|#endregion)/.test(before.text)) break;
    parts.unshift(before.text);
    current = before;
  }
  const joined = parts.join('\n');
  return ruleSentences(joined);
}

// A Python docstring: the first statement of a function or class body when it is a bare string.
export function docstring(def: Node): string | undefined {
  const first = def.childForFieldName('body')?.namedChildren[0];
  if (first?.type !== 'expression_statement') return undefined;
  const str = first.namedChildren[0];
  return str?.type === 'string' ? cleanDoc(str.text) : undefined;
}

export function docstringNotes(def: Node): string[] | undefined {
  const first = def.childForFieldName('body')?.namedChildren[0];
  if (first?.type !== 'expression_statement') return undefined;
  const str = first.namedChildren[0];
  return str?.type === 'string' ? ruleSentences(str.text) : undefined;
}
