import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { DEFAULT_NEAR_THRESHOLD } from '../src/core/ast/rules.js';
import { cleanup, context, workspace } from './helpers.js';
import { tierCases } from './fixtures/tiers.js';

after(cleanup);

// M1 threshold review. These tests MEASURE the labelled fixtures at a range of settings and pin the margins, so a threshold change is a
// visible decision. They do NOT calibrate anything against real code: the fixture set is tiny (one near positive, one near negative),
// written by the project that wrote the detectors. The margins below are what the numbers support, no more.

const near = (name: string) => {
  const c = tierCases.find((x) => x.name.startsWith(name));
  assert.ok(c, name);
  return c;
};

async function nearFindings(files: Record<string, string>, threshold: number) {
  const ctx = context(workspace(files), { nearDuplicateThreshold: threshold });
  return analyzeProject(await indexProject(ctx), ctx.config).findings.filter((f) => f.rule === 'near-duplicate');
}

// The finding states its own measured similarity in its evidence: "similarity 0.93 (threshold 0.82) between ...".
const scoreOf = (f: { evidence: string[] }): number => {
  const m = /similarity (\d\.\d+)/.exec(f.evidence.join('\n'));
  assert.ok(m, `no similarity in evidence: ${f.evidence.join(' | ')}`);
  return Number(m[1]);
};

test('near-duplicate sweep: precision and recall of the near tier at each setting, with the plateau the default sits in', async () => {
  const positive = near('near+');
  const negative = near('near-:');
  const rows: { threshold: number; tp: number; fp: number; fn: number }[] = [];
  for (const threshold of [0.5, 0.6, 0.7, 0.75, 0.8, DEFAULT_NEAR_THRESHOLD, 0.85, 0.9, 0.95, 1]) {
    const tp = (await nearFindings(positive.files, threshold)).length;
    const fp = (await nearFindings(negative.files, threshold)).length;
    rows.push({ threshold, tp, fp, fn: 1 - tp });
  }
  console.log(`NEAR-THRESHOLD-SWEEP ${JSON.stringify(rows)}`);
  const at = (t: number) => rows.find((r) => r.threshold === t);
  // Loose enough and the labelled negative becomes a false positive; strict enough and the labelled positive is missed.
  assert.ok((at(0.5)?.fp ?? 0) >= 1, 'a very loose setting reports the max/sum pair: the threshold is doing real work');
  assert.ok((at(1)?.fn ?? 0) >= 1, 'a setting of 1 reports no near copy');
  // The default is inside the plateau where both labels are right.
  const d = at(DEFAULT_NEAR_THRESHOLD);
  assert.deepEqual({ tp: d?.tp, fp: d?.fp, fn: d?.fn }, { tp: 1, fp: 0, fn: 0 });
  const plateau = rows.filter((r) => r.tp === 1 && r.fp === 0).map((r) => r.threshold);
  assert.ok(plateau.includes(DEFAULT_NEAR_THRESHOLD) && plateau.length >= 4, `the default must not sit on the edge of a one-point plateau: ${plateau.join(', ')}`);
});

test('near-duplicate margin: the labelled positive scores clearly above the default and the labelled negative clearly below it', async () => {
  const [pos] = await nearFindings(near('near+').files, DEFAULT_NEAR_THRESHOLD);
  const [neg] = await nearFindings(near('near-:').files, 0.5); // loosened only to read the score the negative actually gets
  const positiveScore = scoreOf(pos);
  const negativeScore = scoreOf(neg);
  console.log(`NEAR-MARGIN positive=${positiveScore} negative=${negativeScore} default=${DEFAULT_NEAR_THRESHOLD}`);
  assert.ok(positiveScore - DEFAULT_NEAR_THRESHOLD >= 0.05, `positive margin ${positiveScore - DEFAULT_NEAR_THRESHOLD}`);
  assert.ok(DEFAULT_NEAR_THRESHOLD - negativeScore >= 0.05, `negative margin ${DEFAULT_NEAR_THRESHOLD - negativeScore}`);
  assert.ok(positiveScore > negativeScore);
});

// ---- the short-function (structural) floor -------------------------------------------------------------------------------------------

// k statements of the same shape in two files that differ only by literals. Not identical text, so only the structural tier can fire, and
// only when the function is big enough. `longSignature` pads the declaration with typed parameters to measure what the floor counts.
const fnWith = (name: string, k: number, salt: number, longSignature = false): string => {
  const lines = Array.from({ length: k }, (_, i) => `  const v${i} = a * ${salt + i} + 1;`);
  const params = longSignature ? 'a: number, input: { items: number[]; label: string }, offset: number, flag: boolean' : 'a: number';
  return `export function ${name}(${params}) {\n${lines.join('\n')}\n  return v${k - 1};\n}\n`;
};

async function structuralAt(k: number, longSignature = false): Promise<boolean> {
  const call = longSignature ? '(1, { items: [1], label: "x" }, 0, true)' : '(1)';
  const files = { 'src/a.ts': fnWith('first', k, 3, longSignature), 'src/b.ts': fnWith('second', k, 50, longSignature), 'src/main.ts': `import { first } from './a';\nimport { second } from './b';\nconsole.log(first${call}, second${call});\n` };
  const ctx = context(workspace(files));
  const rules = analyzeProject(await indexProject(ctx), ctx.config).findings.map((f) => f.rule);
  return rules.includes('similar-structure');
}

test('short-function floor: reporting is monotonic in the size of the body, with one measured boundary, and a one-line body never reaches the structural tier', async () => {
  const seen: [number, boolean][] = [];
  for (const k of [1, 2, 3, 4, 5, 6, 8, 10]) seen.push([k, await structuralAt(k)]);
  console.log(`STRUCTURAL-FLOOR ${JSON.stringify(seen)}`);
  const firstReported = seen.find(([, hit]) => hit);
  assert.ok(firstReported, 'a function of ten statements is large enough');
  for (const [k, hit] of seen) assert.equal(hit, k >= firstReported[0], `k=${k}: once the floor is passed every larger function is reported, and no smaller one`);
  assert.ok(firstReported[0] > 1, 'a one-statement function is below the floor');
  assert.ok(firstReported[0] <= 6, `the floor must not hide a small function that has real logic (first reported at ${firstReported[0]} statements)`);
});

test('short-function floor, measured limitation: the 40-token floor counts the declaration too, so a long typed signature lowers the body size needed', async () => {
  const shortSig = await structuralAt(1, false);
  const longSig = await structuralAt(1, true);
  console.log(`STRUCTURAL-SIGNATURE one-statement body: short signature reported=${shortSig}, long signature reported=${longSig}`);
  assert.equal(shortSig, false);
  // Characterisation, not endorsement: a one-statement body is reported once the signature is long enough. See docs/ACCURACY.md, "Threshold review".
  assert.equal(longSig, true);
});
