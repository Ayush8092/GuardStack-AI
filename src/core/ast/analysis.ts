import { builtinModules } from 'node:module';
import path from 'node:path';
import ignore from 'ignore';
import type { Config } from '../../utils/config.js';
import { compareText } from '../../utils/text.js';
import { findCycles, type Cycle } from './graph.js';
import { describeHealth } from './health.js';
import type { Project } from './indexer.js';
import type { PackageInfo } from './packages.js';
import { createResolver, type Unresolved } from './resolver.js';
import { findDuplicates } from './duplicates.js';
import type { DuplicateEvidence } from './similarity.js';
import type { TsConfigInfo } from './tsconfig.js';
import { DEFAULT_NEAR_THRESHOLD, PROFILE_ENTRIES, REMEDIATION, type Classification, type Confidence, type Method, type Profile, type Rule, type Severity } from './rules.js';
import type { FileInfo, Lang } from './types.js';

export type { Rule, Severity, Confidence, Method, Classification } from './rules.js';

export type Finding = {
  rule: Rule;
  severity: Severity;
  file: string;
  line?: number;
  message: string;
  // Stable identity across edits (no line numbers), and how many occurrences it stands for.
  key: string;
  count: number;
  // How sure the tool is, derived from how the finding was detected and whether the scan saw every file.
  confidence: Confidence;
  // What was actually compared or inspected. Never implies more than that (text matching is not semantic matching).
  method: Method;
  // The facts the finding rests on, short enough to read at a glance.
  evidence: string[];
  remediation: string;
  // Only for orphan-file and dead-export: how far "unused" can be trusted.
  classification?: Classification;
  // Only for the duplicate rules: detection type, similarity, locations, parameter comparison and name differences, as data.
  duplicate?: DuplicateEvidence;
};

export type Graph = {
  nodes: { id: string; lang: Lang; lines: number; exports: number; importedBy: number; orphan: boolean; inCycle: boolean }[];
  // runtime is false when every import between the pair is type-only or lazy.
  links: { source: string; target: string; runtime: boolean }[];
};

// `kind` and `runtime` say how the import that did not resolve was written (a load-time import wins over a lazy or type-only one, as for packages).
export type UnresolvedImport = Unresolved & { file: string; line: number; kind?: EdgeKind; runtime?: boolean };

// One resolved dependency between two indexed files, kept per kind of import so that a graph can say HOW a file depends on another
// (a load-time import, a type-only import, a re-export, a require, a lazy import). The pairs are exactly the pairs of `graph.links`.
export type EdgeKind = 'import' | 'type-import' | 'reexport' | 'require' | 'dynamic';
export type DependencyEdge = {
  source: string;
  target: string;
  kind: EdgeKind;
  // Load-time dependency: not a lazy import() and not type-only (the same rule as Graph.links[].runtime).
  runtime: boolean;
  // Number of import statements that make up this edge, the first lines they are on (at most 8, ascending) and the imported names
  // (at most 12, sorted; '*' is a whole-module or namespace import). `nameCount` is the number of distinct names before the cut.
  count: number;
  lines: number[];
  names: string[];
  nameCount: number;
};

// `unsupported` lists imports the resolver cannot judge (bundler aliases, unmapped built packages); they are not findings.
// consumers: for each indexed file, which other files import each of its names (capped per name). externals: for each file, the
// packages it imports that are not part of the workspace (JavaScript and TypeScript only). publicEntries: files a package manifest
// exposes. The three exist for the maturity analysis; they are not part of any JSON report.
// kind: how the package is imported (a load-time import wins over a lazy or type-only one); runtime: some import of it runs at load time.
// `names`: the distinct names imported from the package across the file's imports of it, sorted ('*' is a whole-module or namespace import), capped at MAX_EXTERNAL_NAMES.
// `nameCount` is the exact number of distinct names imported from the package by the file (not limited by MAX_EXTERNAL_NAMES, which only
// limits the list kept in `names`). Optional: absent on values built by older callers, which fall back to names.length.
export type ExternalImport = { line: number; typeOnly: boolean; kind?: EdgeKind; runtime?: boolean; names?: string[]; nameCount?: number };
const MAX_EXTERNAL_NAMES = 100;
const mergeNames = (a: readonly string[] | undefined, b: readonly string[]): string[] => [...new Set([...(a ?? []), ...b])].sort(compareText).slice(0, MAX_EXTERNAL_NAMES);
export type Analysis = {
  graph: Graph;
  findings: Finding[];
  cycles: Cycle[];
  unresolved: UnresolvedImport[];
  unsupported: UnresolvedImport[];
  consumers: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  externals: ReadonlyMap<string, ReadonlyMap<string, ExternalImport>>;
  publicEntries: readonly string[];
  // Every resolved dependency by kind (see DependencyEdge), and the files treated as entry points (conventions, profile, entryPoints in
  // .guardianrc, package entries). Both exist for graph export and are not part of the `scan --json` report.
  edges: readonly DependencyEdge[];
  entryFiles: readonly string[];
  // Limits that cut the duplicate search short (candidate or finding caps). Empty when nothing was cut; never part of a finding.
  limits: string[];
};

const MAX_CONSUMERS_PER_NAME = 25;
const EXTERNAL_KIND_RANK: Record<EdgeKind, number> = { import: 0, require: 1, reexport: 2, dynamic: 3, 'type-import': 4 };
const COMPAT_NAME = /(^|[/._-])(compat|legacy|deprecated|shims?|polyfills?|back-?compat|backward-?compat(?:ibility)?)([/._-]|$)/i;
const COMPAT_MAX_LINES = 30;
const PACKAGE_SPECIFIER = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/.*)?$/i;
const packageNameOf = (spec: string): string => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

export type AnalyzeOptions = {
  // Maps a path to the identity used in finding keys. A baseline passes renames here so that a file which was only
  // moved keeps the identity of its findings and the move is not read as new or fixed problems.
  identify?: (path: string) => string;
  tsconfigs?: TsConfigInfo[];
  packages?: PackageInfo[];
  foreignExtensions?: string[];
  pythonRoots?: string[];
  known?: Iterable<string>;
  complete?: boolean;
  // Entry points, severities and exceptions from .guardianrc (the historical one when analysing a baseline).
  config?: Partial<Pick<Config, 'profile' | 'entryPoints' | 'rules' | 'exceptions' | 'nearDuplicateThreshold'>>;
};

const TEST_FILE =
  /(^|\/)(__tests__|tests?|e2e)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)conftest\.py$/;
const ENTRY_FILE =
  /(^|\/)(?:index|main|cli|app|server|manage|setup|wsgi|asgi|__init__|__main__)\.[a-z]+$|\.config\.[cm]?[jt]s$|(^|\/)(?:bin|scripts|migrations)\//;
const FRAMEWORK_FILE =
  /(^|\/)(?:page|layout|route|loading|error|not-found|template|middleware|instrumentation|_app|_document)\.[cm]?[jt]sx?$/;

const GENERIC_NAMES = new Set([
  'default', 'main', 'handler', 'init', 'setup', 'run', 'index', 'app', 'config', 'loader', 'action', 'meta',
  'links', 'middleware', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
]);

export const isTest = (p: string): boolean => TEST_FILE.test(p);
// Files written by a generator: reporting style problems in them is noise the developer cannot act on.
const GENERATED_FILE = /\.(?:gen|generated)\.[cm]?[jt]sx?$|(^|\/)__generated__\//;
const conventionalEntry = (p: string): boolean => ENTRY_FILE.test(p) || FRAMEWORK_FILE.test(p);
// Directories whose contents frameworks and plugin systems load by convention rather than by import.
const RUNTIME_DIR = /(^|\/)(?:plugins?|adapters?|handlers?|commands?|jobs?|workers?|listeners?|subscribers?|providers?|migrations?|seeds?|strategies|drivers?|loaders?|extensions?|middlewares?|controllers?|resolvers?|modules?)\//i;

type Edge = { runtime: boolean };

function suppressionSeverity(kind: string): Severity {
  if (kind === '@ts-nocheck') return 'high';
  return kind === 'any' ? 'low' : 'medium';
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

export function analyze(files: FileInfo[], options: AnalyzeOptions = {}): Analysis {
  // A file Tree-sitter had to repair may have lost imports or declarations, so "nothing imports this" cannot be proven
  // while one exists, and a use of a name inside its damaged region may be missed.
  const damaged = new Set(files.filter((f) => f.parse).map((f) => f.path));
  const degraded = files.filter((f) => f.parse?.status === 'degraded');
  const complete = (options.complete ?? true) && damaged.size === 0;
  const id = options.identify ?? ((p: string): string => p);
  const resolve = createResolver({
    files: files.map((f) => f.path),
    known: options.known,
    tsconfigs: options.tsconfigs ?? [],
    packages: options.packages ?? [],
    pythonRoots: options.pythonRoots ?? ['', 'src'],
  });

  const settings = options.config ?? {};
  const frameworks = new Set((options.packages ?? []).flatMap((p) => p.frameworks));
  const profile: Profile = settings.profile ?? 'auto';
  const profilePatterns =
    profile === 'none' ? [] : profile === 'auto' ? [...frameworks].flatMap((f) => PROFILE_ENTRIES[f as keyof typeof PROFILE_ENTRIES] ?? []) : PROFILE_ENTRIES[profile];
  const entryMatcher = ignore().add([...profilePatterns, ...(settings.entryPoints ?? [])]);
  const publicEntries = new Set(resolve.publicEntries());
  const isEntry = (p: string): boolean => (profile !== 'none' && conventionalEntry(p)) || entryMatcher.ignores(p) || publicEntries.has(p);
  const profileLabel = profile === 'auto' ? (frameworks.size > 0 ? `auto: ${[...frameworks].join(', ')}` : 'auto') : profile;

  const edges = new Map<string, Edge>();
  const importedBy = new Map<string, Set<string>>();
  const used = new Map<string, Set<string>>();
  const forwards = new Map<string, { target: string; imported: string; exported: string }[]>();
  const unresolved: UnresolvedImport[] = [];
  const seenUnresolved = new Map<string, number>();

  const addUse = (file: string, name: string): void => {
    const names = used.get(file) ?? new Set<string>();
    names.add(name);
    used.set(file, names);
  };

  // A name used through a barrel is a use of the module that really defines it. Iterative: a chain of re-exports can be as long as
  // the project has files, and `seen` bounds the work to one visit per (file, name) pair.
  const markUsed = (file: string, name: string, seen: Set<string>): void => {
    const pending: { file: string; name: string }[] = [{ file, name }];
    for (let item = pending.pop(); item; item = pending.pop()) {
      const key = `${item.file}\0${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addUse(item.file, item.name);

      for (const forward of forwards.get(item.file) ?? []) {
        if (item.name === '*') pending.push({ file: forward.target, name: forward.imported });
        else if (forward.exported === item.name) pending.push({ file: forward.target, name: forward.imported });
        else if (forward.exported === '*' && item.name !== 'default') pending.push({ file: forward.target, name: item.name });
      }
    }
  };

  const edgeDetails = new Map<string, { edge: DependencyEdge; lines: Set<number>; names: Set<string> }>();
  const consumed: { file: string; name: string }[] = [];
  const selfImports = new Set<string>();
  const consumers = new Map<string, Map<string, Set<string>>>();
  const externals = new Map<string, Map<string, ExternalImport>>();
  // Every distinct name per (file, package), so the count stays exact beyond the cap on the kept list. Bounded by the imports the parser kept.
  const externalNames = new Map<string, Set<string>>();
  const recordConsumer = (target: string, name: string, importer: string): void => {
    const byName = consumers.get(target) ?? new Map<string, Set<string>>();
    consumers.set(target, byName);
    const set = byName.get(name) ?? new Set<string>();
    byName.set(name, set);
    if (set.size < MAX_CONSUMERS_PER_NAME) set.add(importer);
  };

  for (const file of files) {
    for (const imp of file.imports) {
      const resolution = resolve(file, imp);

      if (resolution.targets.length === 0 && !resolution.unresolved && file.lang !== 'python' && PACKAGE_SPECIFIER.test(imp.source) && !builtinModules.includes(imp.source.split('/')[0])) {
        const name = packageNameOf(imp.source);
        const byPackage = externals.get(file.path) ?? new Map<string, ExternalImport>();
        externals.set(file.path, byPackage);
        const seen = byPackage.get(name);
        const nameKey = `${file.path}\0${name}`;
        const nameSet = externalNames.get(nameKey) ?? new Set<string>();
        externalNames.set(nameKey, nameSet);
        for (const n of imp.names) nameSet.add(n);
        // A runtime import anywhere in the file wins over a type-only one; the first line is kept.
        const thisKind: EdgeKind = imp.kind === 'import' ? (imp.typeOnly ? 'type-import' : 'import') : imp.kind;
        const thisRuntime = imp.kind !== 'dynamic' && !imp.typeOnly;
        if (!seen) byPackage.set(name, { line: imp.line, typeOnly: imp.typeOnly, kind: thisKind, runtime: thisRuntime, names: mergeNames(undefined, imp.names) });
        else {
          const seenRuntime = seen.runtime ?? !seen.typeOnly;
          const seenKind = seen.kind ?? 'import';
          const take = thisRuntime !== seenRuntime ? thisRuntime : EXTERNAL_KIND_RANK[thisKind] < EXTERNAL_KIND_RANK[seenKind];
          byPackage.set(name, { line: seen.line, typeOnly: seen.typeOnly && imp.typeOnly, kind: take ? thisKind : seenKind, runtime: seenRuntime || thisRuntime, names: mergeNames(seen.names, imp.names) });
        }
      }

      if (resolution.unresolved) {
        const key = `${file.path}\0${imp.source}`;
        const thisKind: EdgeKind = imp.kind === 'import' ? (imp.typeOnly ? 'type-import' : 'import') : imp.kind;
        const thisRuntime = imp.kind !== 'dynamic' && !imp.typeOnly;
        const at = seenUnresolved.get(key);
        if (at === undefined) {
          seenUnresolved.set(key, unresolved.length);
          unresolved.push({ ...resolution.unresolved, file: file.path, line: imp.line, kind: thisKind, runtime: thisRuntime });
        } else {
          // The same specifier imported again in the same file: the first line is kept; a load-time import wins over a lazy or type-only one.
          const seen = unresolved[at] as UnresolvedImport;
          const seenRuntime = seen.runtime ?? false;
          const seenKind = seen.kind ?? 'import';
          const take = thisRuntime !== seenRuntime ? thisRuntime : EXTERNAL_KIND_RANK[thisKind] < EXTERNAL_KIND_RANK[seenKind];
          unresolved[at] = { ...seen, kind: take ? thisKind : seenKind, runtime: seenRuntime || thisRuntime };
        }
      }

      for (const hit of resolution.targets) {
        const runtime = imp.kind !== 'dynamic' && !imp.typeOnly;
        if (hit.file === file.path) {
          // A self-import is never a use by another file, but it is a one-file cycle when it runs at load time.
          // `from . import x` inside a package's __init__.py loads submodules, it does not import the file itself.
          const bareRelativePython = file.lang === 'python' && /^\.*$/.test(imp.source);
          if (runtime && !bareRelativePython) selfImports.add(file.path);
          continue;
        }
        const kind: EdgeKind = imp.kind === 'import' ? (imp.typeOnly ? 'type-import' : 'import') : imp.kind;
        const detailKey = `${file.path}\0${hit.file}\0${kind}`;
        let detail = edgeDetails.get(detailKey);
        if (!detail) edgeDetails.set(detailKey, (detail = { edge: { source: file.path, target: hit.file, kind, runtime: false, count: 0, lines: [], names: [], nameCount: 0 }, lines: new Set(), names: new Set() }));
        detail.edge.runtime = detail.edge.runtime || runtime;
        detail.edge.count++;
        detail.lines.add(imp.line);
        for (const name of hit.names.length > 0 ? hit.names : imp.names) detail.names.add(name);

        const edgeKey = `${file.path}\0${hit.file}`;
        const edge = edges.get(edgeKey);
        if (edge) edge.runtime = edge.runtime || runtime;
        else edges.set(edgeKey, { runtime });

        const importers = importedBy.get(hit.file) ?? new Set<string>();
        importers.add(file.path);
        importedBy.set(hit.file, importers);

        if (imp.kind !== 'reexport') for (const name of hit.names) {
          consumed.push({ file: hit.file, name });
          recordConsumer(hit.file, name, file.path);
        }
        // `const User = require('./user'); User.all()` records the members read (all), but what was required is the value the
        // module assigned to module.exports: its default export. Using any member of it uses the export itself.
        if (imp.kind === 'require' && file.lang !== 'python' && hit.names.length > 0 && !hit.names.includes('default')) consumed.push({ file: hit.file, name: 'default' });
      }
    }

    for (const reexport of file.reexports) {
      const resolution = resolve(file, { source: reexport.source, names: [reexport.imported], line: 0, kind: 'reexport', typeOnly: false });
      for (const hit of resolution.targets) {
        if (hit.file !== file.path) push(forwards, file.path, { target: hit.file, imported: reexport.imported, exported: reexport.exported });
      }
    }
  }

  for (const { file, name } of consumed) markUsed(file, name, new Set());
  // A name imported through a barrel is also consumed from the module that defines it, so exports can be traced to their users.
  {
    const seen = new Set<string>();
    const pending: { file: string; name: string; who: ReadonlySet<string> }[] = [];
    for (const [file, byName] of consumers) for (const [name, who] of byName) if (forwards.has(file)) pending.push({ file, name, who: new Set(who) });
    for (let item = pending.pop(); item; item = pending.pop()) {
      const key = `${item.file}\0${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const forward of forwards.get(item.file) ?? []) {
        const next = item.name === '*' ? forward.imported : forward.exported === item.name ? forward.imported : forward.exported === '*' && item.name !== 'default' ? item.name : undefined;
        if (next === undefined) continue;
        for (const importer of item.who) if (importer !== forward.target) recordConsumer(forward.target, next, importer);
        pending.push({ file: forward.target, name: next, who: item.who });
      }
    }
  }
  // A real entry point (nothing imports it) exposes everything it re-exports. An imported barrel is tracked name by name.
  for (const file of files) if (isEntry(file.path) && !importedBy.has(file.path)) markUsed(file.path, '*', new Set());

  const links: Graph['links'] = [...edges]
    .map(([key, edge]) => {
      const [source, target] = key.split('\0');
      return { source, target, runtime: edge.runtime };
    })
    .sort((a, b) => compareText(a.source, b.source) || compareText(a.target, b.target));

  const runtimeAdjacency = new Map<string, string[]>();
  for (const link of links) if (link.runtime) push(runtimeAdjacency, link.source, link.target);
  for (const file of selfImports) push(runtimeAdjacency, file, file);
  const cycles = findCycles(files.map((f) => f.path), runtimeAdjacency);
  const inCycle = new Set(cycles.flatMap((c) => c.modules));

  const orphans = new Set(files.filter((f) => !importedBy.has(f.path) && !isTest(f.path) && !isEntry(f.path)).map((f) => f.path));

  const dependencyEdges: DependencyEdge[] = [...edgeDetails.values()]
    .map(({ edge, lines, names }) => {
      const sortedNames = [...names].sort(compareText);
      return { ...edge, lines: [...lines].sort((a, b) => a - b).slice(0, 8), names: sortedNames.slice(0, 12), nameCount: sortedNames.length };
    })
    .sort((a, b) => compareText(a.source, b.source) || compareText(a.target, b.target) || compareText(a.kind, b.kind));
  const entryFiles = files.filter((f) => isEntry(f.path)).map((f) => f.path).sort(compareText);

  const graph: Graph = {
    nodes: files.map((f) => ({
      id: f.path,
      lang: f.lang,
      lines: f.lines,
      exports: f.symbols.filter((s) => s.exportName).length,
      importedBy: importedBy.get(f.path)?.size ?? 0,
      orphan: orphans.has(f.path),
      inCycle: inCycle.has(f.path),
    })),
    links,
  };

  const findings: Finding[] = [];
  type Draft = Omit<Finding, 'count' | 'confidence' | 'remediation'> & { count?: number; confidence: Confidence; remediation?: string };
  const add = (draft: Draft): void => {
    findings.push({ count: 1, remediation: REMEDIATION[draft.rule], ...draft });
  };

  // ---- is this file reachable some way other than an import?
  const loaders = files.filter((f) => f.dynamicLoads.length > 0);
  const reachedByDynamicLoad = (file: string): string | undefined => {
    for (const loader of loaders) {
      const dir = path.posix.dirname(loader.path) === '.' ? '' : path.posix.dirname(loader.path);
      for (const load of loader.dynamicLoads) {
        if (load.prefix) {
          if (!load.prefix.startsWith('.')) continue;
          const base = path.posix.normalize(path.posix.join(dir || '.', load.prefix));
          if (file.startsWith(base)) return `${loader.path}:${load.line} loads modules from ${load.prefix} at run time`;
        } else if (dir ? file.startsWith(`${dir}/`) : !file.includes('/')) {
          return `${loader.path}:${load.line} loads a computed ${load.kind} path, which could reach this file`;
        }
      }
    }
    return undefined;
  };
  const unsupportedAliases = unresolved
    .filter((u) => u.reason === 'unsupported')
    .map((u) => ({ spec: u.spec, tail: u.spec.replace(/^[@~$#]+\/?/, '').replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '') }))
    .filter((u) => u.tail.length > 0);
  const viaUnsupportedAlias = (file: string): string | undefined => {
    const stem = file.replace(/\.[^.]+$/, '').replace(/\/index$/, '');
    return unsupportedAliases.find((u) => stem === u.tail || stem.endsWith(`/${u.tail}`))?.spec;
  };

  const foreign = options.foreignExtensions ?? [];
  const signalsFor = (f: FileInfo, forFile: boolean): string[] => {
    const signals: string[] = [];
    const dynamic = reachedByDynamicLoad(f.path);
    if (dynamic) signals.push(dynamic);
    const alias = viaUnsupportedAlias(f.path);
    if (alias) signals.push(`'${alias}' is imported through an alias this tool cannot resolve`);
    if (foreign.length > 0) signals.push(`the workspace has ${foreign.join(', ')} files, which are not analysed and may import it`);
    if (RUNTIME_DIR.test(f.path)) signals.push('is in a directory that frameworks and plugin systems load by convention');
    if (f.decorated) signals.push('declares a decorated class, which frameworks often register without an import');
    if (forFile && f.script) signals.push('runs code when loaded, so it may be launched directly');
    else if (forFile && !f.symbols.some((s) => s.exportName)) signals.push('exports nothing, so it may exist only for its side effects');
    return signals;
  };
  const classify = (signals: string[]): Classification => (!complete ? 'unreferenced' : signals.length > 0 ? 'potentially-unused' : 'confidently-unused');
  const orphanConfidence: Record<Classification, Confidence> = { 'confidently-unused': 'high', 'potentially-unused': 'medium', unreferenced: 'low' };
  const exportConfidence: Record<Classification, Confidence> = { 'confidently-unused': 'medium', 'potentially-unused': 'low', unreferenced: 'low' };
  // Which files are damaged and how, in path order, so the reason for a lowered confidence is in the evidence and not only the
  // fact that it was lowered. At most three are spelled out; the rest are counted.
  const damagedFiles = files.filter((f) => f.parse).sort((a, b) => compareText(a.path, b.path));
  const listed = new Set(damagedFiles.slice(0, 3).map((f) => f.path));
  const syntaxNotes = [...damagedFiles.slice(0, 3).map((f) => `${f.path}: ${describeHealth(f.parse as NonNullable<FileInfo['parse']>)}`), ...(damagedFiles.length > 3 ? [`and ${damagedFiles.length - 3} more file(s) with syntax errors`] : [])];
  const caveat = [
  ...(damaged.size > 0
    ? [
        `${damaged.size} file(s) have syntax errors or were not analysed${degraded.length > 0 ? ` (${degraded.length} at the top level or inside an import/export)` : ''}, so an importer may have been missed and a missing importer proves nothing`,
      ]
    : []),
  ...(options.complete === false
    ? ['the scan did not see every file, so a missing importer cannot be ruled out']
    : []),
  ...syntaxNotes,
];


  const byPath = new Map(files.map((f) => [f.path, f]));

  for (const file of [...orphans].sort(compareText)) {
    const info = byPath.get(file) as FileInfo;
    const signals = signalsFor(info, true);
    const classification = classify(signals);
    add({
      rule: 'orphan-file',
      severity: classification === 'confidently-unused' ? 'medium' : 'low',
      file,
      message: `${classification === 'confidently-unused' ? 'Confidently unused' : classification === 'potentially-unused' ? 'Potentially unused' : 'Unreferenced'}: no file imports this module`,
      key: `orphan-file|${id(file)}`,
      confidence: orphanConfidence[classification],
      method: 'import-graph',
      classification,
      evidence: [`no import of it among ${files.length} indexed files`, `not an entry point (profile: ${profileLabel})`, ...caveat, ...signals],
      remediation: classification === 'confidently-unused' ? REMEDIATION['orphan-file'] : `Check whether it is loaded some other way. ${REMEDIATION['orphan-file']}`,
    });
  }

  for (const f of files) {
    const names = used.get(f.path);
    if (orphans.has(f.path) || isTest(f.path) || isEntry(f.path) || names?.has('*')) continue;
    const signals = signalsFor(f, false);
    // Any public name of an importable Python package module can be reached as package.module.name without being imported by
    // name (requests.cookies.CookieConflictError, click.testing.Result), which an import graph cannot see.
    if (f.lang === 'python' && byPath.has(`${f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : ''}__init__.py`)) {
      signals.push('is a module of an importable Python package: callers can use the name as package.module.name without importing it by name');
    }
    const classification = classify(signals);
    for (const s of f.symbols) {
      if (s.exportName && !names?.has(s.exportName)) {
        add({
          rule: 'dead-export',
          severity: 'low',
          file: f.path,
          line: s.line,
          message: `${classification === 'potentially-unused' ? 'Possibly unused' : 'Unused'} export: ${s.exportName} is exported but never imported`,
          key: `dead-export|${id(f.path)}|${s.exportName}`,
          confidence: s.partial || f.parse ? 'low' : exportConfidence[classification],
          method: 'import-graph',
          classification,
          evidence: [`no indexed file imports ${s.exportName} from ${f.path}`, 'not re-exported by an entry point or public package export', 'code outside this workspace (other packages, consumers) is not visible', ...caveat, ...signals, ...(f.parse ? [`${f.path} has syntax errors${s.partial ? ' inside this declaration' : ''}, so this symbol may be incompletely extracted${listed.has(f.path) ? '' : ` (${describeHealth(f.parse)})`}`] : [])],
        });
      }
    }
  }

  const limits: string[] = [];
  for (const draft of findDuplicates({
    files,
    id,
    isTest,
    isFrameworkFile: (p) => FRAMEWORK_FILE.test(p),
    isRuntimeDir: (p) => RUNTIME_DIR.test(p),
    genericNames: GENERIC_NAMES,
    exportUsed: (file, name) => Boolean(used.get(file)?.has(name) || used.get(file)?.has('*')),
    importTargets: (file, imp) => resolve(file, imp).targets.map((t) => t.file),
    nearThreshold: settings.nearDuplicateThreshold ?? DEFAULT_NEAR_THRESHOLD,
    onLimit: (note) => limits.push(note),
  })) {
    add(draft);
  }

  // ---- compat-shim: an unnecessary compatibility layer. Evidence, all of it required: (1) the file's own name or directory says it is a
  // compatibility layer (compat, legacy, deprecated, shim, polyfill, backcompat); (2) it declares nothing of its own, every export is a
  // re-export of a module in this project; (3) it is small; (4) other indexed files still import through it, so the indirection is in
  // use (an unimported file is the orphan-file rule's business); (5) it is not an entry point or a package's public entry, which may
  // exist for consumers this scan cannot see. A re-export-only barrel without such a name is NOT reported: barrels are legitimate.
  for (const f of files) {
    if (isTest(f.path) || isEntry(f.path) || damaged.has(f.path)) continue;
    if (!COMPAT_NAME.test(f.path)) continue;
    const forwarded = forwards.get(f.path) ?? [];
    if (forwarded.length === 0 || f.lines > COMPAT_MAX_LINES) continue;
    if (f.symbols.some((s) => s.kind !== 'reexport')) continue;
    const importers = [...(importedBy.get(f.path) ?? [])].filter((p) => !isTest(p));
    if (importers.length === 0) continue;
    const targets = [...new Set(forwarded.map((x) => x.target))].sort(compareText);
    add({
      rule: 'compat-shim',
      severity: 'low',
      file: f.path,
      message: `${f.path} is a compatibility layer that only re-exports ${targets.join(', ')} and declares nothing of its own; ${importers.length} file(s) still import through it`,
      key: `compat-shim|${id(f.path)}`,
      confidence: complete ? 'medium' : 'low',
      method: 'import-graph',
      evidence: [
        `the path of ${f.path} names it a compatibility layer`,
        `${f.lines} line(s), no declarations: every export is a re-export of ${targets.join(', ')}`,
        `imported by ${importers.slice(0, 5).join(', ')}${importers.length > 5 ? `, and ${importers.length - 5} more` : ''}`,
        'not an entry point or a package public entry; consumers outside this workspace are not visible, so confirm it is not published for them before removing it',
        ...(complete ? [] : ['the scan was incomplete, so an importer outside the part that was read may exist'])
      ],
    });
  }

  for (const f of files) {
    const byKind = new Map<string, number[]>();
    for (const s of f.suppressions) push(byKind, s.kind, s.line);
    for (const [kind, lines] of byKind) {
      add({
        rule: 'suppression',
        severity: suppressionSeverity(kind),
        file: f.path,
        line: lines[0],
        message: `${lines.length}x ${kind} (line${lines.length > 1 ? 's' : ''} ${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ', …' : ''})`,
        key: `suppression|${id(f.path)}|${kind}`,
        count: lines.length,
        confidence: 'high',
        method: 'comment-scan',
        evidence: [`${lines.length} occurrence(s) of ${kind} found in the source`],
      });
    }

    for (const item of f.unusedImports) {
      // A Python module's imports are attributes of the module: another file importing the name from here is a re-export (compat shims).
      if (f.lang === 'python' && used.get(f.path)?.has(item.name)) continue;
      // Generated code (route trees, API clients) imports for module augmentation and is rewritten on every build.
      if (GENERATED_FILE.test(f.path)) continue;
      add({
        rule: 'unused-import',
        severity: 'low',
        file: f.path,
        line: item.line,
        message: `${item.name} is imported from '${item.source}' but never used`,
        key: `unused-import|${id(f.path)}|${item.source}|${item.name}`,
        confidence: f.parse ? 'low' : f.lang === 'python' ? 'medium' : 'high',
        method: 'scope-analysis',
        evidence: [`'${item.name}' is bound by the import on line ${item.line}`, 'no reference in the file resolves to that binding (shadowed names and declarations were not counted)', ...(f.lang === 'python' ? ['Python can use a name through getattr, globals() or a re-export that static analysis does not see'] : []), ...(f.parse ? [`the file has syntax errors near line ${f.parse.lines.join(', ')}, so a use of '${item.name}' inside the damaged region may have been missed (${describeHealth(f.parse)})`] : [])],
      });
    }
  }

  for (const cycle of cycles) {
    const extra = cycle.modules.length > cycle.path.length - 1 ? ` (${cycle.modules.length} modules take part)` : '';
    add({
      rule: 'circular-dependency',
      severity: 'medium',
      file: cycle.path[0],
      message: `Circular dependency: ${cycle.path.join(' → ')}${extra}`,
      key: `circular-dependency|${cycle.modules.map(id).sort(compareText).join(',')}`,
      confidence: 'high',
      method: 'import-graph',
      evidence: [`${cycle.path.join(' → ')}`, 'every edge is a load-time import between resolved files (type-only and lazy imports are not counted)'],
    });
  }

  for (const item of unresolved) {
    if (item.reason === 'not-indexed' || item.reason === 'unsupported') continue;
    const detail = item.reason === 'ambiguous' ? `is ambiguous (${item.candidates.slice(0, 3).join(', ')}), not guessing` : 'could not be resolved to a file in this workspace';
    add({
      rule: 'unresolved-import',
      severity: 'low',
      file: item.file,
      line: item.line,
      message: `'${item.spec}' ${detail}`,
      key: `unresolved-import|${id(item.file)}|${item.spec}`,
      // "No such file" is an absence claim, like "nothing imports this": on a scan that did not see the whole workspace the file may
      // simply be somewhere the scan did not look.
      confidence: options.complete === false ? 'low' : item.reason === 'not-found' && item.spec.startsWith('.') ? 'high' : 'medium',
      method: 'import-resolution',
      evidence: [
        `'${item.spec}' was looked up as ${item.spec.startsWith('.') ? 'a relative path' : 'a configured alias or local module'}`,
        item.reason === 'ambiguous' ? `it matches several files: ${item.candidates.slice(0, 3).join(', ')}` : 'no matching file exists in the index',
        ...(options.complete === false ? ['the scan did not see every file, so the target may exist where it did not look'] : []),
      ],
    });
  }

  // Project configuration: per-rule severity (or off) and path exceptions.
  const kept = applyConfigRules(findings, settings);
  findings.length = 0;
  findings.push(...kept);

  sortFindings(findings);

  // The exact distinct-name count per (file, package); the kept list stays capped at MAX_EXTERNAL_NAMES.
  for (const [file, byPackage] of externals) {
    for (const [name, use] of byPackage) {
      const all = externalNames.get(`${file}\0${name}`);
      if (all) byPackage.set(name, { ...use, names: [...all].sort(compareText).slice(0, MAX_EXTERNAL_NAMES), nameCount: all.size });
    }
  }

  return {
    graph,
    findings,
    cycles,
    unresolved: unresolved.filter((u) => u.reason !== 'unsupported'),
    unsupported: unresolved.filter((u) => u.reason === 'unsupported'),
    consumers,
    externals,
    publicEntries: [...publicEntries].sort(compareText),
    edges: dependencyEdges,
    entryFiles,
    limits,
  };
}

// Per-rule severity (or 'off') and path exceptions from .guardianrc. Findings of the maturity rules go through the same filter, so a
// rule turned off or an exception written once applies to every rule alike.
export function applyConfigRules(findings: Finding[], settings: Partial<Pick<Config, 'rules' | 'exceptions'>>): Finding[] {
  const ruleSettings = settings.rules ?? {};
  const exceptions = (settings.exceptions ?? []).map((e) => ({ rule: e.rule, symbol: e.symbol, matcher: ignore().add(e.path) }));
  const kept = findings.filter((f) => {
    if (ruleSettings[f.rule] === 'off') return false;
    return !exceptions.some((e) => e.rule === f.rule && e.matcher.ignores(f.file) && (!e.symbol || f.message.includes(e.symbol) || f.key.includes(e.symbol)));
  });
  for (const f of kept) {
    const level = ruleSettings[f.rule];
    if (level && level !== 'off') f.severity = level;
  }
  return kept;
}

const SEVERITY_WEIGHT: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

export function sortFindings(findings: Finding[]): void {
  findings.sort(
    (a, b) => SEVERITY_WEIGHT[a.severity] - SEVERITY_WEIGHT[b.severity] || compareText(a.rule, b.rule) || compareText(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compareText(a.key, b.key),
  );
}

export function analyzeProject(project: Pick<Project, 'files' | 'tsconfigs' | 'packages' | 'foreignExtensions' | 'knownPaths' | 'complete'>, config: Pick<Config, 'pythonRoots'> & Partial<Pick<Config, 'profile' | 'entryPoints' | 'rules' | 'exceptions' | 'nearDuplicateThreshold'>>): Analysis {
  return analyze(project.files, {
    tsconfigs: project.tsconfigs,
    packages: project.packages,
    foreignExtensions: project.foreignExtensions,
    pythonRoots: config.pythonRoots,
    known: project.knownPaths,
    complete: project.complete,
    config,
  });
}
