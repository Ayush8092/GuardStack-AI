import path from 'node:path';
import type { Config } from '../../utils/config.js';
import { compareText } from '../../utils/text.js';
import { isTest, type Analysis, type DependencyEdge, type Finding } from '../ast/analysis.js';
import { findCycles } from '../ast/graph.js';
import { describeHealth } from '../ast/health.js';
import type { Project } from '../ast/indexer.js';
import { STOP_TEXT } from '../ast/report.js';
import { layeringFor } from '../maturity/layers.js';
import { moduleKey, packageDirOf } from '../maturity/modules.js';
import type { ActiveMaturity } from '../maturity/types.js';
import { BANDS, METRIC_DESCRIPTION, measureFile } from './complexity.js';
import { certaintyOfFinding, deriveDead } from './dead.js';
import { clip, externalId, fileId, moduleId, packageId, percentile, round2, shortHash, unique, unresolvedId } from './ids.js';
import {
  GRAPH_SCHEMA,
  GRAPH_SCHEMA_VERSION,
  type AnalysisReason,
  type AnalysisStatus,
  type Certainty,
  type ClusterMember,
  type CycleRecord,
  type DuplicateCluster,
  type EdgeKindName,
  type FindingRecord,
  type FunctionRecord,
  type GraphDocument,
  type GraphEdge,
  type GraphGroup,
  type GraphNode,
  type Hotspot,
  type ModuleEdge,
  type NodeRole,
} from './schema.js';

export type BuildOptions = {
  version: string;
  includeExternal?: boolean;
  // A function is "over" the threshold above this complexity (default 10: the top of the simple band).
  complexityThreshold?: number;
  // A function this long or longer is "large" (default 100 lines).
  largeFunctionLines?: number;
  // Functions below this complexity are counted but not listed unless they are large (default 5).
  minFunctionComplexity?: number;
  // Findings, dead items, clusters, functions and hotspots kept per section (default 5000). Nodes and edges are never cut.
  maxItems?: number;
};

export type BuildInput = {
  project: Project;
  analysis: Analysis;
  // The findings to show: the core findings graded by the workspace profile plus the maturity rules' findings.
  findings: readonly Finding[];
  config: Pick<Config, 'maturity' | 'maxFiles'> & Partial<Pick<Config, 'maxFileKb' | 'maxIndexMs' | 'maxDiscoveryEntries' | 'maxDiscoveryMs' | 'maxDiscoveryMemoryMb'>>;
  maturity?: ActiveMaturity;
};

export const DEFAULTS = { complexityThreshold: 10, largeFunctionLines: 100, minFunctionComplexity: 5, maxItems: 5000 } as const;
const HUB_MIN = 10;
const LARGE_FILE_LINES = 600;
const MAX_EVIDENCE = 8;
const MAX_TEXT = 400;
const ROLE_ORDER: NodeRole[] = ['entry', 'test', 'orphan', 'isolated', 'barrel', 'hub', 'in-cycle'];
const KIND_ORDER: EdgeKindName[] = ['import', 'type-import', 'reexport', 'require', 'dynamic'];

const EDGE_KINDS = [...KIND_ORDER, 'external', 'unresolved'] as const;

// Every figure is computed from the records that are written to `edges`, so the total can never disagree with the list.
export function edgeMetrics(edges: readonly GraphEdge[], filePairs: number): GraphDocument['metrics']['edges'] {
  const byKind = Object.fromEntries(EDGE_KINDS.map((k) => [k, 0])) as GraphDocument['metrics']['edges']['byKind'];
  for (const e of edges) byKind[e.kind]++;
  return {
    total: edges.length,
    byKind,
    filePairs,
    runtime: edges.filter((e) => e.runtime === true).length,
    typeOnly: edges.filter((e) => e.kind === 'type-import' || e.via === 'type-import').length,
    crossModule: edges.filter((e) => e.crossModule === true).length,
  };
}

const count = <T>(items: readonly T[], pick: (item: T) => string): Map<string, number> => {
  const out = new Map<string, number>();
  for (const item of items) out.set(pick(item), (out.get(pick(item)) ?? 0) + 1);
  return out;
};

function analysisStatus(input: BuildInput): AnalysisStatus {
  const { project, analysis } = input;
  const reasons: AnalysisReason[] = [];
  if (project.stopped) reasons.push({ code: `stopped:${project.stopped}`, message: STOP_TEXT[project.stopped], ...(project.unindexed > 0 ? { count: project.unindexed } : {}) });
  if (project.truncated) reasons.push({ code: 'truncated', message: `only the first ${input.config.maxFiles} of ${project.eligible} eligible files (sorted by path) were indexed; raise maxFiles in .guardianrc`, count: project.eligible - project.files.length });
  for (const [reason, n] of [...count(project.skipped, (s) => s.reason)].sort((a, b) => compareText(a[0], b[0]))) reasons.push({ code: `skipped:${reason}`, message: `${n} file(s) were skipped (${reason})`, count: n });
  const unanalysed = project.parseIssues.filter((i) => i.limit);
  const repaired = project.parseIssues.filter((i) => !i.limit);
  if (unanalysed.length > 0) reasons.push({ code: 'parser-budget', message: `${unanalysed.length} file(s) exceeded the parser's size or nesting budget and were not analysed`, count: unanalysed.length });
  if (repaired.length > 0) reasons.push({ code: 'syntax-errors', message: `${repaired.length} file(s) have syntax errors the parser had to repair; their symbols, imports and complexity may be incomplete`, count: repaired.length });
  if (project.configProblems.length > 0) reasons.push({ code: 'config-problems', message: `configuration was unavailable (${project.configProblems.slice(0, 3).join('; ')}${project.configProblems.length > 3 ? '; …' : ''}), so aliases, workspace packages, entry points or ignore rules may be missing`, count: project.configProblems.length });
  return {
    status: project.complete ? 'complete' : 'partial',
    complete: project.complete,
    reasons,
    coverage: { eligibleFiles: project.eligible, indexedFiles: project.files.length, unindexedFiles: Math.max(0, project.eligible - project.files.length) },
    unsupportedLanguages: [...project.foreignExtensions].sort(compareText),
    skipped: project.skipped.slice(0, 200).map((s) => ({ path: s.path, reason: s.reason })),
    parseIssues: project.parseIssues.slice(0, 200).map((i) => ({ path: i.path, status: i.status, errors: i.errors, ...(i.limit ? { limit: i.limit } : {}) })),
    configProblems: project.configProblems.slice(0, 50),
    searchLimits: [...analysis.limits],
    unresolvedImports: analysis.unresolved.length,
    unsupportedImports: analysis.unsupported.length,
    notes: [],
  };
}

const capSection = <T>(items: T[], max: number, sections: Record<string, { total: number; included: number }>, name: string): T[] => {
  sections[name] = { total: items.length, included: Math.min(items.length, max) };
  return items.length > max ? items.slice(0, max) : items;
};

export function buildGraphDocument(input: BuildInput, options: BuildOptions): GraphDocument {
  const { project, analysis } = input;
  const complexityThreshold = options.complexityThreshold ?? DEFAULTS.complexityThreshold;
  const largeFunctionLines = options.largeFunctionLines ?? DEFAULTS.largeFunctionLines;
  const minFunctionComplexity = options.minFunctionComplexity ?? DEFAULTS.minFunctionComplexity;
  const maxItems = options.maxItems ?? DEFAULTS.maxItems;
  const includeExternal = options.includeExternal ?? true;
  const files = project.files;
  const complete = project.complete;
  const sections: Record<string, { total: number; included: number }> = {};
  const byPath = new Map(files.map((f) => [f.path, f]));

  // ---- findings: ids first, because every other section refers to them.
  const idFor = unique();
  const findingIds = new Map<Finding, string>();
  for (const f of input.findings) findingIds.set(f, idFor(`finding:${f.rule}:${shortHash(`${f.rule}\0${f.key}`)}`));
  const findingId = (f: Finding): string => findingIds.get(f) as string;
  const findingsByFile = count(input.findings, (f) => f.file);

  // ---- groups
  const pkgDirs = project.packages.length >= 2 ? [...new Set(project.packages.map((p) => p.dir))].sort(compareText) : [];
  const packageOf = (file: string): string | undefined => (pkgDirs.length > 0 ? packageDirOf(file, pkgDirs) : undefined);
  const sourcePaths = files.filter((f) => !isTest(f.path)).map((f) => f.path);
  const layering = layeringFor(input.config.maturity, sourcePaths);

  // ---- complexity per file
  const thresholds = { complexity: complexityThreshold, largeLines: largeFunctionLines, minListed: minFunctionComplexity };
  const measured = new Map(files.map((f) => [f.path, measureFile(f, thresholds)]));

  // ---- edges between files
  const cycleOf = new Map<string, number>();
  analysis.cycles.forEach((c, i) => c.modules.forEach((m) => cycleOf.set(m, i)));
  const findingKeys = new Set(input.findings.map((f) => f.key));
  const findingByKey = new Map<string, Finding>();
  for (const f of input.findings) if (!findingByKey.has(f.key)) findingByKey.set(f.key, f);
  const edgeId = unique();
  const fileEdges: GraphEdge[] = [];
  for (const e of analysis.edges as readonly DependencyEdge[]) {
    const from = byPath.get(e.source);
    if (!from || !byPath.has(e.target)) continue;
    const a = layering.layerOf(e.source);
    const b = layering.layerOf(e.target);
    const flags: string[] = [];
    if (findingKeys.has(`layer-violation|${e.source}|${e.target}`) || findingKeys.has(`layer-violation|${e.source}|${e.target}|service-bypass`)) flags.push('layer-violation');
    if (findingKeys.has(`boundary-bypass|${e.source}|${e.target}`)) flags.push('boundary-bypass');
    const baseCertainty: Certainty = layering.source === 'configured' ? 'high' : 'medium';
    const lowered: Certainty = baseCertainty === 'high' ? 'medium' : 'low';
    const crossModule = moduleKey(e.source) !== moduleKey(e.target);
    const fromPackage = packageOf(e.source);
    const toPackage = packageOf(e.target);
    fileEdges.push({
      id: edgeId(`edge:${shortHash(`${e.source}\0${e.target}\0${e.kind}`)}`),
      source: fileId(e.source),
      target: fileId(e.target),
      kind: e.kind,
      runtime: e.runtime,
      count: e.count,
      lines: e.lines,
      names: e.names,
      nameCount: e.nameCount,
      confidence: from.lang === 'python' ? (from.parse ? 'low' : 'medium') : from.parse ? 'medium' : 'high',
      ...(a && b && a.name !== b.name && layering.source !== 'none' ? { layer: { from: a.name, to: b.name, direction: b.rank < a.rank ? ('up' as const) : ('down' as const), source: layering.source as 'configured' | 'inferred', certainty: e.runtime ? baseCertainty : lowered } } : {}),
      ...(crossModule ? { crossModule: true } : {}),
      ...(fromPackage !== undefined && toPackage !== undefined && fromPackage !== toPackage ? { crossPackage: true } : {}),
      ...(e.runtime && cycleOf.has(e.source) && cycleOf.get(e.source) === cycleOf.get(e.target) ? { inCycle: true } : {}),
      ...(flags.length > 0 ? { flags } : {}),
    });
  }

  const upwardBySource = new Map<string, number>();
  for (const e of fileEdges) if (e.layer?.direction === 'up') upwardBySource.set(e.source, (upwardBySource.get(e.source) ?? 0) + 1);

  // ---- degrees (distinct file pairs)
  const pairs = new Set<string>();
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const e of analysis.edges) {
    const key = `${e.source}\0${e.target}`;
    if (pairs.has(key)) continue;
    pairs.add(key);
    outDegree.set(e.source, (outDegree.get(e.source) ?? 0) + 1);
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }
  const totals = files.map((f) => (inDegree.get(f.path) ?? 0) + (outDegree.get(f.path) ?? 0)).filter((n) => n > 0).sort((a, b) => a - b);
  const hubThreshold = Math.max(HUB_MIN, percentile(totals, 95));

  // ---- duplicates
  const dupIds = unique();
  const duplicates: DuplicateCluster[] = [];
  const dupByFile = new Map<string, Set<string>>();
  for (const f of input.findings) {
    const ev = f.duplicate;
    if (!ev) continue;
    const id = dupIds(`dup:${shortHash(`${f.rule}\0${f.key}`)}`);
    const members: ClusterMember[] = ev.locations.slice(0, 12).map((l) => ({ file: l.file, line: l.line, ...(l.end !== undefined ? { end: l.end } : {}), name: clip(l.name, 120), exported: l.exported, node: fileId(l.file) }));
    for (const l of ev.locations) dupByFile.set(l.file, (dupByFile.get(l.file) ?? new Set()).add(id));
    duplicates.push({
      id,
      rule: f.rule,
      detection: ev.detection,
      severity: f.severity,
      confidence: f.confidence,
      similarity: Math.round(ev.similarity * 10000) / 10000,
      similarityMethod: ev.similarityMethod,
      members,
      ...(ev.reuse ? { reuse: { file: ev.reuse.location.file, line: ev.reuse.location.line, name: clip(ev.reuse.location.name, 120), reasons: ev.reuse.reasons.slice(0, 5).map((r) => clip(r, MAX_TEXT)) } } : {}),
      comparisons: ev.comparisons.slice(0, 11).map((c) => ({
        file: c.other.file, line: c.other.line, name: clip(c.other.name, 120), similarity: Math.round(c.similarity * 10000) / 10000, parameters: c.parameters.verdict,
        callsOnlyReference: c.calls.onlyReference.slice(0, 10), callsOnlyOther: c.calls.onlyOther.slice(0, 10), identifiersOnlyReference: c.identifiers.onlyReference.slice(0, 10), identifiersOnlyOther: c.identifiers.onlyOther.slice(0, 10),
        ...(c.tokens.reference !== undefined ? { tokensReference: c.tokens.reference } : {}), ...(c.tokens.other !== undefined ? { tokensOther: c.tokens.other } : {}),
      })),
      caveats: ev.caveats.slice(0, 6).map((c) => clip(c, MAX_TEXT)),
      findingId: findingId(f),
    });
  }
  duplicates.sort((a, b) => compareText(a.rule, b.rule) || compareText(a.members[0]?.file ?? '', b.members[0]?.file ?? '') || (a.members[0]?.line ?? 0) - (b.members[0]?.line ?? 0) || compareText(a.id, b.id));

  // ---- nodes
  const roleSets = new Map<string, Set<NodeRole>>();
  const addRole = (file: string, role: NodeRole): void => void roleSets.set(file, (roleSets.get(file) ?? new Set()).add(role));
  const orphanSet = new Set(analysis.graph.nodes.filter((n) => n.orphan).map((n) => n.id));
  for (const e of analysis.entryFiles) addRole(e, 'entry');
  for (const f of files) {
    if (isTest(f.path)) addRole(f.path, 'test');
    if (orphanSet.has(f.path)) addRole(f.path, 'orphan');
    if (cycleOf.has(f.path)) addRole(f.path, 'in-cycle');
    if (!inDegree.has(f.path) && !outDegree.has(f.path)) addRole(f.path, 'isolated');
    if (f.reexports.length > 0 && /^(?:index|__init__)\.[a-z]+$/.test(f.path.split('/').pop() ?? '')) addRole(f.path, 'barrel');
    if ((inDegree.get(f.path) ?? 0) + (outDegree.get(f.path) ?? 0) >= hubThreshold) addRole(f.path, 'hub');
  }

  const nodes: GraphNode[] = files.map((f) => {
    const m = measured.get(f.path);
    const directory = path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path);
    const layer = layering.layerOf(f.path);
    const pkg = packageOf(f.path);
    return {
      id: fileId(f.path),
      kind: 'file',
      label: path.posix.basename(f.path),
      path: f.path,
      language: f.lang,
      module: moduleId(moduleKey(f.path)),
      ...(pkg !== undefined ? { package: packageId(pkg) } : {}),
      directory,
      ...(layer ? { layer: layer.name } : {}),
      lines: f.lines,
      bytes: f.bytes,
      exports: f.symbols.filter((s) => s.exportName).length,
      degree: { in: inDegree.get(f.path) ?? 0, out: outDegree.get(f.path) ?? 0 },
      roles: ROLE_ORDER.filter((r) => roleSets.get(f.path)?.has(r)),
      analysis: f.parse ? { status: f.parse.limit ? 'not-analysed' : 'partial', detail: clip(describeHealth(f.parse), MAX_TEXT) } : { status: 'ok' },
      ...(m ? { complexity: m.node } : {}),
      ...(dupByFile.has(f.path) ? { duplicateClusters: dupByFile.get(f.path)?.size } : {}),
      ...(findingsByFile.has(f.path) ? { findings: findingsByFile.get(f.path) } : {}),
    };
  });

  // ---- external packages and unresolved imports
  const extEdges: GraphEdge[] = [];
  const extNodes = new Map<string, GraphNode>();
  if (includeExternal) {
    const extFiles = new Map<string, Set<string>>();
    for (const [file, pkgs] of [...analysis.externals].sort((a, b) => compareText(a[0], b[0]))) {
      for (const [name, use] of [...pkgs].sort((a, b) => compareText(a[0], b[0]))) {
        const set = extFiles.get(name) ?? new Set<string>();
        set.add(file);
        extFiles.set(name, set);
        extEdges.push({ id: edgeId(`edge:${shortHash(`${file}\0ext:${name}\0external`)}`), source: fileId(file), target: externalId(name), kind: 'external', via: use.kind ?? (use.typeOnly ? 'type-import' : 'import'), runtime: use.runtime ?? !use.typeOnly, count: 1, lines: [use.line], names: (use.names ?? []).slice(0, 12), nameCount: use.nameCount ?? (use.names ?? []).length, confidence: 'high' });
      }
    }
    for (const [name, set] of [...extFiles].sort((a, b) => compareText(a[0], b[0]))) extNodes.set(name, { id: externalId(name), kind: 'external', label: name, degree: { in: set.size, out: 0 }, roles: [] });
  }
  const unresolvedNodes: GraphNode[] = [];
  const unresolvedEdges: GraphEdge[] = [];
  const unresolvedSeen = new Set<string>();
  for (const u of [...analysis.unresolved, ...analysis.unsupported].sort((a, b) => compareText(a.file, b.file) || a.line - b.line || compareText(a.spec, b.spec))) {
    const id = unresolvedId(u.file, u.spec);
    if (unresolvedSeen.has(id)) continue;
    unresolvedSeen.add(id);
    unresolvedNodes.push({ id, kind: 'unresolved', label: clip(u.spec, 200), degree: { in: 1, out: 0 }, roles: [] });
    const confidence = u.reason === 'unsupported' || u.reason === 'not-indexed' || !complete ? 'low' : u.reason === 'not-found' && u.spec.startsWith('.') ? 'high' : 'medium';
    unresolvedEdges.push({ id: edgeId(`edge:${shortHash(`${u.file}\0${id}\0unresolved`)}`), source: fileId(u.file), target: id, kind: 'unresolved', ...(u.kind ? { via: u.kind } : {}), ...(u.runtime !== undefined ? { runtime: u.runtime } : {}), count: 1, lines: [u.line], names: [], nameCount: 0, confidence, flags: [u.reason] });
  }
  const allNodes = [...nodes, ...extNodes.values(), ...unresolvedNodes];
  const allEdges = [...fileEdges, ...extEdges, ...unresolvedEdges];

  // ---- groups (modules, and packages in a multi-package workspace)
  const moduleFiles = new Map<string, string[]>();
  for (const f of files) moduleFiles.set(moduleKey(f.path), [...(moduleFiles.get(moduleKey(f.path)) ?? []), f.path]);
  const crossIn = new Map<string, number>();
  const crossOut = new Map<string, number>();
  const bump = (map: Map<string, number>, key: string): void => void map.set(key, (map.get(key) ?? 0) + 1);
  const modulePairs = new Map<string, { source: string; target: string; pairs: Set<string>; runtime: Set<string>; kinds: Set<EdgeKindName> }>();
  const packagePairSeen = new Set<string>();
  for (const e of analysis.edges) {
    const a = moduleKey(e.source);
    const b = moduleKey(e.target);
    const pairKey = `${e.source}\0${e.target}`;
    if (a !== b) {
      const key = `${a}\0${b}`;
      const entry = modulePairs.get(key) ?? { source: a, target: b, pairs: new Set<string>(), runtime: new Set<string>(), kinds: new Set<EdgeKindName>() };
      if (!entry.pairs.has(pairKey)) {
        bump(crossOut, `module:${a}`);
        bump(crossIn, `module:${b}`);
      }
      entry.pairs.add(pairKey);
      if (e.runtime) entry.runtime.add(pairKey);
      entry.kinds.add(e.kind);
      modulePairs.set(key, entry);
    }
    const pa = packageOf(e.source);
    const pb = packageOf(e.target);
    if (pa !== undefined && pb !== undefined && pa !== pb && !packagePairSeen.has(pairKey)) {
      packagePairSeen.add(pairKey);
      bump(crossOut, `package:${pa}`);
      bump(crossIn, `package:${pb}`);
    }
  }

  // module-level cycles over load-time dependencies
  const moduleAdjacency = new Map<string, string[]>();
  for (const entry of modulePairs.values()) if (entry.runtime.size > 0) moduleAdjacency.set(entry.source, [...(moduleAdjacency.get(entry.source) ?? []), entry.target]);
  const moduleCycles = findCycles([...moduleFiles.keys()], moduleAdjacency);
  const moduleCycleOf = new Map<string, number>();
  moduleCycles.forEach((c, i) => c.modules.forEach((m) => moduleCycleOf.set(m, i)));

  const groupStats = (members: readonly string[]): Pick<GraphGroup, 'files' | 'lines' | 'functions' | 'maxComplexity' | 'duplicateClusters'> => {
    let lines = 0;
    let functions = 0;
    let max: number | undefined;
    const clusters = new Set<string>();
    for (const p of members) {
      lines += byPath.get(p)?.lines ?? 0;
      const c = measured.get(p)?.node;
      if (c?.status === 'measured') {
        functions += c.functions ?? 0;
        max = Math.max(max ?? 0, c.max ?? 0);
      }
      for (const id of dupByFile.get(p) ?? []) clusters.add(id);
    }
    return { files: members.length, lines, functions, ...(max !== undefined ? { maxComplexity: max } : {}), duplicateClusters: clusters.size };
  };

  const groups: GraphGroup[] = [];
  const moduleHasEntry = new Set<string>();
  for (const [key, members] of [...moduleFiles].sort((a, b) => compareText(a[0], b[0]))) {
    const id = moduleId(key);
    if (members.some((p) => roleSets.get(p)?.has('entry'))) moduleHasEntry.add(id);
    const owners = new Set(members.map((p) => packageOf(p)));
    const owner = owners.size === 1 ? [...owners][0] : undefined;
    groups.push({
      id, kind: 'module', label: key.includes('::') ? key.split('::')[1] : key, ...(owner !== undefined ? { parent: packageId(owner) } : {}),
      ...groupStats(members), crossIn: crossIn.get(id) ?? 0, crossOut: crossOut.get(id) ?? 0, deadCandidates: 0, roles: moduleCycleOf.has(key) ? ['in-cycle'] : [],
    });
  }
  if (pkgDirs.length > 0) {
    const members = new Map<string, string[]>();
    for (const f of files) {
      const p = packageOf(f.path);
      if (p !== undefined) members.set(p, [...(members.get(p) ?? []), f.path]);
    }
    for (const dir of pkgDirs) {
      const pkg = project.packages.find((p) => p.dir === dir);
      const list = members.get(dir) ?? [];
      groups.push({ id: packageId(dir), kind: 'package', label: pkg?.name ?? (dir === '' ? '(root)' : dir), ...groupStats(list), crossIn: crossIn.get(packageId(dir)) ?? 0, crossOut: crossOut.get(packageId(dir)) ?? 0, deadCandidates: 0, roles: [] });
    }
  }

  // ---- dead / orphan leads
  const dead = deriveDead({
    project, analysis, findings: input.findings, findingId, moduleOf: (file) => moduleId(moduleKey(file)), isTest, groups, moduleHasEntry,
  });
  const deadByGroup = count(dead.items.filter((d) => d.module), (d) => d.module as string);
  const disconnected = new Set(dead.items.filter((d) => d.category === 'disconnected-module').map((d) => d.module));
  for (const g of groups) {
    g.deadCandidates = deadByGroup.get(g.id) ?? 0;
    if (g.kind === 'module' && disconnected.has(g.id)) g.roles.push('disconnected');
  }

  // ---- cycles
  const cycles: CycleRecord[] = [];
  const cycleIds = unique();
  for (const c of analysis.cycles) {
    const key = `circular-dependency|${[...c.modules].sort(compareText).join(',')}`;
    const finding = findingByKey.get(key);
    cycles.push({ id: cycleIds(`cycle:file:${shortHash(c.modules.join('\0'))}`), level: 'file', size: c.modules.length, members: c.modules.map(fileId), path: c.path.map(fileId), certainty: 'confirmed', severity: finding?.severity ?? 'medium', ...(finding ? { findingId: findingId(finding) } : {}) });
  }
  for (const c of moduleCycles) {
    const key = `module-cycle|${[...c.modules].sort(compareText).join(',')}`;
    const finding = findingByKey.get(key);
    cycles.push({ id: cycleIds(`cycle:module:${shortHash(c.modules.join('\0'))}`), level: 'module', size: c.modules.length, members: c.modules.map(moduleId), path: c.path.map(moduleId), certainty: 'high', severity: finding?.severity ?? 'low', ...(finding ? { findingId: findingId(finding) } : {}) });
  }
  cycles.sort((a, b) => compareText(a.level, b.level) || compareText(a.members[0] ?? '', b.members[0] ?? ''));

  const moduleEdges: ModuleEdge[] = [...modulePairs.values()]
    .map((e): ModuleEdge => ({
      source: moduleId(e.source), target: moduleId(e.target), files: e.pairs.size, runtime: e.runtime.size,
      kinds: KIND_ORDER.filter((k) => e.kinds.has(k)),
      ...(e.runtime.size > 0 && moduleCycleOf.has(e.source) && moduleCycleOf.get(e.source) === moduleCycleOf.get(e.target) ? { inCycle: true } : {}),
    }))
    .sort((a, b) => compareText(a.source, b.source) || compareText(a.target, b.target));

  // ---- findings
  const records: FindingRecord[] = input.findings.map((f) => ({
    id: findingId(f), rule: f.rule, severity: f.severity, confidence: f.confidence, certainty: certaintyOfFinding(f, complete), method: f.method,
    ...(f.classification ? { classification: f.classification } : {}), file: f.file, ...(f.line !== undefined ? { line: f.line } : {}),
    message: clip(f.message, 600), count: f.count, evidence: f.evidence.slice(0, MAX_EVIDENCE).map((e) => clip(e, MAX_TEXT)), remediation: clip(f.remediation, 600),
  }));

  // ---- complexity section
  const allFunctions: FunctionRecord[] = [...measured.values()].flatMap((m) => m.records);
  allFunctions.sort((a, b) => b.cc - a.cc || compareText(a.file, b.file) || a.line - b.line || compareText(a.id, b.id));
  const nodesMeasured = [...measured.values()].filter((m) => m.node.status === 'measured');
  const ccTotal = [...measured.values()].reduce((n, m) => n + (m.node.status === 'measured' ? (m.node.total ?? 0) : 0), 0);
  const fnCount = [...measured.values()].reduce((n, m) => n + m.counted, 0);
  const complexityTotals = {
    functions: fnCount,
    measuredFiles: nodesMeasured.length,
    unmeasuredFiles: files.length - nodesMeasured.length,
    max: nodesMeasured.reduce((m, x) => Math.max(m, x.node.max ?? 0), 0),
    mean: fnCount > 0 ? round2(ccTotal / fnCount) : 0,
    over: nodesMeasured.reduce((n, x) => n + (x.node.over ?? 0), 0),
    large: allFunctions.filter((f) => f.large).length,
  };

  // ---- hotspots: a file with at least two independent signals, each a measured value against a stated threshold
  const hotspots: Hotspot[] = [];
  const hotIds = unique();
  const nodeByPath = new Map(nodes.map((x) => [x.path as string, x]));
  for (const f of files) {
    const n = nodeByPath.get(f.path) as GraphNode;
    const signals: Hotspot['signals'] = [];
    const total = n.degree.in + n.degree.out;
    if (total >= hubThreshold) signals.push({ name: 'highly-connected', value: total, threshold: hubThreshold, detail: `${n.degree.in} file(s) import it and it imports ${n.degree.out}` });
    const max = n.complexity?.max ?? 0;
    if (max > complexityThreshold) signals.push({ name: 'complex-function', value: max, threshold: complexityThreshold + 1, detail: `its most complex function has cyclomatic complexity ${max}` });
    if (cycleOf.has(f.path)) signals.push({ name: 'in-cycle', value: analysis.cycles[cycleOf.get(f.path) as number].modules.length, threshold: 2, detail: 'it takes part in a load-time import cycle' });
    if (f.lines >= LARGE_FILE_LINES) signals.push({ name: 'large-file', value: f.lines, threshold: LARGE_FILE_LINES, detail: `${f.lines} lines` });
    const dups = dupByFile.get(f.path)?.size ?? 0;
    if (dups > 0) signals.push({ name: 'duplicated-code', value: dups, threshold: 1, detail: `${dups} duplicate cluster(s) include code from it` });
    const up = upwardBySource.get(n.id) ?? 0;
    if (up > 0) signals.push({ name: 'against-layers', value: up, threshold: 1, detail: `${up} import(s) go against the direction of the layers` });
    if (signals.length < 2) continue;
    const score = signals.length;
    hotspots.push({ id: hotIds(`hotspot:${shortHash(f.path)}`), node: n.id, file: f.path, score, severity: score >= 4 ? 'high' : score === 3 ? 'medium' : 'low', certainty: f.parse ? 'low' : complete ? 'medium' : 'low', signals });
  }
  hotspots.sort((a, b) => b.score - a.score || compareText(a.file, b.file));

  // ---- assemble
  const status = analysisStatus(input);
  status.notes.push(...dead.notes);
  const languages: Record<string, { files: number; lines: number }> = {};
  for (const f of [...files].sort((a, b) => compareText(a.lang, b.lang))) {
    const entry = (languages[f.lang] ??= { files: 0, lines: 0 });
    entry.files++;
    entry.lines += f.lines;
  }
  const document: GraphDocument = {
    schema: GRAPH_SCHEMA,
    schemaVersion: GRAPH_SCHEMA_VERSION,
    generator: { name: 'guardstack-ai', version: options.version },
    repository: {
      name: path.basename(project.root) || 'workspace', files: files.length, eligibleFiles: project.eligible, lines: files.reduce((n, f) => n + f.lines, 0), languages,
      workspacePackages: [...project.packages].sort((a, b) => compareText(a.dir, b.dir)).map((p) => ({ dir: p.dir, ...(p.name ? { name: p.name } : {}) })),
    },
    analysis: status,
    ...(input.maturity ? { maturity: { profile: input.maturity.profile, mode: input.maturity.mode, confidence: input.maturity.assessment.confidence } } : {}),
    options: { includeExternal, complexityThreshold, largeFunctionLines, minFunctionComplexity, maxItems },
    metrics: {
      nodes: { files: nodes.length, external: extNodes.size, unresolved: unresolvedNodes.length },
      edges: edgeMetrics(allEdges, pairs.size),
      groups: { modules: groups.filter((g) => g.kind === 'module').length, packages: groups.filter((g) => g.kind === 'package').length },
      cycles: { files: analysis.cycles.length, modules: moduleCycles.length },
      degree: { maxIn: Math.max(0, ...inDegree.values()), maxOut: Math.max(0, ...outDegree.values()), hubThreshold },
      layering: { source: layering.source, layers: layering.layers, violations: fileEdges.filter((e) => e.layer?.direction === 'up').length },
      sections,
    },
    groups,
    nodes: allNodes,
    edges: allEdges.sort((a, b) => compareText(a.source, b.source) || compareText(a.target, b.target) || compareText(a.kind, b.kind)),
    moduleEdges,
    cycles,
    findings: capSection(records, maxItems, sections, 'findings'),
    dead: capSection(dead.items, maxItems, sections, 'dead'),
    duplicates: capSection(duplicates, maxItems, sections, 'duplicates'),
    complexity: {
      metric: METRIC_DESCRIPTION,
      bands: BANDS,
      totals: complexityTotals,
      functions: capSection(allFunctions, maxItems, sections, 'functions'),
    },
    hotspots: capSection(hotspots, maxItems, sections, 'hotspots'),
  };
  return document;
}
