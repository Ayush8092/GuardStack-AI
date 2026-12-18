import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { maturityOfProject } from '../src/core/maturity/assess.js';
import { assessView, viewOfProject } from '../src/core/maturity/resolve.js';
import { PROFILE_RANK, type MaturityAssessment } from '../src/core/maturity/types.js';
import { cleanup, context, workspace } from './helpers.js';
import * as F from './fixtures/maturity.js';
import { viewOfTree } from './maturity-light.js';

after(cleanup);

// Milestone 4, additional classification fixtures. The first set (maturity-core / maturity-e2e) covers empty, minimal, growing, modular, monorepo,
// exceptions, large-flat, small-structured and unusual layouts. These add what was missing: mixed languages, misleading and conflicting
// signals, monorepo-by-layout, tooling without code, Python packages, and incomplete indexes. Expectations below are what the classifier
// MEASURABLY reports and why; they are regression anchors, not a calibration against real-world repositories (see docs/ACCURACY.md).

const RANK = { low: 0, medium: 1, high: 2 } as const;
type Expected = { confidence: keyof typeof RANK; alternative?: 'bootstrap' | 'growth' | 'established'; languages: string[]; neverEstablished: boolean };
const EXPECTED: Record<string, Expected> = {
  [F.mixedLanguage.name]: { confidence: 'medium', languages: ['python', 'typescript'], neverEstablished: true },
  [F.misleadingTooling.name]: { confidence: 'medium', languages: ['javascript', 'typescript'], neverEstablished: true },
  [F.conflictingSignals.name]: { confidence: 'high', languages: ['javascript', 'typescript'], neverEstablished: false },
  [F.tinyMonorepo.name]: { confidence: 'high', languages: ['typescript'], neverEstablished: true },
  [F.toolingOnly.name]: { confidence: 'high', languages: ['javascript', 'typescript'], neverEstablished: true },
  [F.pythonPackages.name]: { confidence: 'medium', alternative: 'growth', languages: ['python'], neverEstablished: true },
};

async function real(tree: Record<string, string>, overrides: Parameters<typeof context>[1] = {}) {
  const ctx = context(workspace(tree), overrides);
  const project = await indexProject(ctx);
  const analysis = analyzeProject(project, ctx.config);
  return { ctx, project, analysis, assessment: assessView(viewOfProject(project, analysis)) };
}

const dimensionTotal = (a: MaturityAssessment): number => {
  const per = new Map<string, { sum: number; max: number }>();
  for (const e of a.evidence) per.set(e.dimension, { sum: (per.get(e.dimension)?.sum ?? 0) + e.points, max: e.max });
  return [...per.values()].reduce((n, d) => n + Math.min(d.sum, d.max), 0);
};

for (const fixture of F.EXTRA) {
  const want = EXPECTED[fixture.name];

  test(`extra fixture "${fixture.name}": profile ${fixture.expect}, confidence ${want.confidence}, with evidence, reasons and limitations`, async () => {
    const { assessment: a } = await real(fixture.tree);
    assert.equal(a.profile, fixture.expect, `${fixture.note}; score ${a.score}; ${a.reasons.join(' ')}`);
    assert.equal(a.confidence, want.confidence, a.reasons.join(' '));
    assert.deepEqual(a.signals.languages, want.languages);
    // Evidence adds up to the score, and no dimension exceeds its stated maximum.
    assert.equal(a.score, dimensionTotal(a), 'the score is exactly the capped sum of the evidence');
    assert.ok(a.evidence.every((e) => e.points >= 0 && e.points <= e.max && e.detail.length > 0));
    assert.ok(a.reasons.length > 0 && a.reasons.every((r) => r.length > 0));
    assert.ok(a.limitations.length >= 3);
    assert.ok(a.limitations.some((l) => /Repository age and commit history are not used/.test(l)), 'states what it does not look at');
    assert.ok(a.limitations.some((l) => /cannot tell whether the design is good/.test(l)), 'does not judge quality');
    if (want.alternative) {
      assert.equal(a.alternative, want.alternative);
      assert.match(a.reasons.join(' '), new RegExp(`close to the boundary with ${want.alternative}`));
    }
    if (a.alternative) assert.equal(Math.abs(PROFILE_RANK[a.alternative] - PROFILE_RANK[a.profile]), 1, 'an alternative is always the neighbouring profile');
    if (want.neverEstablished) assert.notEqual(a.profile, 'established');
  });

  test(`extra fixture "${fixture.name}": the light harness and the real indexer agree on the profile, and results are deterministic`, async () => {
    const { assessment: a } = await real(fixture.tree);
    assert.equal(assessView(viewOfTree(fixture.tree)).profile, a.profile, 'the fast tests and the real indexer must not diverge on the profile');
    const again = await real(Object.fromEntries(Object.entries(fixture.tree).reverse()));
    assert.deepEqual(again.assessment, a, 'file order and repeated runs do not change anything');
  });
}

test('misleading signals: folder names and tooling earn some points but never reach established or high confidence, and the evidence shows where the points came from', async () => {
  const { assessment: a } = await real(F.misleadingTooling.tree);
  const layerEvidence = a.evidence.find((e) => /named for layers/.test(e.detail));
  assert.ok(layerEvidence && layerEvidence.points > 0 && layerEvidence.points <= 3, 'layer-like names are a bounded, visible contribution');
  assert.equal(a.signals.edges, 0, 'nothing imports anything');
  assert.equal(a.signals.sharedModules, 0);
  assert.ok(a.evidence.filter((e) => e.dimension === 'dependencies').every((e) => e.points === 0), 'no dependency evidence without dependencies');
  const configuration = a.evidence.filter((e) => e.dimension === 'configuration').reduce((n, e) => n + e.points, 0);
  assert.ok(configuration <= 10, 'tooling cannot contribute more than its stated maximum');
});

test('conflicting signals: a real module cycle in an otherwise established workspace is reported as a finding and does not change the profile', async () => {
  const { project, analysis, ctx } = await real(F.conflictingSignals.tree);
  const run = maturityOfProject(project, analysis, ctx.config);
  assert.equal(run.active.profile, 'established');
  assert.equal(run.active.mode, 'auto');
  assert.ok(run.analysis.findings.some((f) => ['module-cycle', 'layer-violation', 'boundary-bypass'].includes(f.rule)), 'the contradiction is reported');
  assert.equal(run.active.assessment.signals.moduleGraphAcyclic, false, 'and it is visible in the signals');
});

test('monorepo by layout: a workspace manifest and three public entry points do not establish anything, and the gate says why', async () => {
  const { assessment: a } = await real(F.tinyMonorepo.tree);
  assert.equal(a.signals.workspace, true);
  assert.equal(a.signals.manifests, 4);
  assert.ok(a.gates.some((g) => !g.passed && /enough code/.test(g.name)));
  assert.match(a.reasons.join(' '), /too little code|treated as new/);
});

test('python limitation is stated, not hidden: one top-level package counts as one module, and the evidence says so', async () => {
  const { assessment: a } = await real(F.pythonPackages.tree);
  assert.equal(a.signals.modules, 1);
  assert.ok(a.evidence.some((e) => /1 module director/.test(e.detail)));
  assert.equal(a.signals.sharedModules, 1, 'the shared module is still recognised');
});

test('incomplete index variants: confidence never rises when less of the repository is read, and the limitation names the coverage', async () => {
  const sweep: { limit: number; confidence: number; complete: boolean; limitation: string | undefined }[] = [];
  for (const limit of [3, 8, 14, 20, 100]) {
    const { project, assessment: a } = await real(F.modular.tree, { maxFiles: limit });
    sweep.push({ limit, confidence: RANK[a.confidence], complete: project.complete, limitation: a.limitations.find((l) => /did not read the whole repository/.test(l)) });
  }
  for (let i = 1; i < sweep.length; i++) assert.ok(sweep[i].confidence >= sweep[i - 1].confidence, `reading more never lowers confidence: ${JSON.stringify(sweep)}`);
  assert.equal(sweep[0].confidence, RANK.low, 'three files of a larger repository cannot be trusted');
  assert.ok(sweep.filter((s) => !s.complete).every((s) => s.confidence < RANK.high), 'a partial index is never high confidence');
  for (const s of sweep.filter((x) => !x.complete)) assert.match(s.limitation ?? '', /\(\d+ of \d+ eligible files\)/);
  const last = sweep[sweep.length - 1];
  assert.equal(last.complete, true);
  assert.equal(last.limitation, undefined, 'a complete index carries no partial-index limitation');
  assert.equal(last.confidence, RANK.high);
});

test('incomplete index: syntax errors and unresolvable aliases are named as limitations and the profile is still decided from what was read', async () => {
  const tree = { ...F.modular.tree, 'src/utils/broken.ts': 'export function broken( {\n', 'src/routes/aliased.ts': "import { x } from '@/unknown';\nexport function aliased() {\n  return x;\n}\n" };
  const { assessment: a } = await real(tree);
  assert.equal(a.profile, 'established');
  assert.match(a.limitations.join(' '), /file\(s\) have syntax errors/);
  assert.match(a.limitations.join(' '), /import\(s\) use aliases the tool cannot resolve/);
});

test('unanalysed code is disclosed instead of being ignored silently: other languages and embedded-script formats', async () => {
  const tree = { ...F.minimalTs.tree, 'server/main.go': 'package main\n\nfunc main() {}\n', 'web/App.vue': '<template><p>x</p></template>\n<script>export default {};</script>\n' };
  const { assessment: a } = await real(tree);
  assert.match(a.limitations.join(' '), /code in other languages is not seen/);
  assert.match(a.limitations.join(' '), /\.vue files, which are not analysed and may hold structure/);
  assert.equal(a.profile, 'bootstrap', 'unseen code is not guessed at');
});
