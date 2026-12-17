import { compareText } from '../../utils/text.js';
import { isTest } from '../ast/analysis.js';
import type { FileInfo, ImportRef } from '../ast/types.js';
import { symbolKey } from './identity.js';

// The facts the context pipeline needs about who uses what, derived only from the index (imports and the call/free names that
// were extracted per symbol). Nothing here reads a source file. A caller is reported only when an import supports it.

export type Resolve = (from: FileInfo, imp: ImportRef) => { targets: { file: string; names: string[] }[] };

export type Caller = {
  file: string;
  // Symbols of the importing file that call or mention the name. Empty when the use is at module level or through a namespace.
  symbols: string[];
  // The occurrence-aware identity (symbolKey) of each mentioning symbol, in the same order as `symbols` before names are de-duplicated;
  // `keys[0]` is the symbol `symbols[0]` names. Two overloads of one name have two keys and one entry in `symbols`.
  keys: string[];
};

// Where a name used inside a file comes from, when the file imports it.
// `imported` is the name the module exports it under when that differs from the local name (`import { a as b }` binds local `b` to
// imported `a`; a default import has imported 'default').
export type Binding = { spec: string; file?: string; imported?: string };

// One re-export statement of a file, with its source module resolved to an indexed file when it is one: `export * from './x'` is
// { imported: '*', exported: '*' }, `export { a as b } from './x'` is { imported: 'a', exported: 'b' }.
export type ReexportEdge = { imported: string; exported: string; target?: string };

export type UsageIndex = {
  // Non-test files that import `name` from `file`, directly or through a re-exporting module.
  callersOf: (file: string, name: string) => Caller[];
  // Every non-test file that imports anything from `file`.
  importersOf: (file: string) => string[];
  // Test files that import `file`.
  testsFor: (file: string) => string[];
  // The import that brings `name` into `from`, if there is one. `file` is absent when the module is not part of the index.
  bindingOf: (from: string, name: string) => Binding | undefined;
  // The re-export statements of `file` that can supply `name` (a named re-export of that name, or `export *`), in source order.
  reexportsOf: (file: string, name: string) => ReexportEdge[];
  // True when `spec`, imported by `from`, resolved to a file of this project (so it is not a package).
  isLocalImport: (from: string, spec: string) => boolean;
};

const MAX_REEXPORT_HOPS = 3;
const MAX_CALLER_SYMBOLS = 3;
const key = (file: string, name: string): string => `${file}\u0000${name}`;

function add<K, V>(map: Map<K, Set<V>>, k: K, value: V): void {
  const set = map.get(k);
  if (set) set.add(value);
  else map.set(k, new Set([value]));
}

export function buildUsageIndex(files: FileInfo[], resolve: Resolve): UsageIndex {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const named = new Map<string, Set<string>>();
  const namespaced = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();
  const tests = new Map<string, Set<string>>();
  const reexportedBy = new Map<string, Set<string>>();
  const bindings = new Map<string, Map<string, Binding | null>>();
  const localSpecs = new Set<string>();
  const reexportEdges = new Map<string, ReexportEdge[]>();

  for (const file of files) {
    const local = new Map<string, Binding | null>();
    bindings.set(file.path, local);
    const edges: ReexportEdge[] = [];
    reexportEdges.set(file.path, edges);
    for (const re of file.reexports) {
      const via = file.imports.find((i) => i.kind === 'reexport' && i.source === re.source);
      let resolved: { file: string; names: string[] }[] = [];
      try {
        resolved = via ? resolve(file, via).targets : [];
      } catch {
        resolved = [];
      }
      edges.push({ imported: re.imported, exported: re.exported, ...(resolved.length === 1 ? { target: resolved[0].file } : {}) });
    }
    for (const imp of file.imports) {
      let targets: { file: string; names: string[] }[] = [];
      try {
        targets = resolve(file, imp).targets;
      } catch {
        targets = [];
      }
      if (targets.length > 0) localSpecs.add(`${file.path}\u0000${imp.source}`);
      const names = imp.names.filter((n) => n !== '*');
      // The local name of each binding: `import { a as b }` and a default import are reachable under `b` / the default's local name,
      // not under the exported name. An older cache without `bindings` falls back to the exported names.
      // The member names a namespace import uses stay reachable under their own names, as before.
      const pairs = [
        ...names.map((n) => ({ local: n, imported: n })),
        ...(imp.bindings ?? []).filter((b) => b.imported !== '*' && b.local !== b.imported).map((b) => ({ local: b.local, imported: b.imported })),
      ];
      for (const { local: name, imported } of pairs) {
        // A name imported from two places is ambiguous; it is not guessed.
        const next: Binding = targets.length === 1 ? { spec: imp.source, file: targets[0].file, ...(imported !== name ? { imported } : {}) } : { spec: imp.source };
        const known = local.get(name);
        local.set(name, known === undefined ? next : known === null || known.file !== next.file || known.spec !== next.spec || known.imported !== next.imported ? null : known);
      }
      for (const target of targets) {
        if (target.file === file.path) continue;
        if (isTest(file.path)) {
          add(tests, target.file, file.path);
          continue;
        }
        add(importers, target.file, file.path);
        for (const name of target.names) {
          if (name === '*') add(namespaced, target.file, file.path);
          else if (imp.kind === 'reexport') add(reexportedBy, key(target.file, name), file.path);
          else add(named, key(target.file, name), file.path);
        }
        if (imp.kind === 'reexport' && target.names.includes('*')) add(reexportedBy, key(target.file, '*'), file.path);
      }
    }
  }

  const mentionsOf = (file: FileInfo, name: string): { symbols: string[]; keys: string[] } => {
    const hits = file.symbols.filter((s) => s.kind !== 'reexport' && (s.calls?.includes(name) || s.free?.includes(name))).slice(0, MAX_CALLER_SYMBOLS);
    return { symbols: [...new Set(hits.map((s) => s.name))], keys: hits.map((s) => symbolKey(file, s)) };
  };
  const mentions = (file: FileInfo, name: string): string[] => mentionsOf(file, name).symbols;

  const memo = new Map<string, Caller[]>();
  const callersOf = (file: string, name: string): Caller[] => {
    const cached = memo.get(key(file, name));
    if (cached) return cached;
    const found = new Set<string>();
    const seen = new Set<string>();
    const visit = (target: string, hops: number): void => {
      if (seen.has(target) || hops > MAX_REEXPORT_HOPS) return;
      seen.add(target);
      for (const importer of named.get(key(target, name)) ?? []) found.add(importer);
      for (const importer of namespaced.get(target) ?? []) {
        const info = byPath.get(importer);
        if (info && mentions(info, name).length > 0) found.add(importer);
      }
      for (const barrel of [...(reexportedBy.get(key(target, name)) ?? []), ...(reexportedBy.get(key(target, '*')) ?? [])]) visit(barrel, hops + 1);
    };
    visit(file, 0);
    found.delete(file);
    const callers = [...found].sort(compareText).map((importer): Caller => ({ file: importer, ...(byPath.has(importer) ? mentionsOf(byPath.get(importer)!, name) : { symbols: [], keys: [] }) }));
    memo.set(key(file, name), callers);
    return callers;
  };

  return {
    callersOf,
    importersOf: (file) => [...(importers.get(file) ?? [])].sort(compareText),
    testsFor: (file) => [...(tests.get(file) ?? [])].sort(compareText),
    bindingOf: (from, name) => bindings.get(from)?.get(name) ?? undefined,
    reexportsOf: (file, name) => (reexportEdges.get(file) ?? []).filter((e) => e.exported === name || (e.exported === '*' && e.imported === '*')),
    isLocalImport: (from, spec) => localSpecs.has(`${from}\u0000${spec}`),
  };
}

// An index is derived from the file list of one Project; it is reused for as long as that list is.
const cache = new WeakMap<FileInfo[], UsageIndex>();
export function usageIndexFor(files: FileInfo[], resolve: () => Resolve): UsageIndex {
  const cached = cache.get(files);
  if (cached) return cached;
  const built = buildUsageIndex(files, resolve());
  cache.set(files, built);
  return built;
}
