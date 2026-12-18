import { symbolKey } from './identity.js';
import path from 'node:path';
import { compareText } from '../../utils/text.js';
import type { Graph } from '../ast/analysis.js';
import type { FileInfo } from '../ast/types.js';
import { retrieve, type MatchStatus, type Query, type RankedFile, type SymbolHit } from '../prompt/relevance.js';
import type { Caller, UsageIndex } from './usage.js';

// Ranking layer on top of the lexical retrieval in prompt/relevance.ts, which is not changed. The lexical score decides what
// matches and how strongly (strong or weak). This layer only reorders candidates inside a strength tier using evidence from
// the project itself, and every adjustment is written down as a reason. Each signal is small and the total is capped, so a
// candidate that does not match the request can never be lifted above one that does.

export type RankedSymbol = SymbolHit & {
  // The lexical score before this layer, and the score after it.
  baseScore: number;
  finalScore: number;
  // Reasons added by this layer (usage, architecture, shared location).
  signals: string[];
  callers: Caller[];
};

export const MAX_BONUS = 0.2;
const USAGE_STEP = 0.04;
const USAGE_CAP = 0.1;
const HUB_STEP = 0.02;
const HUB_CAP = 0.06;
const SHARED_LOCATION = 0.04;
const POOL_MULTIPLIER = 3;
const MIN_POOL = 24;

const dirOf = (file: string): string => path.posix.dirname(file);

export function rerank(hits: SymbolHit[], usage: UsageIndex, graph: Graph): RankedSymbol[] {
  const popularity = new Map(graph.nodes.map((n) => [n.id, n.importedBy]));
  const best = hits.find((h) => h.strength === 'strong') ?? hits[0];
  const bestDir = best ? dirOf(best.file.path) : undefined;

  const ranked = hits.map((hit, order) => {
    const signals: string[] = [];
    const callers = usage.callersOf(hit.file.path, hit.sym.name);
    let bonus = 0;

    if (callers.length > 0) {
      bonus += Math.min(USAGE_CAP, USAGE_STEP * callers.length);
      signals.push(`used by ${callers.length} other file${callers.length === 1 ? '' : 's'}`);
    }
    const importedBy = popularity.get(hit.file.path) ?? 0;
    if (importedBy >= 3) {
      bonus += Math.min(HUB_CAP, HUB_STEP * Math.log1p(importedBy));
      signals.push(`its module is imported by ${importedBy} files`);
    }
    if (best && hit !== best && bestDir !== undefined && dirOf(hit.file.path) === bestDir && hit.file.path !== best.file.path) {
      bonus += SHARED_LOCATION;
      signals.push(`same folder as the best match (${bestDir})`);
    }
    bonus = Math.min(MAX_BONUS, bonus);
    return { hit, order, signals, callers, finalScore: hit.score * (1 + bonus) };
  });

  // Strong before weak, as the lexical tiers say; inside a tier the adjusted score decides, and the original order breaks ties.
  ranked.sort((a, b) => (a.hit.strength === b.hit.strength ? 0 : a.hit.strength === 'strong' ? -1 : 1) || b.finalScore - a.finalScore || a.order - b.order);
  return ranked.map(({ hit, signals, callers, finalScore }) => ({
    ...hit,
    baseScore: hit.score,
    finalScore,
    signals,
    callers,
    reasons: [...hit.reasons, ...signals],
  }));
}

export type RankedRetrieval = {
  query: Query;
  files: RankedFile[];
  symbols: RankedSymbol[];
  related: RankedFile[];
  confident: boolean;
  status: MatchStatus;
  // Candidates that matched but are not in `symbols`.
  omitted: number;
};

// Same contract as retrieve(), with the candidates re-ranked. A larger pool is drawn first so that a candidate the lexical
// score put just outside the limit can still earn its way in.
export function retrieveRanked(files: FileInfo[], graph: Graph, usage: UsageIndex, queryText: string, limit = 8): RankedRetrieval {
  const pool = retrieve(files, graph, queryText, Math.max(limit * POOL_MULTIPLIER, MIN_POOL));
  const reranked = rerank(pool.symbols, usage, graph);
  const symbols = reranked.slice(0, limit);
  const kept = new Set(symbols.map((s) => s.file.path));
  return {
    query: pool.query,
    files: pool.files,
    symbols,
    related: pool.related.filter((r) => !kept.has(r.file.path)),
    confident: pool.confident,
    status: pool.status,
    omitted: Math.max(0, reranked.length - symbols.length) + pool.omitted,
  };
}

// Stable order for anything that has to be listed deterministically.
export const byPathThenLine = (a: { file: string; line: number }, b: { file: string; line: number }): number => compareText(a.file, b.file) || a.line - b.line;

// Several strong candidates that score almost the same cannot be told apart by this ranking. They are reported as ambiguous
// instead of one being presented as the answer.
export const AMBIGUITY_MARGIN = 0.08;
export type Ambiguity = { ambiguous: boolean; between: string[] };

export function ambiguityOf(symbols: RankedSymbol[]): Ambiguity {
  const strong = symbols.filter((s) => s.strength === 'strong');
  if (strong.length < 2) return { ambiguous: false, between: [] };
  const top = strong[0].finalScore;
  const close = strong.filter((s) => s.finalScore >= top * (1 - AMBIGUITY_MARGIN));
  const distinct = new Set(close.map((s) => symbolKey(s.file, s.sym)));
  return distinct.size >= 2 ? { ambiguous: true, between: [...distinct].slice(0, 4) } : { ambiguous: false, between: [] };
}

// Identifiers the request names (a `backticked` name, camelCase or snake_case) that no indexed symbol carries, exported or not.
// These are reported as not found; the tool never pretends such a symbol exists.
export function missingIdentifiers(files: FileInfo[], query: Query): string[] {
  if (query.identifiers.length === 0) return [];
  const known = new Set<string>();
  for (const file of files) {
    for (const sym of file.symbols) {
      known.add(sym.name.toLowerCase());
      for (const member of sym.members ?? []) known.add(member.name.toLowerCase());
    }
  }
  return query.identifiers.filter((id) => !known.has(id.toLowerCase()) && !known.has(id.split('.').pop()!.toLowerCase())).slice(0, 8);
}
