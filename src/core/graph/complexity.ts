import { compareText } from '../../utils/text.js';
import { COMPLEXITY_LANGUAGES } from '../ast/complexity.js';
import type { FileInfo } from '../ast/types.js';
import type { Certainty, ComplexityBand, FunctionRecord, NodeComplexity } from './schema.js';
import { fileId, round2, unique } from './ids.js';

// Bands follow the commonly used reading of McCabe's number (SEI, NIST 500-235): up to 10 simple, 11 to 20 moderate, 21 to 50 high,
// above 50 very high. They are fixed so that two reports are comparable; the configurable threshold only decides what is called "over".
export const BANDS: { band: ComplexityBand; from: number; to: number | null }[] = [
  { band: 'simple', from: 1, to: 10 },
  { band: 'moderate', from: 11, to: 20 },
  { band: 'high', from: 21, to: 50 },
  { band: 'very-high', from: 51, to: null },
];

export const bandOf = (cc: number): ComplexityBand => (cc <= 10 ? 'simple' : cc <= 20 ? 'moderate' : cc <= 50 ? 'high' : 'very-high');

export const METRIC_DESCRIPTION = {
  name: 'cyclomatic',
  version: 1,
  summary: 'McCabe cyclomatic complexity per function: 1 plus the number of decision points in the function body, counted on the Tree-sitter syntax tree.',
  counted: [
    'JavaScript, TypeScript, TSX: if (including else if), for, for-in, for-of, while, do-while, each switch case (not default), catch, the conditional operator ?:, &&, ||, ??, &&=, ||=, ??=',
    'Python: if, elif, for, while, except, the conditional expression, and, or, each for and if of a comprehension or generator expression, each match case except the wildcard case _',
  ],
  notCounted: [
    'try, finally, else, default, with, await, optional chaining ?., default parameter values, early return and throw',
    'anything in a type position (conditional types, unions)',
    'code outside every function (module top level and class bodies)',
  ],
  limitations: [
    'It counts decision points. It is not cognitive complexity: nesting depth and how hard the code is to read are not measured.',
    'A named function (declaration, method, or a function bound to a variable, key or field) is its own unit and its decisions do not count toward the unit that contains it. An anonymous callback inside a function counts toward that function; a free-standing anonymous function is reported as "(anonymous)".',
    'Branching hidden behind a call, dynamic dispatch, decorators or framework conventions is invisible to it.',
    'A function whose syntax tree contains a parse error is marked partial: the real value may be higher. A syntax error elsewhere in the file marks the file partial but not its clean functions.',
    'Only TypeScript, TSX, JavaScript and Python are measured. Files in any other language have no complexity value; none is estimated.',
  ],
  languages: [...COMPLEXITY_LANGUAGES],
};

export type Thresholds = { complexity: number; largeLines: number; minListed: number };

export type FileComplexity = { node: NodeComplexity; records: FunctionRecord[]; counted: number };

const unmeasured = (file: FileInfo): NodeComplexity => ({
  status: 'unavailable',
  reason: file.parse?.limit ? 'the file exceeded the parser size or nesting budget and was not analysed' : COMPLEXITY_LANGUAGES.includes(file.lang) ? 'no measurement was stored for this file' : `complexity is not measured for ${file.lang}`,
});

// Measurements of one file: the aggregate for its node and the function records worth listing (complexity at or above `minListed`, or
// a large function). Every function counts toward the aggregate whether it is listed or not.
export function measureFile(file: FileInfo, thresholds: Thresholds): FileComplexity {
  const info = file.complexity;
  // A file that exceeded the parser budget was not analysed: whatever a stale record says, there is no measurement.
  if (!info || file.parse?.limit) return { node: unmeasured(file), records: [], counted: 0 };
  const fns = info.functions;
  const total = fns.reduce((n, f) => n + f.cc, 0);
  const damaged = file.parse !== undefined;
  const node: NodeComplexity = {
    status: 'measured',
    functions: fns.length,
    max: fns.reduce((m, f) => Math.max(m, f.cc), 0),
    total,
    mean: fns.length > 0 ? round2(total / fns.length) : 0,
    over: fns.filter((f) => f.cc > thresholds.complexity).length,
    ...(damaged || info.truncated || fns.some((f) => f.partial) ? { partial: true } : {}),
  };

  const id = unique();
  const records: FunctionRecord[] = [];
  for (const f of [...fns].sort((a, b) => compareText(a.name, b.name) || a.line - b.line)) {
    const lines = f.end - f.line + 1;
    const large = lines >= thresholds.largeLines;
    if (f.cc < thresholds.minListed && !large) continue;
    // Each function is judged by its own syntax tree. A syntax error elsewhere in the file makes the FILE partial (below), but a function
    // whose own tree is clean keeps its measured value and its certainty.
    const partial = Boolean(f.partial);
    const reasons: string[] = [];
    if (f.cc > thresholds.complexity) reasons.push(`cyclomatic complexity ${f.cc} is above the threshold of ${thresholds.complexity} (${bandOf(f.cc)})`);
    else reasons.push(`cyclomatic complexity ${f.cc} (${bandOf(f.cc)})`);
    if (large) reasons.push(`${lines} lines, at or above the large-function limit of ${thresholds.largeLines}`);
    if (partial) reasons.push('the syntax tree has errors, so the true value may be higher');
    else if (damaged) reasons.push('the file has syntax errors elsewhere; the syntax tree of this function itself is clean');
    if (info.truncated) reasons.push('the file has more functions than the per-file limit, so the list is incomplete');
    // A count read from the syntax tree is a measurement of that function, so what the rest of the scan saw does not change it. It is
    // only lowered when the tree under that function was damaged.
    const certainty: Certainty = partial ? 'low' : 'confirmed';
    records.push({ id: id(`fn:${file.path}#${f.name}`), node: fileId(file.path), file: file.path, name: f.name, kind: f.kind, line: f.line, end: f.end, lines, cc: f.cc, band: bandOf(f.cc), large, partial, certainty, reasons });
  }
  return { node, records, counted: fns.length };
}
