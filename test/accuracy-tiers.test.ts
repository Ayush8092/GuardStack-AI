import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';
import { tierCases, type TierRule } from './fixtures/tiers.js';

after(cleanup);

// Per-tier precision and recall. Each tier is its own detector and is scored on its own labels: nothing is pooled. These are FIXTURE
// results (small, synthetic, written by the same project); they say nothing about real-repository accuracy (see docs/ACCURACY.md).
const TIERS: { rule: TierRule; tier: string }[] = [
  { rule: 'duplicate-body', tier: 'exact' },
  { rule: 'similar-structure', tier: 'structural' },
  { rule: 'near-duplicate', tier: 'near' },
  { rule: 'repeated-logic', tier: 'repeated-business-logic' },
  { rule: 'redundant-wrapper', tier: 'redundant-wrapper' },
];

// `fileA~fileB` (sorted, distinct files) for the duplicate-style rules, `file:name` for a wrapper.
function labelOf(f: Finding): string {
  const places = f.key.slice(f.key.indexOf('|') + 1).split('|')[0].split(',');
  if (f.rule === 'redundant-wrapper') return places[0];
  const files = [...new Set(places.map((p) => p.slice(0, p.lastIndexOf(':'))))].sort();
  return files.length === 1 ? `${files[0]}~${files[0]}` : files.join('~');
}

// Measured findings the reviewer-written labels do NOT expect. They are recorded, not hidden: each is a documented false positive.
// (One entry at the time of writing, documented in docs/ACCURACY.md; a new entry here needs a reason there.)
const KNOWN_FALSE_POSITIVES: Record<string, string> = {
  'repeated-: two functions that only share a trivial two-line preamble|similar-structure|src/service.ts~src/service.ts':
    'two three-statement functions that differ only by a string literal are structurally identical; the structural tier has no semantic-size floor above 40 tokens',
};

type Tally = { tp: string[]; fp: string[]; fn: string[]; knownFp: string[] };

async function measure(): Promise<Map<TierRule, Tally>> {
  const tally = new Map<TierRule, Tally>(TIERS.map(({ rule }) => [rule, { tp: [], fp: [], fn: [], knownFp: [] }]));
  for (const c of tierCases) {
    const ctx = context(workspace(c.files));
    const findings = analyzeProject(await indexProject(ctx), ctx.config).findings;
    for (const { rule } of TIERS) {
      const t = tally.get(rule) as Tally;
      const found = [...new Set(findings.filter((f) => f.rule === rule).map(labelOf))];
      const expected = c.expected[rule] ?? [];
      for (const l of found) {
        const id = `${c.name} => ${l}`;
        if (expected.includes(l)) t.tp.push(id);
        else if (`${c.name}|${rule}|${l}` in KNOWN_FALSE_POSITIVES) t.knownFp.push(id);
        else t.fp.push(id);
      }
      for (const l of expected) if (!found.includes(l)) t.fn.push(`${c.name} => ${l}`);
    }
  }
  return tally;
}

test('per-tier precision and recall on independent labelled fixtures (never pooled)', async () => {
  const tally = await measure();
  const rows = TIERS.map(({ rule, tier }) => {
    const t = tally.get(rule) as Tally;
    const fp = t.fp.length + t.knownFp.length;
    return { tier, rule, tp: t.tp.length, fp, unexplainedFp: t.fp.length, knownFp: t.knownFp.length, fn: t.fn.length, precision: t.tp.length + fp === 0 ? null : +(t.tp.length / (t.tp.length + fp)).toFixed(2), recall: t.tp.length + t.fn.length === 0 ? null : +(t.tp.length / (t.tp.length + t.fn.length)).toFixed(2) };
  });
  console.log(`TIER-ACCURACY cases=${tierCases.length} positives=${tierCases.filter((c) => c.kind === 'positive').length} negatives=${tierCases.filter((c) => c.kind === 'negative').length}\n${JSON.stringify(rows)}`);
  for (const { rule } of TIERS) {
    const t = tally.get(rule) as Tally;
    for (const x of t.fn) console.log(`TIER-FN ${rule}: ${x}`);
    for (const x of t.fp) console.log(`TIER-FP ${rule}: ${x}`);
    for (const x of t.knownFp) console.log(`TIER-KNOWN-FP ${rule}: ${x}`);
  }
  // Every tier has at least one labelled positive, so recall is defined for each of them.
  for (const r of rows) assert.ok(r.recall !== null, `${r.tier} has no labelled positive`);
  // Regression floor at the measured values: no unlisted false positive, no false negative.
  for (const { rule } of TIERS) {
    const t = tally.get(rule) as Tally;
    assert.deepEqual(t.fp, [], `${rule}: unexpected false positives`);
    assert.deepEqual(t.fn, [], `${rule}: false negatives`);
  }
});

test('every documented known false positive still occurs (a fixed one must be removed from the list, not silently kept)', async () => {
  const tally = await measure();
  const seen = new Set<string>();
  for (const t of tally.values()) for (const id of t.knownFp) seen.add(id);
  for (const key of Object.keys(KNOWN_FALSE_POSITIVES)) {
    const [name, rule, label] = key.split('|');
    assert.ok(seen.has(`${name} => ${label}`), `known false positive no longer reported (${rule}): ${key}`);
  }
});

test('the tiers are exclusive on identical code: an exact duplicate is not also reported as structural or near', async () => {
  const c = tierCases[0];
  const ctx = context(workspace(c.files));
  const rules = analyzeProject(await indexProject(ctx), ctx.config).findings.map((f) => f.rule).filter((r) => TIERS.some((t) => t.rule === r));
  assert.deepEqual(rules, ['duplicate-body']);
});

test('the per-tier counts add up: fp is the unexplained plus the documented false positives, and precision and recall follow from TP, FP and FN only', async () => {
  const tally = await measure();
  for (const { rule } of TIERS) {
    const t = tally.get(rule) as Tally;
    const expectedTotal = tierCases.reduce((n, c) => n + (c.expected[rule]?.length ?? 0), 0);
    assert.equal(t.tp.length + t.fn.length, expectedTotal, `${rule}: every labelled positive is either a TP or a FN`);
    assert.equal(new Set([...t.tp, ...t.fp, ...t.knownFp]).size, t.tp.length + t.fp.length + t.knownFp.length, `${rule}: no finding is counted in two classes`);
  }
});
