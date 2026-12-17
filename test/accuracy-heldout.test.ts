import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';
import { heldout } from './fixtures/heldout.js';

after(cleanup);

// Per-detector precision and recall on fixtures that were not used to tune the rules (see test/fixtures/heldout.ts). The numbers are
// printed so the verification report can quote them; the assertions are regression floors at the measured values, not targets.

const DUP = new Set(['duplicate-body', 'similar-structure', 'near-duplicate']);
const SCORED = new Set([...DUP, 'redundant-wrapper', 'dead-export', 'orphan-file', 'unused-import', 'unresolved-import', 'suppression', 'circular-dependency']);

const detectorOf = (label: string): string => label.split('|')[0];

function labelsOf(findings: Finding[]): string[] {
  const out = new Set<string>();
  for (const f of findings) {
    if (!SCORED.has(f.rule)) continue;
    if (DUP.has(f.rule)) {
      const files = [...new Set(f.key.slice(f.key.indexOf('|') + 1).split(',').map((p) => p.split(':')[0]).filter(Boolean))].sort();
      for (let i = 0; i < files.length; i++) for (let j = i + 1; j < files.length; j++) out.add(`dup|${files[i]}~${files[j]}`);
    } else if (f.rule === 'redundant-wrapper' || f.rule === 'dead-export') out.add(f.key);
    else out.add(`${f.rule}|${f.file}`);
  }
  return [...out];
}

type Tally = { tp: number; fp: string[]; fn: string[] };

test('held-out fixtures: per-detector precision and recall', async () => {
  const tally = new Map<string, Tally>();
  const t = (d: string): Tally => tally.get(d) ?? tally.set(d, { tp: 0, fp: [], fn: [] }).get(d)!;
  for (const fx of heldout) {
    const ctx = context(workspace(fx.files));
    const found = labelsOf(analyzeProject(await indexProject(ctx), ctx.config).findings);
    const expected = new Set(fx.expected);
    for (const l of found) (expected.has(l) ? (t(detectorOf(l)).tp++) : t(detectorOf(l)).fp.push(`${fx.name} => ${l}`));
    for (const l of expected) if (!found.includes(l)) t(detectorOf(l)).fn.push(`${fx.name} => ${l}`);
  }
  const rows = [...tally].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([d, v]) => {
    const p = v.tp + v.fp.length === 0 ? 1 : v.tp / (v.tp + v.fp.length);
    const r = v.tp + v.fn.length === 0 ? 1 : v.tp / (v.tp + v.fn.length);
    return { detector: d, tp: v.tp, fp: v.fp.length, fn: v.fn.length, precision: +p.toFixed(2), recall: +r.toFixed(2) };
  });
  console.log(`HELDOUT-ACCURACY fixtures=${heldout.length}\n${JSON.stringify(rows)}`);
  for (const [d, v] of tally) {
    for (const x of v.fp) console.log(`HELDOUT-FP ${d}: ${x}`);
    for (const x of v.fn) console.log(`HELDOUT-FN ${d}: ${x}`);
  }
  assert.ok(rows.length >= 8, 'every scored detector has at least one labelled case');
  for (const r of rows) assert.ok(r.fp === 0 && r.fn === 0, `${r.detector}: ${r.fp} false positive(s), ${r.fn} false negative(s) on the held-out set`);
});
