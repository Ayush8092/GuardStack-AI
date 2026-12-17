import { symbolKey } from './identity.js';
import path from 'node:path';
import { compareText } from '../../utils/text.js';
import { isTest, type Graph } from '../ast/analysis.js';
import type { FileInfo } from '../ast/types.js';
import { bulletSection, promptText, renderPromptSection, type PromptSection } from '../prompt/untrusted.js';
import { rulesOf } from './compress.js';
import { selectDependencies } from './deps.js';
import { ambiguityOf, missingIdentifiers, type Ambiguity, type RankedRetrieval, type RankedSymbol } from './ranking.js';
import type { UsageIndex } from './usage.js';

// Builds the extra sections of a refined prompt. Every statement comes from the index: a symbol is named only if it was
// indexed, a file is listed only if a matched symbol lives in it, a package only if a listed file imports it, a convention only
// with the counts that support it. When the index has nothing, the section says so and does not guess.

export type PlanItem = { name: string; file: string; line: number; signature: string; exported: boolean; strength: 'strong' | 'weak'; reasons: string[]; doc?: string; rules: string[]; callerCount: number; callers: string[] };
export type PlanType = { name: string; file: string; line: number; signature: string; reason: string };
export type RefinementPlan = {
  reuse: PlanItem[];
  possible: PlanItem[];
  types: PlanType[];
  filesLikelyToChange: { path: string; why: string }[];
  // Files the request itself says must not be changed. They are never listed in filesLikelyToChange.
  offLimits: { path: string; why: string }[];
  packages: { name: string; importedBy: string }[];
  internalHelpers: { name: string; file: string }[];
  conventions: string[];
  architecture: string[];
  rules: { symbol: string; file: string; text: string }[];
  existingTests: { file: string; tests: string[] }[];
  notFound: string[];
  ambiguity: Ambiguity;
  filesRead: string[];
};

const MAX_ROOTS = 4;
const bare = (spec: string): boolean => !/^[./~#]/.test(spec) && !spec.startsWith('@/') && !spec.startsWith('node:');
const packageName = (spec: string): string => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0].split('.')[0]);

function item(hit: RankedSymbol): PlanItem {
  const entry = { doc: hit.sym.doc, notes: hit.sym.notes ?? [] };
  return {
    name: hit.sym.name,
    file: hit.file.path,
    line: hit.sym.line,
    signature: hit.sym.signature,
    exported: !hit.internal,
    strength: hit.strength,
    reasons: hit.reasons,
    ...(hit.sym.doc ? { doc: hit.sym.doc } : {}),
    rules: rulesOf(entry),
    callerCount: hit.callers.length,
    callers: hit.callers.slice(0, 3).map((c) => c.file),
  };
}

type Style = 'kebab-case' | 'camelCase' | 'snake_case' | 'PascalCase';
const styleOf = (base: string): Style | undefined => {
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(base)) return 'kebab-case';
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(base)) return 'snake_case';
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)*$/.test(base) && /[a-z]/.test(base)) return 'PascalCase';
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(base)) return 'camelCase';
  return undefined;
};

// Observed conventions, each with the counts behind it. Fewer than three files give no convention.
export function observedConventions(files: FileInfo[]): string[] {
  const source = files.filter((f) => !isTest(f.path));
  const tests = files.filter((f) => isTest(f.path));
  const out: string[] = [];
  if (source.length < 3) return out;

  const styles = new Map<Style, number>();
  for (const f of source) {
    const base = path.posix.basename(f.path).replace(/\.[a-z]+$/, '');
    const style = styleOf(base);
    if (style) styles.set(style, (styles.get(style) ?? 0) + 1);
  }
  const styled = [...styles.values()].reduce((a, b) => a + b, 0);
  const top = [...styles].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))[0];
  if (top && styled >= 3 && top[1] / styled >= 0.7) out.push(`File names are mostly ${top[0]} (${top[1]} of ${styled} multi-word names).`);

  let named = 0;
  let byDefault = 0;
  for (const f of source) for (const s of f.symbols) if (s.exportName && s.kind !== 'reexport') (s.exportName === 'default' ? byDefault++ : named++);
  if (named + byDefault >= 5) out.push(byDefault === 0 ? `Exports are named exports (${named}, none default).` : named >= byDefault * 9 ? `Named exports dominate (${named} named, ${byDefault} default).` : byDefault >= named * 9 ? `Default exports dominate (${byDefault} default, ${named} named).` : '');

  if (tests.length > 0) {
    const dirs = new Map<string, number>();
    for (const t of tests) dirs.set(path.posix.dirname(t.path), (dirs.get(path.posix.dirname(t.path)) ?? 0) + 1);
    const [dir, n] = [...dirs].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))[0];
    out.push(`${tests.length} test file${tests.length === 1 ? '' : 's'} exist; ${n} in ${dir === '.' ? 'the project root' : `${dir}/`}.`);
  } else {
    out.push('No test files were found in the index.');
  }
  return out.filter(Boolean).slice(0, 5);
}

export function buildPlan(files: FileInfo[], graph: Graph, usage: UsageIndex, retrieval: RankedRetrieval, indexedAll: FileInfo[] = files, offLimits: { path: string; why: string }[] = []): RefinementPlan {
  const protectedPaths = new Set(offLimits.map((o) => o.path));
  const strongHits = retrieval.symbols.filter((s) => s.strength === 'strong');
  const weakHits = retrieval.symbols.filter((s) => s.strength === 'weak');
  const roots = strongHits.slice(0, MAX_ROOTS);
  const byNode = new Map(graph.nodes.map((n) => [n.id, n]));
  const byPath = new Map(files.map((f) => [f.path, f]));

  const deps = selectDependencies(roots, files, usage, graph, { depth: 1, budgetTokens: 800, callersPerRoot: 0 });
  const types: PlanType[] = [
    ...deps.dependencies.filter((d) => d.kind === 'type').map((d) => ({ name: d.name, file: d.file, line: d.line, signature: d.signature, reason: d.reason })),
    ...retrieval.symbols
      .filter((s) => ['type', 'interface', 'enum'].includes(s.sym.kind) && !deps.dependencies.some((d) => d.key === symbolKey(s.file, s.sym)))
      .map((s) => ({ name: s.sym.name, file: s.file.path, line: s.sym.line, signature: s.sym.signature, reason: 'matches the request' })),
  ];

  const filesLikelyToChange = [...new Map(roots.filter((r) => !protectedPaths.has(r.file.path)).map((r) => [r.file.path, { path: r.file.path, why: r.internal ? `declares ${r.sym.name}, which is not exported yet` : `declares ${r.sym.name} (strong match)` }])).values()].slice(0, MAX_ROOTS);

  const packages = new Map<string, string>();
  for (const root of filesLikelyToChange) {
    for (const imp of byPath.get(root.path)?.imports ?? []) {
      if (bare(imp.source) && !usage.isLocalImport(root.path, imp.source) && !packages.has(packageName(imp.source))) packages.set(packageName(imp.source), root.path);
    }
  }

  const architecture: string[] = [];
  const rules: RefinementPlan['rules'] = [];
  for (const root of roots) {
    const node = byNode.get(root.file.path);
    if (node && node.importedBy >= 5) architecture.push(`${root.file.path} is imported by ${node.importedBy} files: keep its exported signatures compatible or update every importer.`);
    if (node?.inCycle) architecture.push(`${root.file.path} is part of an import cycle: do not add imports that deepen it.`);
    if (root.callers.length > 0) architecture.push(`${root.sym.name} is used by ${root.callers.length} file${root.callers.length === 1 ? '' : 's'} (${root.callers.slice(0, 3).map((c) => c.file).join(', ')}): a signature change must update them.`);
    for (const text of rulesOf({ doc: root.sym.doc, notes: root.sym.notes ?? [] })) rules.push({ symbol: root.sym.name, file: root.file.path, text });
  }
  for (const d of deps.dependencies) for (const text of rulesOf({ doc: d.doc, notes: d.notes })) rules.push({ symbol: d.name, file: d.file, text });

  const existingTests = filesLikelyToChange.map((f) => ({ file: f.path, tests: usage.testsFor(f.path).slice(0, 3) }));
  const touched = new Set<string>([...roots.map((r) => r.file.path), ...retrieval.symbols.map((s) => s.file.path), ...deps.dependencies.map((d) => d.file)]);

  return {
    reuse: strongHits.map(item),
    possible: weakHits.map(item),
    types,
    filesLikelyToChange,
    offLimits: offLimits.slice(0, 20),
    packages: [...packages].slice(0, 8).map(([name, importedBy]) => ({ name, importedBy })),
    internalHelpers: deps.dependencies.filter((d) => d.kind === 'helper').map((d) => ({ name: d.name, file: d.file })),
    conventions: observedConventions(indexedAll),
    architecture: [...new Set(architecture)],
    rules,
    existingTests,
    notFound: missingIdentifiers(indexedAll, retrieval.query),
    ambiguity: ambiguityOf(retrieval.symbols),
    filesRead: [...touched],
  };
}

const bullets = (title: string, lines: string[]): PromptSection | null => (lines.length > 0 ? bulletSection(title, lines) : null);

// Sections that go between the reuse entries and the tool's own constraints, as structure (see PromptSection in prompt/untrusted.ts).
export function planSections(plan: RefinementPlan, opts: { partialIndex: boolean; criteria: number }): PromptSection[] {
  const out: (PromptSection | null)[] = [];
  out.push(
    bullets('Existing types and contracts to reuse', plan.types.map((t) => `${promptText(t.file)}:${t.line}  ${promptText(t.signature)}  (${promptText(t.reason)})`)),
  );
  if (plan.notFound.length > 0) {
    out.push(
      bullets(
        'Not found in the index',
        plan.notFound.map((n) => `${promptText(n)} is named in the request but no indexed symbol has that name${opts.partialIndex ? ' (the index is partial, so it may exist in a file that was not read)' : ''}. Do not assume it exists.`),
      ),
    );
  }
  out.push(
    bullets(
      'Files likely to need changes (from the index; verify before editing)',
      plan.filesLikelyToChange.length > 0
        ? plan.filesLikelyToChange.map((f) => `${promptText(f.path)}: ${promptText(f.why)}`)
        : ['No existing file was identified with confidence. Do not assume one; place new code next to the modules listed above.'],
    ),
  );
  if (plan.offLimits.length > 0) {
    out.push(bullets('Off limits (stated in your request: do not change these files)', plan.offLimits.map((o) => `${promptText(o.path)}: ${promptText(o.why)}`)));
  }
  out.push(
    bullets('Dependencies already in use', [
      ...plan.packages.map((p) => `package ${promptText(p.name)} (imported by ${promptText(p.importedBy)})`),
      ...plan.internalHelpers.map((h) => `helper ${promptText(h.name)} in ${promptText(h.file)}`),
    ]),
  );
  out.push(bullets('Existing conventions (counted from the index)', plan.conventions.map(promptText)));
  out.push(bullets('Architectural constraints', [...plan.architecture.map(promptText), ...plan.rules.map((r) => `rule from ${promptText(r.symbol)} (${promptText(r.file)}): ${promptText(r.text)}`)]));

  const impl = [
    'Implement the request above as written; do not widen or change its scope.',
    ...(plan.reuse.length > 0 ? ['Import and call the existing functions and types listed above instead of re-implementing them.'] : []),
    ...(plan.filesLikelyToChange.length > 0 ? ['Prefer changing the files listed above over creating new ones.'] : []),
    ...(plan.offLimits.length > 0 ? ['Do not change the off-limits files listed above; call or import them if needed.'] : []),
    ...(plan.packages.length > 0 ? ['Use the packages already imported; add a new dependency only if unavoidable.'] : ['Add no new dependency unless unavoidable.']),
    'Handle errors the way the surrounding code does; do not swallow them.',
  ];
  out.push(bullets('Implementation requirements', impl));

  const dup = [
    ...plan.reuse.map((r) => `Do not write another function that does what ${promptText(r.name)} (${promptText(r.file)}) does.`),
    ...(plan.ambiguity.ambiguous ? [`Several candidates fit about equally (${plan.ambiguity.between.map(promptText).join('; ')}): read their signatures and choose one; do not add another.`] : []),
    ...(plan.possible.length > 0 ? ['Weak matches may not fit: read the signature first, and say so if none fit before writing new code.'] : []),
    'Only code listed by the index is known to exist. Search the project before assuming any other helper exists.',
  ];
  out.push(bullets('Avoid duplicate functionality', dup));

  const tests = plan.existingTests.flatMap((t) => (t.tests.length > 0 ? [`Existing tests import ${promptText(t.file)}: ${t.tests.map(promptText).join(', ')}. Extend them.`] : [`No indexed test imports ${promptText(t.file)}: add one following the test layout above.`]));
  out.push(
    bullets('Testing and acceptance', [
      ...tests,
      opts.criteria > 0 ? 'Check every acceptance criterion listed above before finishing.' : 'The request states no explicit acceptance criteria: treat the request itself as the criterion and state your assumptions.',
      'Cover the normal path and the error or edge cases of the change.',
      "Run the project's own test and type-check commands (GuardStack does not detect them), then call validate_rules.",
    ]),
  );
  return out.filter((s): s is PromptSection => s !== null);
}

// The same sections written as text.
export const renderPlanSections = (plan: RefinementPlan, opts: { partialIndex: boolean; criteria: number }): string[] => planSections(plan, opts).map(renderPromptSection);
