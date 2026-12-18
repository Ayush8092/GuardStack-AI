import type { Confidence } from './rules.js';
import { SKETCH_SIZE } from './util.js';

// Comparison of two functions from the facts stored on their symbols. Nothing here reads source code or runs it: every number says
// how much of the normalized syntax two functions share, never whether they behave the same.

export type DuplicateKind = 'exact' | 'structural' | 'near' | 'wrapper' | 'repeated';

export type SimilarityMethod = 'identical-text' | 'identical-structure' | 'token-overlap-exact' | 'token-overlap-estimated' | 'forwarding-shape' | 'identical-block';

// `end` is set when the location is a block inside the function (repeated-logic): `line` to `end` is the repeated run of statements.
export type DuplicateLocation = { file: string; line: number; name: string; exported: boolean; end?: number };

// 'identical' same names, types and shape; 'renamed' same shape, other names; 'types-differ' same count, other modifiers or types;
// 'count-differs' another number of parameters; 'unknown' one side has no parameter facts (a cache or a construct that records none).
export type ParameterVerdict = 'identical' | 'renamed' | 'types-differ' | 'count-differs' | 'unknown';

export type ParameterComparison = { reference: string[]; other: string[]; verdict: ParameterVerdict };

export type NameDifferences = { onlyReference: string[]; onlyOther: string[] };

export type DuplicateComparison = {
  other: DuplicateLocation;
  // 1 for identical text or structure, the overlap of the normalized token shingles for near-duplicates.
  similarity: number;
  parameters: ParameterComparison;
  calls: NameDifferences;
  identifiers: NameDifferences;
  tokens: { reference: number | undefined; other: number | undefined };
};

export type DuplicateEvidence = {
  detection: DuplicateKind;
  similarity: number;
  similarityMethod: SimilarityMethod;
  confidence: Confidence;
  locations: DuplicateLocation[];
  // The implementation the others could reuse, and why it was chosen. Absent when no member is a better candidate than another.
  reuse?: { location: DuplicateLocation; reasons: string[] };
  // Each other location compared with the reuse candidate (or the first location when there is none).
  comparisons: DuplicateComparison[];
  // What limits the claim, in plain words.
  caveats: string[];
};

export type Comparable = {
  params?: string[] | undefined;
  calls?: string[] | undefined;
  free?: string[] | undefined;
  tokens?: number | undefined;
  sketch?: number[] | undefined;
};

const DESCRIPTOR = /^(\.\.\.|\*\*|\*)?([^?=:]*)(\?)?(=)?(?::(.*))?$/;

function split(descriptor: string): { name: string; shape: string } {
  const m = DESCRIPTOR.exec(descriptor);
  if (!m) return { name: descriptor, shape: descriptor };
  const [, prefix = '', name = '', optional = '', fallback = '', type = ''] = m;
  return { name: `${prefix}${name}`, shape: `${prefix}${optional}${fallback}${type ? `:${type}` : ''}` };
}

// The contract of a function as far as the stored facts show it: parameter count, each parameter's shape (rest, optional, default,
// type; the name is left out), return type and async-ness. Two functions with the same contract can be swapped for one another;
// a different contract means the same text is doing a different job for its callers.
export function contractOf(f: { params?: string[] | undefined; returns?: string | undefined; async?: boolean | undefined }): string {
  const shapes = f.params ? f.params.map((p) => split(p).shape).join(',') : '?';
  return `${f.params ? f.params.length : '?'}|${shapes}|${f.returns ?? ''}|${f.async ? 'async' : ''}`;
}

// Describes how the contracts in a group differ, or returns undefined when they all agree (or none can be compared).
export function describeContractSplit(group: { params?: string[] | undefined; returns?: string | undefined; async?: boolean | undefined }[]): string | undefined {
  if (new Set(group.map(contractOf)).size < 2) return undefined;
  const sig = (f: (typeof group)[number]): string => `(${(f.params ?? ['?']).join(', ')})${f.returns ? `: ${f.returns}` : ''}${f.async ? ' async' : ''}`;
  return `the signatures differ: ${[...new Set(group.map(sig))].slice(0, 3).join(' vs ')}`;
}

export function compareParameters(reference: string[] | undefined, other: string[] | undefined): ParameterComparison {
  if (!reference || !other) return { reference: reference ?? [], other: other ?? [], verdict: 'unknown' };
  const verdict = ((): ParameterVerdict => {
    if (reference.length !== other.length) return 'count-differs';
    if (reference.every((p, i) => p === other[i])) return 'identical';
    const a = reference.map(split);
    const b = other.map(split);
    return a.every((p, i) => p.shape === b[i].shape) ? 'renamed' : 'types-differ';
  })();
  return { reference, other, verdict };
}

const difference = (reference: string[] | undefined, other: string[] | undefined, ignore: Set<string> = new Set()): NameDifferences => {
  const a = new Set((reference ?? []).filter((n) => !ignore.has(n)));
  const b = new Set((other ?? []).filter((n) => !ignore.has(n)));
  return { onlyReference: [...a].filter((n) => !b.has(n)).sort(), onlyOther: [...b].filter((n) => !a.has(n)).sort() };
};

export function compareFacts(reference: Comparable, other: Comparable, similarity: number, location: DuplicateLocation): DuplicateComparison {
  // A called name is also a free identifier; it is reported once, as a call.
  const called = new Set([...(reference.calls ?? []), ...(other.calls ?? [])]);
  return {
    other: location,
    similarity,
    parameters: compareParameters(reference.params, other.params),
    calls: difference(reference.calls, other.calls),
    identifiers: difference(reference.free, other.free, called),
    tokens: { reference: reference.tokens, other: other.tokens },
  };
}

// Jaccard similarity of two bottom-k sketches (ascending). When both hold their whole shingle set the result is exact; when either was
// cut at SKETCH_SIZE it is the standard bottom-k estimate (the smallest SKETCH_SIZE values of the union decide), which is close
// but not exact.
export function sketchSimilarity(a: readonly number[], b: readonly number[]): { score: number; estimated: boolean } {
  const estimated = a.length >= SKETCH_SIZE || b.length >= SKETCH_SIZE;
  const limit = estimated ? SKETCH_SIZE : Number.POSITIVE_INFINITY;
  let i = 0;
  let j = 0;
  let seen = 0;
  let shared = 0;
  while (i < a.length && j < b.length && seen < limit) {
    if (a[i] === b[j]) {
      shared++;
      i++;
      j++;
    } else if (a[i] < b[j]) i++;
    else j++;
    seen++;
  }
  seen += Math.min(a.length - i + b.length - j, Math.max(0, limit - seen));
  return { score: seen === 0 ? 0 : shared / seen, estimated };
}

// What actually differs between two functions that overlap, as sentences. Local names, literal values and type annotations were
// normalized away before comparing, so they never appear here.
export function describeDifferences(c: DuplicateComparison): string[] {
  const out: string[] = [];
  const list = (names: string[]): string => names.slice(0, 6).join(', ') + (names.length > 6 ? ', …' : '');
  const p = c.parameters;
  if (p.verdict === 'count-differs') out.push(`parameters: ${p.reference.length} vs ${p.other.length}`);
  else if (p.verdict === 'types-differ') out.push(`parameter types or modifiers differ: (${p.reference.join(', ')}) vs (${p.other.join(', ')})`);
  else if (p.verdict === 'renamed') out.push(`parameters have the same shape but other names: (${p.reference.join(', ')}) vs (${p.other.join(', ')})`);
  else if (p.verdict === 'unknown') out.push('parameters could not be compared (no parameter facts)');
  if (c.calls.onlyReference.length > 0) out.push(`calls only in the first: ${list(c.calls.onlyReference)}`);
  if (c.calls.onlyOther.length > 0) out.push(`calls only in the second: ${list(c.calls.onlyOther)}`);
  if (c.identifiers.onlyReference.length > 0) out.push(`names used only in the first: ${list(c.identifiers.onlyReference)}`);
  if (c.identifiers.onlyOther.length > 0) out.push(`names used only in the second: ${list(c.identifiers.onlyOther)}`);
  if (c.tokens.reference !== undefined && c.tokens.other !== undefined && c.tokens.reference !== c.tokens.other) {
    out.push(`size: ${c.tokens.reference} vs ${c.tokens.other} syntax tokens`);
  }
  if (out.length === 0 || out.every((line) => line.startsWith('size:'))) out.push('same parameters, calls and names: the difference is in statement order, control flow or operators');
  return out;
}
