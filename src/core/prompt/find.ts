import { estimateTokens, tokensFromBytes } from '../../utils/tokens.js';
import type { Graph } from '../ast/analysis.js';
import type { Project } from '../ast/indexer.js';
import { makeAccount, type TokenAccount } from '../context/account.js';
import { rulesOf } from '../context/compress.js';
import { selectDependencies } from '../context/deps.js';
import { projectUsage } from '../context/project-usage.js';
import { ambiguityOf, missingIdentifiers, retrieveRanked, type Ambiguity } from '../context/ranking.js';
import { CONTEXT_SCHEMA_VERSION, coverageWarnings, indexCoverage, type IndexCoverage } from '../context/report.js';
import { promptLine, promptText, REPOSITORY_DATA_NOTICE } from './untrusted.js';
import type { MatchStatus, SymbolHit } from './relevance.js';

export type Candidate = {
  name: string;
  file: string;
  line: number;
  signature: string;
  exported: boolean;
  strength: SymbolHit['strength'];
  matchedIn: SymbolHit['via'];
  description?: string;
  score: number;
  reasons: string[];
  // Safety, security and business rules from the doc comment, verbatim.
  rules: string[];
  callerCount: number;
  callers: { file: string; symbols: string[] }[];
  // Types and helpers this candidate needs, found in the index.
  dependsOn: { kind: 'type' | 'helper'; name: string; file: string; line: number; signature: string }[];
};

// status: strong | weak | related | none. `omitted` is the number of further candidates that matched but did not fit under the limit.
export type FindCore = {
  schemaVersion: typeof CONTEXT_SCHEMA_VERSION;
  query: string;
  confident: boolean;
  status: MatchStatus;
  candidates: Candidate[];
  omitted: number;
  related: string[];
  // Several strong candidates that score about the same.
  ambiguity: Ambiguity;
  // Identifiers named in the request that no indexed symbol carries.
  notFound: string[];
  index: IndexCoverage;
  warnings: string[];
};
export type FindResult = FindCore & { tokens: TokenAccount };

// Local, read-only lookup of existing code that could be reused for a request. No model is involved.
export function findReusable(project: Project, graph: Graph, query: string, limit = 8, pythonRoots?: string[]): FindResult {
  const usage = projectUsage(project, pythonRoots);
  const retrieval = retrieveRanked(project.files, graph, usage, query, limit);
  const candidates: Candidate[] = retrieval.symbols.map((h) => {
    const deps = selectDependencies([h], project.files, usage, graph, { depth: 1, budgetTokens: 400, callersPerRoot: 0 });
    return {
      name: h.sym.name,
      file: h.file.path,
      line: h.sym.line,
      signature: h.sym.signature,
      exported: !h.internal,
      strength: h.strength,
      matchedIn: h.via,
      ...(h.sym.doc ? { description: h.sym.doc } : {}),
      score: Math.round(h.finalScore * 10) / 10,
      reasons: h.reasons,
      rules: rulesOf({ doc: h.sym.doc, notes: h.sym.notes ?? [] }),
      callerCount: h.callers.length,
      callers: h.callers.slice(0, 3).map((c) => ({ file: c.file, symbols: c.symbols })),
      dependsOn: deps.dependencies.slice(0, 5).map((d) => ({ kind: d.kind, name: d.name, file: d.file, line: d.line, signature: d.signature })),
    };
  });
  const core: FindCore = {
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    query,
    confident: retrieval.confident,
    status: retrieval.status,
    omitted: retrieval.omitted,
    candidates,
    related: retrieval.related.map((r) => r.file.path),
    ambiguity: ambiguityOf(retrieval.symbols),
    notFound: missingIdentifiers(project.files, retrieval.query),
    index: indexCoverage(project),
    warnings: coverageWarnings(project),
  };
  const byPath = new Map(project.files.map((f) => [f.path, f]));
  const read = new Set(candidates.flatMap((c) => [c.file, ...c.dependsOn.map((d) => d.file)]));
  const originalTokens = tokensFromBytes([...read].reduce((n, p) => n + (byPath.get(p)?.bytes ?? 0), 0));
  const text = renderFind(core);
  return {
    ...core,
    tokens: makeAccount({
      originalTokens,
      scopeTokens: tokensFromBytes(project.files.reduce((n, f) => n + f.bytes, 0)),
      compressedTokens: estimateTokens(text),
      duplicateTokensRemoved: 0,
      trimmedTokens: 0,
      omittedTokens: 0,
      finalTokens: estimateTokens(text),
      budgetTokens: null,
    }),
  };
}

const NO_MATCH = 'No confident match: nothing in the indexed code matches this request. Search the project yourself before writing new code; do not assume a helper exists.';

export function renderFind(result: FindCore): string {
  const line = (c: Candidate): string => {
    const flags = [c.exported ? null : 'not exported: export it to reuse', c.matchedIn.length > 0 && !c.matchedIn.includes('name') ? `matched by ${c.matchedIn.join(' and ')}, not by name` : null].filter(Boolean).join(', ');
    const doc = c.description ? `\n    doc: ${promptText(c.description)}` : '';
    const rules = c.rules.filter((r) => r !== c.description).map((r) => `\n    rule: ${promptText(r)}`).join('');
    const used = c.callerCount > 0 ? `\n    used by: ${c.callers.map((x) => promptText(x.file)).join('; ')}${c.callerCount > c.callers.length ? ` (+${c.callerCount - c.callers.length} more)` : ''}` : '';
    const needs = c.dependsOn.length > 0 ? `\n    needs: ${c.dependsOn.map((d) => `${d.kind} ${promptText(d.name)} (${promptText(d.file)}:${d.line})`).join('; ')}` : '';
    return `- ${promptLine(c.file)}:${c.line}  ${promptText(c.signature)}${flags ? `  [${flags}]` : ''}${doc}${rules}${used}${needs}\n    why: ${promptText(c.reasons.slice(0, 4).join('; '))}`;
  };
  const strong = result.candidates.filter((c) => c.strength === 'strong');
  const weak = result.candidates.filter((c) => c.strength === 'weak');
  const out: string[] = [];

  if (strong.length > 0) out.push('Strong matches (best first):', ...strong.map(line));
  if (result.ambiguity.ambiguous) out.push(`Ambiguous: ${result.ambiguity.between.map(promptText).join('; ')} fit about equally. Read their signatures and choose one; do not write another.`);
  if (weak.length > 0) {
    out.push(strong.length > 0 ? 'Weak matches (check before reusing):' : 'No confident match. Weak candidates only; check each before reusing:', ...weak.map(line));
  }
  if (result.omitted > 0) out.push(`${result.omitted} more weaker candidate(s) matched and were not shown; raise --limit to see them.`);
  if (result.related.length > 0) {
    out.push(result.candidates.length === 0 ? 'No confident match. No function matched by name, signature or description, but these files matched by path:' : 'Related files:', ...result.related.map((r) => `- ${promptLine(r)}`));
  }
  if (result.notFound.length > 0) out.push(`Not found in the index: ${result.notFound.map(promptText).join(', ')}. These names appear in the request but no indexed symbol has them; do not assume they exist.`);
  if (out.length === 0) return result.notFound.length > 0 ? `${NO_MATCH}\nNot found in the index: ${result.notFound.map(promptText).join(', ')}.` : NO_MATCH;
  return [...out, '', REPOSITORY_DATA_NOTICE].join('\n');
}
