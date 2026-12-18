import { symbolKey } from './identity.js';
import { compareText } from '../../utils/text.js';
import { estimateTokens } from '../../utils/tokens.js';
import type { Graph } from '../ast/analysis.js';
import type { FileInfo, Sym, SymbolKind } from '../ast/types.js';
import type { RankedSymbol } from './ranking.js';
import type { UsageIndex } from './usage.js';

// Dependency-aware selection: given the symbols that matched a request, find what the generated code will need next to them.
//   - the types, interfaces, enums and classes that appear in their signatures (the contracts),
//   - the helpers they call, declared in the same file or imported from another indexed file,
//   - a few callers, because changing a signature means updating them.
// It follows references only as far as `depth`, stops when the token budget is spent, and keeps a visited set so a cycle (a
// calls b calls a, or a type that mentions itself) can never put the same symbol into the context twice. Everything counted
// as left out is reported. A reference that cannot be resolved to an indexed declaration is reported as unresolved and is never
// invented.

export type DependencyKind = 'type' | 'helper';

export type Dependency = {
  kind: DependencyKind;
  key: string;
  name: string;
  file: string;
  line: number;
  symbolKind: SymbolKind;
  signature: string;
  exported: boolean;
  doc?: string;
  notes: string[];
  bodyHash?: string;
  structHash?: string;
  // The contract facts the duplicate check compares before it treats two dependencies as one.
  params?: string[];
  returns?: string;
  async?: boolean;
  tokens?: number;
  depth: number;
  // Key of the symbol that referenced it, and the plain-language reason.
  requiredBy: string;
  reason: string;
};

export type SelectedCaller = {
  of: string;
  file: string;
  symbols: string[];
  // symbolKey of the first mentioning symbol (the one `signature` describes), so a caller that is an overload or a redeclaration is not
  // mistaken for the first declaration of its name.
  key?: string;
  signature?: string;
};

export type UnresolvedRef = { name: string; usedBy: string; reason: 'external-package' | 'not-in-index'; source?: string };

export type DependencyOmissions = {
  overBudget: number;
  depthLimit: number;
  perRootCap: number;
  // References skipped because the symbol was already selected: this is what keeps cycles and shared helpers from repeating.
  alreadyIncluded: number;
  callers: number;
};

export type DepSelection = {
  dependencies: Dependency[];
  callers: SelectedCaller[];
  unresolved: UnresolvedRef[];
  omitted: DependencyOmissions;
  depthReached: number;
};

export type DepOptions = { depth?: number; budgetTokens: number; perRoot?: number; callersPerRoot?: number };

export const DEFAULT_DEPTH = 2;
export const DEFAULT_PER_ROOT = 8;
export const DEFAULT_CALLERS_PER_ROOT = 2;
const MAX_REEXPORT_HOPS = 3;
const MAX_UNRESOLVED = 20;

const TYPE_KINDS = new Set<SymbolKind>(['type', 'interface', 'enum', 'class']);
const HELPER_KINDS = new Set<SymbolKind>(['function', 'class', 'const']);

// Global and built-in type names that are never project declarations.
const BUILTIN_TYPES = new Set([
  'Promise', 'Array', 'Record', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract',
  'NonNullable', 'ReturnType', 'Parameters', 'Awaited', 'InstanceType', 'Date', 'Error', 'String', 'Number', 'Boolean', 'Object', 'Function',
  'Symbol', 'RegExp', 'Buffer', 'Uint8Array', 'ArrayBuffer', 'Iterable', 'Iterator', 'AsyncIterable', 'AsyncIterator', 'ReadonlyArray',
  'ReadonlyMap', 'ReadonlySet', 'Uppercase', 'Lowercase', 'Capitalize', 'Uncapitalize', 'Callable', 'Optional', 'List', 'Dict', 'Tuple',
  'Union', 'Any', 'Type', 'Self', 'True', 'False', 'None', 'URL', 'Response', 'Request', 'Headers', 'AbortSignal',
]);
const IDENTIFIER_CALLS_IGNORED = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'typeof', 'await', 'super', 'this', 'require', 'import']);


type Node = { file: FileInfo; sym: Sym; depth: number; root: string };

function typeNames(sym: Sym): string[] {
  const text = [sym.signature, ...(sym.params ?? []), sym.returns ?? ''].join(' ');
  const names = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Za-z0-9_]+\b/g)) {
    if (match[0] !== sym.name && !BUILTIN_TYPES.has(match[0])) names.add(match[0]);
  }
  return [...names].sort(compareText);
}

function helperNames(sym: Sym): string[] {
  const names = new Set<string>([...(sym.free ?? []), ...(sym.calls ?? [])]);
  names.delete(sym.name);
  return [...names].filter((n) => n.length >= 2 && !IDENTIFIER_CALLS_IGNORED.has(n) && !/^[A-Z][A-Z0-9_]*$/.test(n)).sort(compareText);
}

export function selectDependencies(roots: RankedSymbol[], files: FileInfo[], usage: UsageIndex, graph: Graph, options: DepOptions): DepSelection {
  const maxDepth = Math.max(0, options.depth ?? DEFAULT_DEPTH);
  const perRoot = options.perRoot ?? DEFAULT_PER_ROOT;
  const callersPerRoot = options.callersPerRoot ?? DEFAULT_CALLERS_PER_ROOT;
  const byPath = new Map(files.map((f) => [f.path, f]));
  const popularity = new Map(graph.nodes.map((n) => [n.id, n.importedBy]));

  const declared = new Map<string, Map<string, Sym[]>>();
  const declarations = (file: FileInfo): Map<string, Sym[]> => {
    let map = declared.get(file.path);
    if (!map) {
      map = new Map();
      for (const sym of file.symbols) if (sym.kind !== 'reexport') map.set(sym.name, [...(map.get(sym.name) ?? []), sym]);
      declared.set(file.path, map);
    }
    return map;
  };
  const find = (file: FileInfo, name: string, kinds: Set<SymbolKind>): Sym | undefined => {
    const candidates = (declarations(file).get(name) ?? []).filter((s) => kinds.has(s.kind));
    return candidates.find((s) => s.exportName) ?? candidates[0];
  };

  // Where `name`, used inside `from`, is declared: in the file itself, or in the module it is imported from (following re-exports).
  type Found = { file: FileInfo; sym: Sym } | { unresolved: UnresolvedRef['reason']; source?: string } | undefined;
  const locate = (from: FileInfo, name: string, kinds: Set<SymbolKind>): Found => {
    const local = find(from, name, kinds);
    if (local) return { file: from, sym: local };
    const binding = usage.bindingOf(from.path, name);
    if (!binding) return undefined;
    if (!binding.file) return { unresolved: /^[./]/.test(binding.spec) || usage.isLocalImport(from.path, binding.spec) ? 'not-in-index' : 'external-package', source: binding.spec };
    // Follow the binding to its declaration: the exported name may differ from the local one (`import { a as b }`, a default import), and
    // the module may only re-export it (`export *`, `export { a } from`), through several levels. A visited set makes a re-export cycle end.
    const imported = binding.imported ?? name;
    const seen = new Set<string>();
    const hits = new Map<string, { file: FileInfo; sym: Sym }>();
    const visit = (file: string, wanted: string, hops: number): void => {
      const marker = `${file}\u0000${wanted}`;
      if (seen.has(marker) || hops > MAX_REEXPORT_HOPS) return;
      seen.add(marker);
      const target = byPath.get(file);
      if (!target) return;
      const own = (declarations(target).get(wanted === 'default' ? '' : wanted) ?? []).concat(wanted === 'default' ? target.symbols.filter((s) => s.kind !== 'reexport' && s.exportName === 'default') : []).filter((s) => kinds.has(s.kind));
      const direct = own.find((s) => s.exportName === wanted || (wanted !== 'default' && s.name === wanted)) ?? own[0];
      if (direct) {
        hits.set(symbolKey(target, direct), { file: target, sym: direct });
        return;
      }
      for (const edge of usage.reexportsOf(file, wanted)) if (edge.target) visit(edge.target, edge.exported === '*' ? wanted : edge.imported, hops + 1);
    };
    visit(binding.file, imported, 0);
    if (hits.size === 1) return [...hits.values()][0];
    // Zero hits: the module is indexed but no declaration of that name could be followed. Several hits: two different declarations
    // of one name are reachable, so none is guessed. Either way it is reported, never silently dropped.
    return { unresolved: 'not-in-index', source: binding.spec };
  };

  const omitted: DependencyOmissions = { overBudget: 0, depthLimit: 0, perRootCap: 0, alreadyIncluded: 0, callers: 0 };
  const dependencies: Dependency[] = [];
  const unresolved: UnresolvedRef[] = [];
  const visited = new Set<string>();
  const perRootCount = new Map<string, number>();
  let used = 0;
  let depthReached = 0;

  const queue: Node[] = [];
  for (const root of roots) {
    const key = symbolKey(root.file, root.sym);
    if (visited.has(key)) continue;
    visited.add(key);
    queue.push({ file: root.file, sym: root.sym, depth: 0, root: key });
  }

  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    const from = symbolKey(node.file, node.sym);
    const refs: { kind: DependencyKind; name: string }[] = [
      ...typeNames(node.sym).map((name) => ({ kind: 'type' as const, name })),
      ...helperNames(node.sym).map((name) => ({ kind: 'helper' as const, name })),
    ];

    for (const ref of refs) {
      const found = locate(node.file, ref.name, ref.kind === 'type' ? TYPE_KINDS : HELPER_KINDS);
      if (!found) continue;
      if (!('sym' in found)) {
        // Only a type-looking name that is imported but cannot be followed is worth reporting; unknown identifiers are not.
        if ((ref.kind === 'type' || found.unresolved === 'not-in-index') && unresolved.length < MAX_UNRESOLVED && !unresolved.some((u) => u.name === ref.name && u.usedBy === from)) unresolved.push({ name: ref.name, usedBy: from, reason: found.unresolved, source: found.source });
        continue;
      }
      const key = symbolKey(found.file, found.sym);
      if (visited.has(key)) {
        omitted.alreadyIncluded++;
        continue;
      }
      if (node.depth + 1 > maxDepth) {
        omitted.depthLimit++;
        continue;
      }
      if ((perRootCount.get(node.root) ?? 0) >= perRoot) {
        omitted.perRootCap++;
        continue;
      }
      const reason = ref.kind === 'type' ? `appears in the signature of ${node.sym.name}` : `${node.sym.name} uses it`;
      const cost = estimateTokens(`${found.file.path}:${found.sym.line} ${found.sym.signature} ${reason} ${found.sym.doc ?? ''} ${(found.sym.notes ?? []).join(' ')}`) + 6;
      if (used + cost > options.budgetTokens) {
        omitted.overBudget++;
        continue;
      }
      used += cost;
      visited.add(key);
      perRootCount.set(node.root, (perRootCount.get(node.root) ?? 0) + 1);
      depthReached = Math.max(depthReached, node.depth + 1);
      const sym = found.sym;
      dependencies.push({
        kind: ref.kind,
        key,
        name: sym.name,
        file: found.file.path,
        line: sym.line,
        symbolKind: sym.kind,
        signature: sym.signature,
        exported: Boolean(sym.exportName),
        ...(sym.doc ? { doc: sym.doc } : {}),
        notes: sym.notes ?? [],
        ...(sym.bodyHash ? { bodyHash: sym.bodyHash } : {}),
        ...(sym.structHash ? { structHash: sym.structHash } : {}),
        ...(sym.params ? { params: sym.params } : {}),
        ...(sym.returns ? { returns: sym.returns } : {}),
        ...(sym.async ? { async: true } : {}),
        ...(sym.tokens !== undefined ? { tokens: sym.tokens } : {}),
        depth: node.depth + 1,
        requiredBy: from,
        reason,
      });
      queue.push({ file: found.file, sym, depth: node.depth + 1, root: node.root });
    }
  }

  // Callers: only for the roots, a few each, those that name the calling symbol first, then the more central file.
  const callers: SelectedCaller[] = [];
  const seenCallers = new Set<string>();
  for (const root of roots) {
    const rootKey = symbolKey(root.file, root.sym);
    const ordered = [...root.callers].sort(
      (a, b) => Number(b.symbols.length > 0) - Number(a.symbols.length > 0) || (popularity.get(b.file) ?? 0) - (popularity.get(a.file) ?? 0) || compareText(a.file, b.file),
    );
    let taken = 0;
    for (const caller of ordered) {
      if (taken >= callersPerRoot || seenCallers.has(`${rootKey}|${caller.file}`)) {
        if (taken >= callersPerRoot) omitted.callers++;
        continue;
      }
      const info = byPath.get(caller.file);
      const callerSym = info && caller.keys[0] ? info.symbols.find((s) => symbolKey(info, s) === caller.keys[0]) : undefined;
      const signature = callerSym?.signature;
      const cost = estimateTokens(`${caller.file} ${caller.symbols.join(', ')} ${signature ?? ''}`) + 6;
      if (used + cost > options.budgetTokens) {
        omitted.callers++;
        continue;
      }
      used += cost;
      taken++;
      seenCallers.add(`${rootKey}|${caller.file}`);
      callers.push({ of: rootKey, file: caller.file, symbols: caller.symbols, ...(caller.keys[0] ? { key: caller.keys[0] } : {}), ...(signature ? { signature } : {}) });
    }
  }

  return { dependencies, callers, unresolved, omitted, depthReached };
}
