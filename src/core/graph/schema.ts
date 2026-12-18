import type { Confidence, Severity } from '../ast/rules.js';

// The architecture graph document: what `guardian graph export` writes and what the HTML report embeds.
//
// Contract (see docs/graph-schema.md):
//   - `schema` and `schemaVersion` identify the format. The version is semver. A new optional field or a new enum value is a MINOR
//     change; renaming, removing or re-typing a field, or changing what a field means, is a MAJOR change. Consumers should check the
//     major version and ignore fields they do not know.
//   - The document is deterministic: the same workspace content and options produce byte-identical JSON. It contains no timestamp, no
//     absolute path, no user name and no machine identifier. Every array is sorted by a documented key.
//   - Every node, edge, cycle, finding, duplicate and complexity record comes from the local analysis (Tree-sitter extraction, the
//     import resolver, the existing finding rules). Nothing is estimated or invented: a value that could not be measured is absent and
//     says why (`status`, `analysis.reasons`).
export const GRAPH_SCHEMA = 'guardstack.graph';
export const GRAPH_SCHEMA_VERSION = '1.2.0';

// How far a claim can be trusted, one scale for every item the report shows.
//   confirmed  a positive fact read straight from the syntax tree or the resolved import graph (a cycle, an edge, a measured complexity).
//              Never used for a claim of absence.
//   high       a claim of absence (nothing imports this) on a scan that saw every file, with no runtime-loading signal pointing at it
//   medium     high, but with a reason it could still be wrong (outside consumers, a derived or transitive claim)
//   low        a weak or inferred signal (names, layout, a damaged file, a runtime-loading signal)
//   unknown    the analysis was incomplete, so the claim cannot be assessed; it is a lead, not a result
export const CERTAINTIES = ['confirmed', 'high', 'medium', 'low', 'unknown'] as const;
export type Certainty = (typeof CERTAINTIES)[number];

export type NodeKind = 'file' | 'external' | 'unresolved';
export type EdgeKindName = 'import' | 'type-import' | 'reexport' | 'require' | 'dynamic';
export type NodeRole = 'entry' | 'test' | 'orphan' | 'in-cycle' | 'isolated' | 'barrel' | 'hub';

export type AnalysisReason = { code: string; message: string; count?: number };

export type AnalysisStatus = {
  status: 'complete' | 'partial';
  // Mirrors Project.complete: true only when every eligible file was read and parsed and every manifest and tsconfig loaded.
  complete: boolean;
  reasons: AnalysisReason[];
  coverage: { eligibleFiles: number; indexedFiles: number; unindexedFiles: number };
  // Extensions of importer-capable files in the workspace that are NOT analysed (.vue, .svelte, .astro, .mdx): they have no node, no edge
  // and no complexity, and a file that only they import can look unused.
  unsupportedLanguages: string[];
  skipped: { path: string; reason: string }[];
  parseIssues: { path: string; status: 'recovered' | 'degraded'; errors: number; limit?: 'depth' | 'nodes' }[];
  configProblems: string[];
  // Notes from the duplicate search when a candidate or finding cap cut it short.
  searchLimits: string[];
  unresolvedImports: number;
  unsupportedImports: number;
  // Things the reader should know that do not make the analysis partial (no entry point was found, so reachability was not judged).
  notes: string[];
};

export type GraphGroup = {
  id: string;
  kind: 'package' | 'module';
  label: string;
  // The package that holds a module, when the workspace is a monorepo.
  parent?: string;
  files: number;
  lines: number;
  // Edges that leave the group or enter it, counted once per file-to-file dependency.
  crossIn: number;
  crossOut: number;
  functions: number;
  maxComplexity?: number;
  duplicateClusters: number;
  deadCandidates: number;
  roles: ('disconnected' | 'in-cycle')[];
};

export type NodeComplexity = {
  status: 'measured' | 'unavailable';
  // Why a file has no measurement (only when status is 'unavailable').
  reason?: string;
  functions?: number;
  max?: number;
  total?: number;
  mean?: number;
  over?: number;
  partial?: boolean;
};

export type GraphNode = {
  id: string;
  kind: NodeKind;
  label: string;
  path?: string;
  language?: string;
  module?: string;
  package?: string;
  directory?: string;
  layer?: string;
  lines?: number;
  bytes?: number;
  exports?: number;
  // Resolved dependencies between indexed files: `in` files that depend on this one, `out` files this one depends on.
  degree: { in: number; out: number };
  roles: NodeRole[];
  // 'ok' the file was parsed cleanly; 'partial' Tree-sitter repaired syntax errors (symbols and imports may be missing);
  // 'not-analysed' the file exceeded a parser budget and nothing was extracted.
  analysis?: { status: 'ok' | 'partial' | 'not-analysed'; detail?: string };
  complexity?: NodeComplexity;
  duplicateClusters?: number;
  findings?: number;
};

export type GraphEdge = {
  id: string;
  source: string;
  target: string;
  kind: EdgeKindName | 'unresolved' | 'external';
  // Only on an 'external' or 'unresolved' edge: how the package or the specifier is imported (a load-time import wins over a lazy or
  // type-only one). Added in 1.1.0 for external edges, in 1.2.0 for unresolved edges. Absent on an unresolved edge from an older document.
  via?: EdgeKindName;
  // True when the dependency runs at load time (not lazy, not type-only). Present on every file, 'external' and (from 1.2.0 on) 'unresolved'
  // edge; absent only on an 'unresolved' edge read from an older document. On an edge that merges several imports it is true if any of them
  // runs at load time.
  runtime?: boolean;
  count: number;
  lines: number[];
  // At most 12 names, sorted ('*' is a whole-module import). `nameCount` is the exact number of distinct names before that cut (it is not
  // capped at the 100 names the analysis keeps).
  names: string[];
  nameCount: number;
  // How sure the edge is. high: resolved to exactly one indexed file by specifier. medium: Python import resolution (search roots).
  // low: lowered one step because the importing file has syntax errors, so the import may be misread.
  confidence: Confidence;
  // 'up' is an import against the direction of the layers; only set when both ends belong to a known layer.
  layer?: { from: string; to: string; direction: 'down' | 'same' | 'up'; source: 'configured' | 'inferred'; certainty: Certainty };
  crossModule?: boolean;
  crossPackage?: boolean;
  inCycle?: boolean;
  flags?: string[];
};

export type ModuleEdge = { source: string; target: string; files: number; runtime: number; kinds: EdgeKindName[]; inCycle?: boolean };

export type CycleRecord = {
  id: string;
  level: 'file' | 'module';
  size: number;
  members: string[];
  // The shortest loop through the first member (file level only), ending where it started.
  path?: string[];
  certainty: Certainty;
  severity: Severity;
  findingId?: string;
};

export type FindingRecord = {
  id: string;
  rule: string;
  severity: Severity;
  confidence: Confidence;
  certainty: Certainty;
  method: string;
  classification?: string;
  file: string;
  line?: number;
  message: string;
  count: number;
  evidence: string[];
  remediation: string;
};

export type DeadCategory = 'unused-export' | 'orphan-file' | 'unreachable-module' | 'unresolved-import' | 'unsupported-import' | 'disconnected-module';

// A lead, never a verdict: the report never says "dead", only "no importer found" with the evidence and how far to trust it.
export type DeadItem = {
  id: string;
  category: DeadCategory;
  certainty: Certainty;
  file?: string;
  line?: number;
  symbol?: string;
  module?: string;
  message: string;
  evidence: string[];
  findingId?: string;
};

export type ClusterMember = { file: string; line: number; end?: number; name: string; exported: boolean; node: string };

export type DuplicateCluster = {
  id: string;
  rule: string;
  detection: string;
  severity: Severity;
  confidence: Confidence;
  similarity: number;
  similarityMethod: string;
  members: ClusterMember[];
  reuse?: { file: string; line: number; name: string; reasons: string[] };
  comparisons: { file: string; line: number; name: string; similarity: number; parameters: string; callsOnlyReference: string[]; callsOnlyOther: string[]; identifiersOnlyReference: string[]; identifiersOnlyOther: string[]; tokensReference?: number; tokensOther?: number }[];
  caveats: string[];
  findingId: string;
};

export type ComplexityBand = 'simple' | 'moderate' | 'high' | 'very-high';

export type FunctionRecord = {
  id: string;
  node: string;
  file: string;
  name: string;
  kind: 'function' | 'method' | 'arrow' | 'anonymous';
  line: number;
  end: number;
  lines: number;
  cc: number;
  band: ComplexityBand;
  large: boolean;
  // The syntax tree under this function had an error, so the real value may be higher.
  partial: boolean;
  certainty: Certainty;
  reasons: string[];
};

export type Hotspot = {
  id: string;
  node: string;
  file: string;
  score: number;
  severity: Severity;
  certainty: Certainty;
  signals: { name: string; value: number; threshold: number; detail: string }[];
};

export type GraphMetrics = {
  nodes: { files: number; external: number; unresolved: number };
  // `total` is exactly the number of records in `edges` (file, external and unresolved), `byKind` splits it by edge kind and always sums to
  // it, `filePairs` counts distinct dependent/dependency pairs of indexed files. `runtime` counts edges that run at load time,
  // `typeOnly` edges whose imports are all type-only. Whole-analysis values: a filtered view keeps them (see metrics.sections.edges).
  edges: { total: number; byKind: Record<EdgeKindName | 'external' | 'unresolved', number>; filePairs: number; runtime: number; typeOnly: number; crossModule: number };
  groups: { modules: number; packages: number };
  cycles: { files: number; modules: number };
  degree: { maxIn: number; maxOut: number; hubThreshold: number };
  layering: { source: 'configured' | 'inferred' | 'none'; layers: { name: string; rank: number }[]; violations: number };
  sections: Record<string, { total: number; included: number }>;
};

export type GraphDocument = {
  schema: typeof GRAPH_SCHEMA;
  schemaVersion: string;
  generator: { name: string; version: string };
  repository: {
    name: string;
    files: number;
    eligibleFiles: number;
    lines: number;
    languages: Record<string, { files: number; lines: number }>;
    workspacePackages: { dir: string; name?: string }[];
  };
  analysis: AnalysisStatus;
  maturity?: { profile: string; mode: 'auto' | 'override'; confidence: Confidence };
  options: { includeExternal: boolean; complexityThreshold: number; largeFunctionLines: number; minFunctionComplexity: number; maxItems: number; filter?: GraphFilterSpec };
  metrics: GraphMetrics;
  groups: GraphGroup[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  moduleEdges: ModuleEdge[];
  cycles: CycleRecord[];
  findings: FindingRecord[];
  dead: DeadItem[];
  duplicates: DuplicateCluster[];
  complexity: {
    metric: { name: string; version: number; summary: string; counted: string[]; notCounted: string[]; limitations: string[]; languages: string[] };
    bands: { band: ComplexityBand; from: number; to: number | null }[];
    totals: { functions: number; measuredFiles: number; unmeasuredFiles: number; max: number; mean: number; over: number; large: number };
    functions: FunctionRecord[];
  };
  hotspots: Hotspot[];
};

// The part of a graph a filter kept. Present on a document that is a view of the whole, never on a full export.
export type GraphFilterSpec = {
  paths?: string[];
  modules?: string[];
  minSeverity?: Severity;
  minCertainty?: Certainty;
  rules?: string[];
  cyclesOnly?: boolean;
  withFindings?: boolean;
};

export const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
// Higher is more certain; 'confirmed' is only ever produced for structural facts.
export const CERTAINTY_RANK: Record<Certainty, number> = { unknown: 0, low: 1, medium: 2, high: 3, confirmed: 4 };

// JSON Schema (draft 2020-12) for the document. Object types allow additional properties so that a minor version can add fields.
const str = { type: 'string' } as const;
const int = { type: 'integer', minimum: 0 } as const;
const strings = { type: 'array', items: str } as const;
const certainty = { enum: [...CERTAINTIES] } as const;
const severity = { enum: ['high', 'medium', 'low'] } as const;
const confidence = { enum: ['high', 'medium', 'low'] } as const;
const arrayOf = (ref: string) => ({ type: 'array', items: { $ref: `#/$defs/${ref}` } }) as const;

export const GRAPH_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://github.com/Ayush8092/GuardStack-AI/docs/graph.schema.json',
  title: 'GuardStack architecture graph',
  description: 'Output of "guardian graph export". See docs/graph-schema.md for the meaning of every field and the versioning rules.',
  type: 'object',
  required: ['schema', 'schemaVersion', 'generator', 'repository', 'analysis', 'options', 'metrics', 'groups', 'nodes', 'edges', 'moduleEdges', 'cycles', 'findings', 'dead', 'duplicates', 'complexity', 'hotspots'],
  properties: {
    schema: { const: GRAPH_SCHEMA },
    schemaVersion: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
    generator: { type: 'object', required: ['name', 'version'], properties: { name: str, version: str } },
    repository: {
      type: 'object',
      required: ['name', 'files', 'eligibleFiles', 'lines', 'languages', 'workspacePackages'],
      properties: { name: str, files: int, eligibleFiles: int, lines: int, languages: { type: 'object', additionalProperties: { type: 'object', required: ['files', 'lines'], properties: { files: int, lines: int } } }, workspacePackages: { type: 'array', items: { type: 'object', required: ['dir'], properties: { dir: str, name: str } } } },
    },
    analysis: {
      type: 'object',
      required: ['status', 'complete', 'reasons', 'coverage', 'unsupportedLanguages', 'skipped', 'parseIssues', 'configProblems', 'searchLimits', 'unresolvedImports', 'unsupportedImports', 'notes'],
      properties: {
        status: { enum: ['complete', 'partial'] },
        complete: { type: 'boolean' },
        reasons: { type: 'array', items: { type: 'object', required: ['code', 'message'], properties: { code: str, message: str, count: int } } },
        coverage: { type: 'object', required: ['eligibleFiles', 'indexedFiles', 'unindexedFiles'], properties: { eligibleFiles: int, indexedFiles: int, unindexedFiles: int } },
        unsupportedLanguages: strings,
        skipped: { type: 'array', items: { type: 'object', required: ['path', 'reason'], properties: { path: str, reason: str } } },
        parseIssues: { type: 'array', items: { type: 'object', required: ['path', 'status', 'errors'], properties: { path: str, status: { enum: ['recovered', 'degraded'] }, errors: int, limit: { enum: ['depth', 'nodes'] } } } },
        configProblems: strings,
        searchLimits: strings,
        unresolvedImports: int,
        unsupportedImports: int,
        notes: strings,
      },
    },
    maturity: { type: 'object', required: ['profile', 'mode', 'confidence'], properties: { profile: str, mode: { enum: ['auto', 'override'] }, confidence } },
    options: { type: 'object', required: ['includeExternal', 'complexityThreshold', 'largeFunctionLines', 'minFunctionComplexity', 'maxItems'] },
    metrics: { type: 'object', required: ['nodes', 'edges', 'groups', 'cycles', 'degree', 'layering', 'sections'] },
    groups: arrayOf('group'),
    nodes: arrayOf('node'),
    edges: arrayOf('edge'),
    moduleEdges: { type: 'array', items: { type: 'object', required: ['source', 'target', 'files', 'runtime', 'kinds'], properties: { source: str, target: str, files: int, runtime: int, kinds: strings, inCycle: { type: 'boolean' } } } },
    cycles: arrayOf('cycle'),
    findings: arrayOf('finding'),
    dead: arrayOf('deadItem'),
    duplicates: arrayOf('duplicateCluster'),
    complexity: {
      type: 'object',
      required: ['metric', 'bands', 'totals', 'functions'],
      properties: { metric: { type: 'object', required: ['name', 'version', 'summary', 'counted', 'notCounted', 'limitations', 'languages'] }, bands: { type: 'array' }, totals: { type: 'object' }, functions: arrayOf('function') },
    },
    hotspots: arrayOf('hotspot'),
  },
  $defs: {
    group: { type: 'object', required: ['id', 'kind', 'label', 'files', 'lines', 'crossIn', 'crossOut', 'functions', 'duplicateClusters', 'deadCandidates', 'roles'], properties: { id: str, kind: { enum: ['package', 'module'] }, label: str, parent: str, files: int, lines: int, crossIn: int, crossOut: int, functions: int, maxComplexity: int, duplicateClusters: int, deadCandidates: int, roles: strings } },
    node: {
      type: 'object',
      required: ['id', 'kind', 'label', 'degree', 'roles'],
      properties: {
        id: str, kind: { enum: ['file', 'external', 'unresolved'] }, label: str, path: str, language: str, module: str, package: str, directory: str, layer: str, lines: int, bytes: int, exports: int,
        degree: { type: 'object', required: ['in', 'out'], properties: { in: int, out: int } },
        roles: strings,
        analysis: { type: 'object', required: ['status'], properties: { status: { enum: ['ok', 'partial', 'not-analysed'] }, detail: str } },
        complexity: { type: 'object', required: ['status'], properties: { status: { enum: ['measured', 'unavailable'] }, reason: str, functions: int, max: int, total: int, mean: { type: 'number' }, over: int, partial: { type: 'boolean' } } },
        duplicateClusters: int, findings: int,
      },
    },
    edge: {
      type: 'object',
      required: ['id', 'source', 'target', 'kind', 'count', 'lines', 'names', 'nameCount', 'confidence'],
      properties: {
        id: str, source: str, target: str, kind: { enum: ['import', 'type-import', 'reexport', 'require', 'dynamic', 'unresolved', 'external'] }, via: { enum: ['import', 'type-import', 'reexport', 'require', 'dynamic'] }, runtime: { type: 'boolean' }, count: int, lines: { type: 'array', items: int }, names: strings, nameCount: int, confidence,
        layer: { type: 'object', required: ['from', 'to', 'direction', 'source', 'certainty'], properties: { from: str, to: str, direction: { enum: ['down', 'same', 'up'] }, source: { enum: ['configured', 'inferred'] }, certainty } },
        crossModule: { type: 'boolean' }, crossPackage: { type: 'boolean' }, inCycle: { type: 'boolean' }, flags: strings,
      },
    },
    cycle: { type: 'object', required: ['id', 'level', 'size', 'members', 'certainty', 'severity'], properties: { id: str, level: { enum: ['file', 'module'] }, size: int, members: strings, path: strings, certainty, severity, findingId: str } },
    finding: { type: 'object', required: ['id', 'rule', 'severity', 'confidence', 'certainty', 'method', 'file', 'message', 'count', 'evidence', 'remediation'], properties: { id: str, rule: str, severity, confidence, certainty, method: str, classification: str, file: str, line: int, message: str, count: int, evidence: strings, remediation: str } },
    deadItem: { type: 'object', required: ['id', 'category', 'certainty', 'message', 'evidence'], properties: { id: str, category: { enum: ['unused-export', 'orphan-file', 'unreachable-module', 'unresolved-import', 'unsupported-import', 'disconnected-module'] }, certainty, file: str, line: int, symbol: str, module: str, message: str, evidence: strings, findingId: str } },
    duplicateCluster: {
      type: 'object',
      required: ['id', 'rule', 'detection', 'severity', 'confidence', 'similarity', 'similarityMethod', 'members', 'comparisons', 'caveats', 'findingId'],
      properties: { id: str, rule: str, detection: str, severity, confidence, similarity: { type: 'number', minimum: 0, maximum: 1 }, similarityMethod: str, members: { type: 'array', minItems: 2 }, reuse: { type: 'object' }, comparisons: { type: 'array' }, caveats: strings, findingId: str },
    },
    function: { type: 'object', required: ['id', 'node', 'file', 'name', 'kind', 'line', 'end', 'lines', 'cc', 'band', 'large', 'partial', 'certainty', 'reasons'], properties: { id: str, node: str, file: str, name: str, kind: { enum: ['function', 'method', 'arrow', 'anonymous'] }, line: int, end: int, lines: int, cc: { type: 'integer', minimum: 1 }, band: { enum: ['simple', 'moderate', 'high', 'very-high'] }, large: { type: 'boolean' }, partial: { type: 'boolean' }, certainty, reasons: strings } },
    hotspot: { type: 'object', required: ['id', 'node', 'file', 'score', 'severity', 'certainty', 'signals'], properties: { id: str, node: str, file: str, score: int, severity, certainty, signals: { type: 'array', items: { type: 'object', required: ['name', 'value', 'threshold', 'detail'] } } } },
  },
} as const;
