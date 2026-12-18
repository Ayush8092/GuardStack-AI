import type { ParseHealth } from './health.js';

export type Lang = 'typescript' | 'tsx' | 'javascript' | 'python';

export type SymbolKind = 'function' | 'class' | 'const' | 'type' | 'interface' | 'enum' | 'default' | 'reexport';

export type Sym = {
  name: string;
  kind: SymbolKind;
  line: number;
  signature: string;
  // First sentence of the doc comment or docstring directly above or inside the symbol. Used only for local retrieval.
  doc?: string;
  // Sentences of the doc comment (after the first) that state a safety, security or business rule, kept verbatim (up to 4 of 200
  // characters) because the one-sentence `doc` would lose them. Context compression never drops these.
  notes?: string[];
  exportName?: string;
  // Whitespace- and comment-normalized text of the body (comments found in the syntax tree; directive comments kept). Equal hashes mean textually identical code.
  bodyHash?: string;
  // Hash of the syntax tree after local names are renamed by position and literals are normalized.
  // Equal hashes mean structurally similar code, which is weaker evidence than textual identity.
  structHash?: string;
  // The declaration contains a syntax error, so its signature and hashes may describe damaged code.
  partial?: true;
  // The facts below feed the duplicate rules only. All are optional: a symbol from an older cache or a kind that has none simply lacks them.
  // One descriptor per formal parameter: name, then ? (optional), = (has a default), a leading ... (rest), and :type when annotated.
  params?: string[];
  // Annotated return type, whitespace removed.
  returns?: string;
  async?: true;
  // Names called inside the body (plain callee names and member names), and names that are used but not declared inside it. Sorted, capped.
  calls?: string[];
  free?: string[];
  // Length of the normalized token sequence and a bottom-k sketch of its 3-token shingles (see util.ts).
  tokens?: number;
  sketch?: number[];
  // The body contains JSX, so it is a UI component whose parallel structure is usually deliberate.
  jsx?: true;
  // The whole body is one call to `callee` with exactly the function's own plain parameters, in order, and nothing else.
  // `discards`: the call is a bare statement (`g(a);` with no `return`), so the wrapper hands back nothing even when `g` returns a value;
  // it is a forward only when the wrapped function returns nothing too, which the analysis has to be able to see.
  forwards?: { callee: string; discards?: true };
  // Hashes of runs of consecutive statements inside the body (see blockWindows). They find logic repeated in functions that otherwise differ.
  windows?: { h: string; line: number; end: number }[];
  // More statements existed than were hashed, so repeated logic later in the function may not have been looked for.
  windowsTruncated?: true;
  // A decorator registers it with a framework (a route, a task, an event handler), so it is part of a convention and not free-standing code.
  registered?: true;
  // Methods of a class, so duplicated methods can be found without turning every method into a symbol.
  members?: Member[];
};

export type Member = Pick<Sym, 'name' | 'line' | 'bodyHash' | 'structHash' | 'params' | 'returns' | 'async' | 'calls' | 'free' | 'tokens' | 'sketch' | 'jsx' | 'forwards' | 'registered' | 'windows' | 'windowsTruncated'>;

// 'reexport' edges only carry a dependency; 'dynamic' covers import() and lazy (function-scoped) imports.
export type ImportKind = 'import' | 'reexport' | 'require' | 'dynamic';

export type ImportRef = {
  source: string;
  names: string[];
  line: number;
  kind: ImportKind;
  typeOnly: boolean;
  // Which local name each imported name was bound to: `import { a as b }` is { local: 'b', imported: 'a' }, a default import has imported
  // 'default', a namespace or module import has imported '*'. Optional: absent in results from an older cache and for imports that bind nothing.
  bindings?: { local: string; imported: string }[];
};

// imported '*' with exported '*' is `export * from`; imported '*' with a name is a namespace re-export.
export type ReExport = {
  source: string;
  imported: string;
  exported: string;
};

export type UnusedImport = {
  name: string;
  source: string;
  line: number;
};

export type Suppression = {
  kind: string;
  line: number;
};

// A runtime load whose target is not a plain string literal: import(`./plugins/${name}`), require(name), import.meta.glob(...).
// `prefix` is the literal part known before the first dynamic piece, when there is one.
export type DynamicLoad = {
  line: number;
  kind: 'import' | 'require' | 'glob';
  prefix?: string;
};

// One function-like unit and its measured cyclomatic complexity (see complexity.ts for exactly what is counted).
// `end` is the last line of the unit; `partial` means its syntax tree contains a parse error, so the number may be too low.
export type FunctionMetric = {
  name: string;
  kind: 'function' | 'method' | 'arrow' | 'anonymous';
  line: number;
  end: number;
  cc: number;
  partial?: true;
};

// Absent on a file that was not measured (not analysed because of a parser budget, or a result from an older cache). `truncated`
// means more units existed than the per-file cap, so the list is the first part of the file only.
export type ComplexityInfo = { functions: FunctionMetric[]; truncated?: true };

export type FileInfo = {
  // Present only when Tree-sitter reported syntax errors or missing tokens in the file.
  parse?: ParseHealth;
  // Per-function cyclomatic complexity measured on the syntax tree. Optional so that results from before this field existed stay readable.
  complexity?: ComplexityInfo;
  path: string;
  lang: Lang;
  bytes: number;
  lines: number;
  symbols: Sym[];
  imports: ImportRef[];
  reexports: ReExport[];
  unusedImports: UnusedImport[];
  suppressions: Suppression[];
  dynamicLoads: DynamicLoad[];
  // A class carries a decorator (dependency injection, routing and ORM frameworks register such classes by metadata, not by import).
  decorated: boolean;
  // The file runs code when loaded (a top-level call or a __main__ guard), so it may be launched directly rather than imported.
  script: boolean;
};

export type Extracted = Pick<FileInfo, 'symbols' | 'imports' | 'reexports' | 'unusedImports' | 'suppressions' | 'dynamicLoads' | 'decorated' | 'script'>;
