import ignore from 'ignore';
import { compareText } from '../../utils/text.js';
import { CERTAINTY_RANK, SEVERITY_RANK, type GraphDocument, type GraphFilterSpec } from './schema.js';

export const isEmptyFilter = (spec: GraphFilterSpec): boolean =>
  !spec.paths?.length && !spec.modules?.length && !spec.minSeverity && !spec.minCertainty && !spec.rules?.length && !spec.cyclesOnly && !spec.withFindings;

// A view of a document. The lists (nodes, edges, findings, dead leads, clusters, functions, hotspots, cycles) are cut down to what
// matches; everything that describes the whole analysis (repository, analysis, groups, complexity totals, a node's degree) is left
// exactly as it was, so a filtered export never makes a partial picture look like the whole one. `options.filter` records the filter
// and `metrics.sections` records how much each list lost.
export function filterGraph(doc: GraphDocument, spec: GraphFilterSpec): GraphDocument {
  if (isEmptyFilter(spec)) return doc;

  const pathMatcher = spec.paths?.length ? ignore().add(spec.paths) : undefined;
  const moduleSet = spec.modules?.length ? new Set(spec.modules) : undefined;
  const ruleSet = spec.rules?.length ? new Set(spec.rules) : undefined;
  const severityOk = (s: keyof typeof SEVERITY_RANK): boolean => !spec.minSeverity || SEVERITY_RANK[s] <= SEVERITY_RANK[spec.minSeverity];
  const certaintyOk = (c: keyof typeof CERTAINTY_RANK): boolean => !spec.minCertainty || CERTAINTY_RANK[c] >= CERTAINTY_RANK[spec.minCertainty];

  // Findings first: "withFindings" and the severity and rule filters decide which files stay.
  const findings = doc.findings.filter((f) => severityOk(f.severity) && certaintyOk(f.certainty) && (!ruleSet || ruleSet.has(f.rule)));
  // A record that names its finding follows that finding's rule; one that does not belong to no rule, so a rule filter leaves it out.
  const ruleByFinding = new Map(doc.findings.map((f) => [f.id, f.rule]));
  const ruleOk = (findingId: string | undefined): boolean => !ruleSet || (findingId !== undefined && ruleSet.has(ruleByFinding.get(findingId) ?? ''));
  const filesWithFindings = new Set(findings.map((f) => f.file));
  const inCycle = new Set(doc.cycles.filter((c) => c.level === 'file').flatMap((c) => c.members));

  const keptFiles = new Set<string>();
  for (const n of doc.nodes) {
    if (n.kind !== 'file' || !n.path) continue;
    if (pathMatcher && !pathMatcher.ignores(n.path)) continue;
    if (moduleSet && !(n.module && (moduleSet.has(n.module) || moduleSet.has(n.module.replace(/^module:/, ''))))) continue;
    if (spec.cyclesOnly && !inCycle.has(n.id)) continue;
    if (spec.withFindings && !filesWithFindings.has(n.path)) continue;
    keptFiles.add(n.path);
  }
  const keptNode = new Set([...keptFiles].map((p) => `file:${p}`));

  const nodes = doc.nodes.filter((n) => keptNode.has(n.id));
  // External packages and unresolved imports stay when a kept file reaches them.
  const edges = doc.edges.filter((e) => keptNode.has(e.source) && (keptNode.has(e.target) || e.kind === 'external' || e.kind === 'unresolved'));
  const reached = new Set(edges.map((e) => e.target));
  const extras = doc.nodes.filter((n) => n.kind !== 'file' && reached.has(n.id));

  const keepsFile = (file: string | undefined): boolean => file !== undefined && keptFiles.has(file);
  const modulesKept = new Set(nodes.map((n) => n.module).filter((m): m is string => m !== undefined));
  const cycles = doc.cycles.filter((c) => (c.level === 'file' ? c.members.some((m) => keptNode.has(m)) : c.members.some((m) => modulesKept.has(m))) && severityOk(c.severity) && certaintyOk(c.certainty) && ruleOk(c.findingId));
  const dead = doc.dead.filter((d) => certaintyOk(d.certainty) && ruleOk(d.findingId) && (d.file !== undefined ? keepsFile(d.file) : d.module !== undefined && modulesKept.has(d.module)));
  const duplicates = doc.duplicates.filter((c) => severityOk(c.severity) && (!ruleSet || ruleSet.has(c.rule)) && c.members.some((m) => keepsFile(m.file)));
  const functions = doc.complexity.functions.filter((f) => keepsFile(f.file) && certaintyOk(f.certainty));
  const hotspots = doc.hotspots.filter((h) => keepsFile(h.file) && severityOk(h.severity) && certaintyOk(h.certainty));

  const sections = { ...doc.metrics.sections };
  const note = (name: string, total: number, included: number): void => void (sections[name] = { total, included });
  note('nodes', doc.nodes.length, nodes.length + extras.length);
  note('edges', doc.edges.length, edges.length);
  note('findings', sections.findings?.total ?? doc.findings.length, findings.filter((f) => keepsFile(f.file)).length);
  note('dead', sections.dead?.total ?? doc.dead.length, dead.length);
  note('duplicates', sections.duplicates?.total ?? doc.duplicates.length, duplicates.length);
  note('functions', sections.functions?.total ?? doc.complexity.functions.length, functions.length);
  note('hotspots', sections.hotspots?.total ?? doc.hotspots.length, hotspots.length);
  note('cycles', doc.cycles.length, cycles.length);

  const keptModuleIds = new Set([...modulesKept]);
  const fileSpec: GraphFilterSpec = {
    ...(spec.paths?.length ? { paths: [...spec.paths].sort(compareText) } : {}),
    ...(spec.modules?.length ? { modules: [...spec.modules].sort(compareText) } : {}),
    ...(spec.minSeverity ? { minSeverity: spec.minSeverity } : {}),
    ...(spec.minCertainty ? { minCertainty: spec.minCertainty } : {}),
    ...(spec.rules?.length ? { rules: [...spec.rules].sort(compareText) } : {}),
    ...(spec.cyclesOnly ? { cyclesOnly: true } : {}),
    ...(spec.withFindings ? { withFindings: true } : {}),
  };

  return {
    ...doc,
    analysis: { ...doc.analysis, notes: [...doc.analysis.notes, 'This document is a filtered view: nodes, edges and findings that do not match the filter are left out. Severity, certainty and rule filters apply to every list that carries that field (functions and hotspots have no rule, so a rule filter does not narrow them). Totals, metrics, groups and complexity totals describe the whole analysis.'] },
    options: { ...doc.options, filter: fileSpec },
    metrics: { ...doc.metrics, sections },
    nodes: [...nodes, ...extras],
    edges,
    moduleEdges: doc.moduleEdges.filter((e) => keptModuleIds.has(e.source) && keptModuleIds.has(e.target)),
    cycles,
    findings: findings.filter((f) => keepsFile(f.file)),
    dead,
    duplicates,
    complexity: { ...doc.complexity, functions },
    hotspots,
  };
}
