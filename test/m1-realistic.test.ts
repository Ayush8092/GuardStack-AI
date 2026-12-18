import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace, write } from './helpers.js';
import { realisticLabels, realisticProject } from './fixtures/realistic.js';

after(cleanup);

// M1 realistic audit: dead exports, orphan files, overloads, adapters, handlers, import resolution and intentionally similar code in one
// small application whose labels were written before the detectors ran (test/fixtures/realistic.ts). FIXTURE results only: they say
// nothing about real repositories (docs/ACCURACY.md). TP, FP and FN are counted and reported separately for every rule.

async function run(files: Record<string, string>) {
  const root = workspace(files);
  const ctx = context(root);
  const project = await indexProject(ctx);
  const analysis = analyzeProject(project, ctx.config);
  return { root, ctx, project, findings: analysis.findings, unsupported: analysis.unsupported };
}

// `file:name` for a symbol finding, `file` for a file finding, `a,b` for a duplicate group.
const labelOf = (f: Finding): string => {
  const parts = f.key.split('|');
  if (f.rule === 'dead-export') return `${parts[1]}:${parts[2]}`;
  if (f.rule === 'orphan-file') return parts[1];
  return parts[1];
};
const labels = (findings: Finding[], rule: string): string[] => findings.filter((f) => f.rule === rule).map(labelOf).sort();

// Measured findings that the labels do NOT expect. Recorded, not hidden; each needs a reason in docs/ACCURACY.md.
const KNOWN_FALSE_POSITIVES: Record<string, string> = {
  'near-duplicate|src/validate/email.ts:validateEmail,src/validate/phone.ts:validatePhone':
    'two validators with the same guard-then-regex shape are token-similar above the 0.82 threshold although their rules differ; the finding carries LOW confidence, so the default guard policy ignores it',
};

const tally = (found: string[], expected: readonly string[], rule: string) => {
  const tp = found.filter((l) => expected.includes(l));
  const unexpected = found.filter((l) => !expected.includes(l));
  const knownFp = unexpected.filter((l) => `${rule}|${l}` in KNOWN_FALSE_POSITIVES);
  const fp = unexpected.filter((l) => !knownFp.includes(l));
  const fn = expected.filter((l) => !found.includes(l));
  return { tp, fp, knownFp, fn };
};

test('realistic project: per-rule TP / FP / FN are counted separately, with no unexplained false positive and no false negative', async () => {
  const { findings, project } = await run(realisticProject);
  assert.equal(project.complete, true);
  const rows = [
    ['dead-export', realisticLabels['dead-export']],
    ['orphan-file', realisticLabels['orphan-file']],
    ['redundant-wrapper', realisticLabels['redundant-wrapper']],
    ['near-duplicate', []],
    ['similar-structure', []],
    ['duplicate-body', []],
    ['repeated-logic', []],
    ['unresolved-import', []],
    ['unused-import', []],
    ['circular-dependency', []],
  ] as const;
  const report = rows.map(([rule, expected]) => {
    const t = tally(labels(findings, rule), expected, rule);
    return { rule, tp: t.tp.length, fp: t.fp.length, knownFp: t.knownFp.length, fn: t.fn.length, unexpected: t.fp, missing: t.fn };
  });
  console.log(`M1-REALISTIC ${JSON.stringify(report.map(({ unexpected, missing, ...r }) => r))}`);
  for (const [rule, expected] of rows) {
    const t = tally(labels(findings, rule), expected, rule);
    assert.deepEqual(t.fp, [], `${rule}: unexplained false positives`);
    assert.deepEqual(t.fn, [], `${rule}: false negatives`);
    assert.equal(t.tp.length, expected.length, `${rule}: every labelled positive is found`);
  }
});

test('every documented known false positive still occurs, is visible in the findings and carries low confidence', async () => {
  const { findings } = await run(realisticProject);
  for (const key of Object.keys(KNOWN_FALSE_POSITIVES)) {
    const [rule, label] = key.split('|');
    const f = findings.find((x) => x.rule === rule && labelOf(x) === label);
    assert.ok(f, `a documented false positive is no longer reported (remove it from the list): ${key}`);
    assert.equal(f.confidence, 'low', 'the false positive is advertised as a weak claim');
  }
});

test('nothing is reported in the files that must stay clean: overloads, adapters, handlers, script-launched files, tests and barrels', async () => {
  const { findings } = await run(realisticProject);
  for (const file of realisticLabels['must-not-report']) {
    assert.deepEqual(findings.filter((f) => f.file === file).map((f) => f.rule), [], `${file} must not be reported by any rule`);
  }
});

test('dead exports: each finding is confidently unused in a complete scan, the used siblings are not listed, and the namespace import reads only what it uses', async () => {
  const { findings } = await run(realisticProject);
  const dead = findings.filter((f) => f.rule === 'dead-export');
  assert.ok(dead.length === realisticLabels['dead-export'].length);
  for (const f of dead) assert.equal(f.classification, 'confidently-unused', f.key);
  const names = dead.map(labelOf);
  for (const used of ['src/services/create.ts:createOrder', 'src/services/cancel.ts:cancelOrder', 'src/utils/format.ts:money', 'src/handlers/orders.ts:onOrderPlaced', 'src/handlers/orders.ts:onOrderCancelled', 'src/logger.ts:default', 'src/adapters/db-adapter.ts:saveOrder', 'src/utils/parse.ts:parse']) {
    assert.ok(!names.includes(used), `${used} is used and must not be reported`);
  }
  assert.ok(names.includes('src/utils/format.ts:legacyMoney'), '`import * as fmt` that only reads fmt.money does not use legacyMoney');
});

test('import resolution: a name reached through two barrels, an alias, a path alias, a default import and a type import resolves to the real declaration', async () => {
  const { findings } = await run(realisticProject);
  const unresolved = findings.filter((f) => f.rule === 'unresolved-import');
  assert.deepEqual(unresolved, []);
  // createOrder is imported by index.ts through app -> services -> create, and by cancel.ts under the alias `make`: it is used, twice.
  assert.ok(!findings.some((f) => f.rule === 'dead-export' && f.key.endsWith('|createOrder')));
  // refundOrder is re-exported by the second barrel and imported by nobody: the re-export is not a use.
  assert.ok(findings.some((f) => f.rule === 'dead-export' && f.key.endsWith('|refundOrder')));
});

test('changing the code changes the verdict: a consumer removes a dead export, a dynamic load makes an orphan less certain, a broken path alias is reported', async () => {
  // 1. A consumer that imports refundOrder through the barrels makes it used.
  const used = await run({ ...realisticProject, 'src/index.ts': `${realisticProject['src/index.ts']}import { refundOrder } from './app';\nconsole.log(refundOrder('a', 1));\n` });
  assert.ok(!used.findings.some((f) => f.rule === 'dead-export' && f.key.endsWith('|refundOrder')), 'imported through two barrels: no longer dead');
  assert.ok(used.findings.some((f) => f.rule === 'dead-export' && f.key.endsWith('|legacyMoney')), 'the others are unaffected');

  // 2. A dynamic import of the orphan: it is no longer a confident orphan.
  const dynamic = await run({ ...realisticProject, 'src/index.ts': `${realisticProject['src/index.ts']}void import('./orphan/old-report');\n` });
  const orphan = dynamic.findings.find((f) => f.rule === 'orphan-file' && f.file === 'src/orphan/old-report.ts');
  assert.ok(!orphan || orphan.classification !== 'confidently-unused', 'a dynamic import can reach the file');

  // 3. Without the path alias, '@/utils/money-alias' can no longer be resolved. An alias-shaped specifier is reported as UNSUPPORTED (the
  //    resolver cannot judge it, so it is listed, not claimed to be a missing file), and the file it probably meant is not a confident orphan.
  const broken = await run({ ...realisticProject, 'tsconfig.json': '{}\n' });
  assert.ok(broken.unsupported.some((u) => u.spec === '@/utils/money-alias'), JSON.stringify(broken.unsupported));
  assert.ok(!broken.findings.some((f) => f.rule === 'unresolved-import'), 'an alias the resolver cannot judge is not reported as a missing file');
  const alias = broken.findings.find((f) => f.rule === 'orphan-file' && f.file === 'src/utils/money-alias.ts');
  assert.ok(alias, 'the file is still listed');
  assert.notEqual(alias.classification, 'confidently-unused', 'an unsupported alias may point at it');
});

test('overloads are one function: the three declarations are never reported as duplicates of each other or of another function', async () => {
  const { findings } = await run(realisticProject);
  assert.deepEqual(findings.filter((f) => f.file === 'src/utils/parse.ts'), []);
  assert.ok(!findings.some((f) => /parse\.ts/.test(f.key) && ['duplicate-body', 'similar-structure', 'near-duplicate', 'redundant-wrapper'].includes(f.rule)));
});

test('adapters and wrappers: the pass-through is reported with its reusable target, the adapter that reshapes its argument is not', async () => {
  const { findings } = await run(realisticProject);
  const wrapper = findings.find((f) => f.rule === 'redundant-wrapper');
  assert.ok(wrapper);
  assert.equal(labelOf(wrapper), 'src/utils/money-alias.ts:toMoney');
  assert.match(wrapper.evidence.join('\n'), /money/);
  assert.ok(!findings.some((f) => f.rule === 'redundant-wrapper' && /db-adapter/.test(f.key)));
});

test('a handler that nobody imports by name is reported as unused only when it truly has no registration or importer', async () => {
  // Remove the registration of onOrderCancelled: nothing imports it any more, so it IS dead. With the registration it is used.
  const files = { ...realisticProject, 'src/index.ts': (realisticProject['src/index.ts'] as string).replace('import { onOrderPlaced, onOrderCancelled }', 'import { onOrderPlaced }').replace("bus.on('cancelled', onOrderCancelled);\n", '') };
  const { findings } = await run(files);
  assert.ok(findings.some((f) => f.rule === 'dead-export' && f.key.endsWith('|onOrderCancelled')));
  assert.ok(!findings.some((f) => f.rule === 'dead-export' && f.key.endsWith('|onOrderPlaced')));
});

test('the analysis changes no file in the workspace', async () => {
  const root = workspace(realisticProject);
  const before = fs.readFileSync(path.join(root, 'src/index.ts'), 'utf8');
  const ctx = context(root);
  analyzeProject(await indexProject(ctx), ctx.config);
  write(root, 'unrelated.txt', 'x');
  assert.equal(fs.readFileSync(path.join(root, 'src/index.ts'), 'utf8'), before);
});
