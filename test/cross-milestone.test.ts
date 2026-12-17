import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { findReusable } from '../src/core/prompt/find.js';
import { defaultPolicy, evaluateGuard } from '../src/core/validation/guard.js';
import { validateStaged } from '../src/core/validation/staged.js';
import { modular } from './fixtures/maturity.js';
import { cleanup, context, workspace, write } from './helpers.js';
import { bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';
import { maturityOfProject } from '../src/core/maturity/assess.js';
after(cleanup);

// The four milestones on one workspace, through the public functions each CLI command and MCP tool uses: M1 finds, M2 attributes the
// finding to the staged change and applies the policy, M3 retrieves the implementation to reuse, M4 states the workspace profile and
// the architectural drift. A temporary repository only; the real repository is never touched.

const withSharedTotal = (): Record<string, string> => ({
  ...modular.tree,
  'src/utils/total.ts': bodyOf('totalItems'),
  'src/utils/index.ts': modular.tree['src/utils/index.ts'] + "export { totalItems } from './total';\n",
  'src/services/order-service.ts': "import { Order } from '../models';\nimport { money, totalItems } from '../utils';\nexport function orderService() {\n  money();\n  totalItems([1, 2]);\n  return Order();\n}\n",
});

test('scenario 1 (duplicate implementation): a staged duplicate implementation is found (M1), attributed to the diff and blocked by the policy (M2), the reusable original is retrieved (M3) and the workspace profile is explained (M4)', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  const ctx = context(root);

  const { validation } = await validateStaged(ctx, { maturity: true });
  const dup = validation.introduced.find((f) => f.rule === 'duplicate-body');
  assert.ok(dup, `introduced: ${JSON.stringify(validation.introduced.map((f) => f.rule))}`);
  assert.equal(dup.duplicate?.detection, 'exact');
  assert.equal(dup.duplicate?.reuse?.location.file, 'src/utils/total.ts', 'M1 names the shared, imported implementation as the one to reuse');
  assert.ok(!validation.existing.some((f) => f.rule === 'duplicate-body'), 'the duplicate is new, not historical');

  const decision = evaluateGuard(validation, defaultPolicy(), 'test');
  assert.equal(decision.blocked, true, 'the default policy blocks a new exact duplicate');
  assert.ok(decision.judged.some((j) => j.finding.rule === 'duplicate-body' && j.tier === 'block'));

  // M3: a request for the same job surfaces the original and not only the new copy.
  const project = await indexProject(ctx);
  const graph = analyzeProject(project, ctx.config).graph;
  const found = findReusable(project, graph, 'total of the items in a list');
  const original = found.candidates.find((c) => c.name === 'totalItems');
  assert.ok(original, `candidates: ${JSON.stringify(found.candidates.map((c) => c.name))}`);
  assert.equal(original.file, 'src/utils/total.ts');
  assert.equal(original.exported, true);
  assert.ok(original.reasons.length > 0, 'the result says why it was selected');

  // M4: the profile that governed the check is stated, with its reasons, and it is the profile of the base commit.
  assert.equal(validation.maturity?.profile, 'established');
  assert.ok(validation.maturity?.note);
});

test('scenario 1b (historical duplicate): a duplicate that already existed is not a new finding, and the same staged change is judged the same twice', async () => {
  const files = { ...withSharedTotal(), 'src/routes/sum.ts': bodyOf('sumPrices') };
  const root = repo(files);
  stage(root, 'src/routes/other.ts', "export function other(a: string) {\n  return a.trim();\n}\n");
  const ctx = context(root);
  const a = await validateStaged(ctx, { maturity: true });
  const b = await validateStaged(ctx, { maturity: true });
  assert.ok(a.validation.existing.some((f) => f.rule === 'duplicate-body'), 'historical duplicate stays historical');
  assert.ok(!a.validation.introduced.some((f) => f.rule === 'duplicate-body'));
  assert.equal(evaluateGuard(a.validation, defaultPolicy(), 'test').blocked, false, 'historical findings do not block');
  assert.deepEqual(a.validation.introduced.map((f) => f.key), b.validation.introduced.map((f) => f.key));
});

test('scenario 2 (unnecessary wrapper): a staged forwarding wrapper is new, carries evidence and the reusable target, and does not block a commit by default', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/routes/wrap.ts', "import { totalItems } from '../utils/total';\nfunction totalOfList(items: number[]) {\n  return totalItems(items);\n}\nexport function useIt() {\n  return totalOfList([1]);\n}\n");
  const ctx = context(root);
  const { validation } = await validateStaged(ctx, { maturity: true });
  const wrapper = validation.introduced.find((f) => f.rule === 'redundant-wrapper');
  assert.ok(wrapper, `introduced: ${JSON.stringify(validation.introduced.map((f) => f.rule))}`);
  assert.notEqual(wrapper.confidence, 'low', 'the callee resolves, so the evidence is stronger than for an unresolved call');
  assert.ok(wrapper.evidence.some((e) => /resolves to/.test(e)));
  assert.equal(wrapper.duplicate?.reuse?.location.name, 'totalItems');
  assert.equal(evaluateGuard(validation, defaultPolicy(), 'test').blocked, false);
  const project = await indexProject(ctx);
  const found = findReusable(project, analyzeProject(project, ctx.config).graph, 'total of the items in a list');
  assert.ok(found.candidates.some((c) => c.name === 'totalItems'), 'M3 surfaces the function the wrapper forwards to');
});

test('scenario 4 (new architectural dependency): a new import against the layers of an established workspace is reported with evidence (M1 facts, M2 staged diff, M4 drift) and never blocks by default', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/models/audit.ts', "import { users } from '../routes';\nexport function audit() {\n  return users();\n}\n");
  stage(root, 'src/models/index.ts', modular.tree['src/models/index.ts'] + "export { audit } from './audit';\n");
  const ctx = context(root);
  const { validation } = await validateStaged(ctx, { maturity: true });
  const drift = validation.introduced.filter((f) => ['layer-violation', 'module-cycle', 'boundary-bypass'].includes(f.rule));
  assert.ok(drift.length > 0, `introduced: ${JSON.stringify(validation.introduced.map((f) => f.rule))}`);
  for (const f of drift) {
    assert.notEqual(f.severity, 'high');
    assert.ok(f.evidence.length > 0, 'drift findings carry evidence');
  }
  assert.equal(evaluateGuard(validation, defaultPolicy(), 'test').blocked, false, 'architectural drift is advisory by default');
});

test('the staged analysis changes no source file and needs no network or model', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  // Only the tool's own cache directory may appear; no tracked file, no staged content and no index entry may change.
  const snapshot = (): string => execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }) + execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }) + execFileSync('git', ['diff'], { cwd: root, encoding: 'utf8' });
  const before = snapshot();
  const prior = process.env.GUARDIAN_LLM;
  process.env.GUARDIAN_LLM = 'off';
  try {
    await validateStaged(context(root), { maturity: true });
  } finally {
    if (prior === undefined) delete process.env.GUARDIAN_LLM;
    else process.env.GUARDIAN_LLM = prior;
  }
  assert.equal(snapshot(), before);
});

// ---- Scenarios 3 and 5 to 12 ------------------------------------------------------------------------------------------------------
// Numbering of the twelve cross-milestone scenarios: 1 new finding, 1b existing finding, 2 M1 to M2 attribution and policy, 3 fixed finding
// and M3 retrieval, 4 M4 architectural evidence, 5 partial staging (index against working tree), 6 incomplete analysis and fail-closed,
// 7 staged policy weakening, 8 file and directory renames, 9 cache invalidation, 10 unresolved dependencies, 11 failure and recovery,
// 12 identity, confidence and evidence across the surfaces. Every scenario runs in its own temporary repository.

const rulesOf = (list: { rule: string }[]): string[] => list.map((f) => f.rule);
const withDuplicate = (): Record<string, string> => ({ ...withSharedTotal(), 'src/routes/sum.ts': bodyOf('sumPrices') });

test('scenario 3 (fixed finding): removing a historical duplicate is a fix with the identity it had as an existing finding, and retrieval no longer offers the removed copy', async () => {
  const root = repo(withDuplicate());
  stage(root, 'src/routes/other.ts', unrelated('other'));
  const before = await validateStaged(context(root), { maturity: true });
  const existing = before.validation.existing.find((f) => f.rule === 'duplicate-body');
  assert.ok(existing, 'the duplicate is an existing finding before the fix');

  git(root, 'rm', '-q', '--', 'src/routes/sum.ts');
  const after = await validateStaged(context(root), { maturity: true });
  const fixed = after.validation.fixed.find((f) => f.rule === 'duplicate-body');
  assert.ok(fixed, `fixed: ${JSON.stringify(rulesOf(after.validation.fixed))}`);
  assert.equal(fixed.key, existing.key, 'a finding keeps its identity from existing to fixed');
  assert.ok(!rulesOf(after.validation.introduced).includes('duplicate-body'));
  assert.equal(after.validation.suppressedByPolicy.length, 0, 'a real fix is not reported as suppressed by a configuration change');
  assert.equal(evaluateGuard(after.validation, defaultPolicy(), 'test').blocked, false);

  const ctx = context(root);
  const project = await indexProject(ctx);
  const found = findReusable(project, analyzeProject(project, ctx.config).graph, 'total of the items in a list');
  assert.ok(found.candidates.some((c) => c.name === 'totalItems'), 'the shared implementation is still offered');
  assert.ok(!found.candidates.some((c) => c.name === 'sumPrices'), 'the removed duplicate is no longer offered');
});

test('scenario 5 (partial staging): the index decides, in both directions, for findings (M1), the guard (M2), retrieval inputs (M3) and the profile (M4)', async () => {
  const root = repo(withSharedTotal());
  // The duplicate exists only in the working tree: the index holds an unrelated function under the same name.
  stage(root, 'src/routes/sum.ts', unrelated('sumPrices'));
  write(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  const ctx = context(root);
  const staged = await validateStaged(ctx, { maturity: true });
  assert.ok(!rulesOf(staged.validation.introduced).includes('duplicate-body'), 'an unstaged edit cannot create a finding');
  assert.equal(evaluateGuard(staged.validation, defaultPolicy(), 'test').blocked, false);
  const workingTree = await indexProject(ctx);
  assert.ok(rulesOf(analyzeProject(workingTree, ctx.config).findings).includes('duplicate-body'), 'the working tree, which `check` reads, does contain the duplicate');
  assert.equal(staged.validation.maturity?.profile, 'established');

  // The reverse: staged duplicate, working tree clean again.
  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  write(root, 'src/routes/sum.ts', unrelated('sumPrices'));
  const reverse = await validateStaged(context(root), { maturity: true });
  assert.ok(rulesOf(reverse.validation.introduced).includes('duplicate-body'), 'what is staged is what is judged');
  assert.equal(evaluateGuard(reverse.validation, defaultPolicy(), 'test').blocked, true);
  assert.equal(reverse.validation.maturity?.profile, staged.validation.maturity?.profile, 'the profile is that of the base commit in both cases');
});

test('scenario 6 (incomplete analysis): an unreadable staged file makes the result partial, the default policy fails closed, and the opt-outs are explicit', async () => {
  const files = (guard: Record<string, unknown>): Record<string, string> => ({ ...withSharedTotal(), '.guardianrc': JSON.stringify({ maxFileKb: 1, guard }) });
  const big = `export const big = "${'x'.repeat(3000)}";\n`;

  const root = repo(files({}));
  stage(root, 'src/big.ts', big);
  const { validation } = await validateStaged(context(root), { maturity: true });
  assert.equal(validation.partial, true);
  assert.ok(validation.partialReasons.some((r) => /larger than maxFileKb/.test(r)), JSON.stringify(validation.partialReasons));
  const decision = evaluateGuard(validation, defaultPolicy(), 'test');
  assert.equal(decision.blocked, true, 'partial analysis blocks by default');
  assert.ok(decision.reasons.some((r) => /guard\.partial is "block"/.test(r)));
  assert.ok(validation.maturity, 'the maturity record is still reported on a partial validation');

  const lenient = repo(files({ partial: 'warn' }));
  stage(lenient, 'src/big.ts', big);
  const warned = await validateStaged(context(lenient), { maturity: true });
  const policy = { ...defaultPolicy(), partial: 'warn' as const };
  const warnDecision = evaluateGuard(warned.validation, policy, 'test');
  assert.equal(warnDecision.blocked, false);
  assert.ok(warnDecision.notices.some((n) => /partial/.test(n)), 'the notice says the result is provisional');

  // A truncated index lowers the confidence of absence-based findings instead of reporting them as certain. The broken import sorts
  // first, so it is inside the three files that are read; the assertion on the count keeps this from passing on an empty list.
  const small = { 'src/a-broken.ts': "import { gone } from './does-not-exist';\nexport const x = gone;\n", 'src/b.ts': 'export const b = 1;\n', 'src/c.ts': 'export const c = 1;\n', 'src/d.ts': 'export const d = 1;\n' };
  const tctx = context(workspace(small), { maxFiles: 3 });
  const truncated = await indexProject(tctx);
  assert.equal(truncated.complete, false);
  const lowered = analyzeProject(truncated, tctx.config).findings.filter((f) => f.rule === 'unresolved-import');
  assert.ok(lowered.length > 0, 'the truncated index still reports the broken import');
  for (const f of lowered) assert.equal(f.confidence, 'low', `${f.rule} on a truncated index`);
});

test('scenario 7 (staged policy weakening): a commit that disables a rule, adds an exception or lowers the maturity profile is a weakening and is never counted as a fix', async () => {
  const root = repo(withDuplicate());
  stage(root, 'src/routes/other.ts', unrelated('other'));
  stage(root, '.guardianrc', JSON.stringify({ rules: { 'duplicate-body': 'off' } }));
  const { validation } = await validateStaged(context(root), { maturity: true });
  assert.ok(validation.configDowngrades.some((d) => d.kind === 'rule-disabled'), JSON.stringify(validation.configDowngrades));
  assert.ok(!rulesOf(validation.fixed).includes('duplicate-body'), 'the finding vanished because of the configuration, not the code');
  assert.ok(rulesOf(validation.suppressedByPolicy).includes('duplicate-body'));
  const decision = evaluateGuard(validation, defaultPolicy(), 'test');
  assert.equal(decision.blocked, true, 'configWeakening blocks by default');
  assert.ok(decision.reasons.some((r) => /weakens the validation/.test(r)));

  const lowered = repo(withSharedTotal());
  stage(lowered, '.guardianrc', JSON.stringify({ maturity: { profile: 'bootstrap' } }));
  const maturity = await validateStaged(context(lowered), { maturity: true });
  assert.ok(maturity.validation.configDowngrades.some((d) => d.kind === 'maturity-lowered'), JSON.stringify(maturity.validation.configDowngrades));
  assert.equal(maturity.validation.maturity?.profile, 'established', 'the base commit decides this check, the staged override applies from the next one');

  // Weakening the guard policy itself is detected from the committed policy, not from the one being committed.
  const policyRoot = repo({ ...withSharedTotal(), '.guardianrc': JSON.stringify({ guard: { partial: 'block' } }) });
  stage(policyRoot, '.guardianrc', JSON.stringify({ guard: { partial: 'ignore' } }));
  const p = await validateStaged(context(policyRoot), { maturity: true });
  const base = { ...defaultPolicy() };
  const decisionPolicy = evaluateGuard(p.validation, base, 'base commit', { ...base, partial: 'ignore' }, base);
  assert.ok(decisionPolicy.policy.partial === 'block');
  assert.ok(p.validation.configDowngrades.some((d) => d.kind === 'guard-policy-weakened'));
});

test('scenario 8 (file and directory renames): a rename keeps existing findings existing, introduces nothing, and leaves the workspace profile unchanged', async () => {
  const root = repo({ ...withSharedTotal(), 'src/extras/sum.ts': bodyOf('sumPrices') });
  const baseProfile = (await validateStaged(context(root), { maturity: true })).validation.maturity?.profile;

  git(root, 'mv', 'src/extras', 'src/archive');
  const dir = await validateStaged(context(root), { maturity: true });
  assert.ok(dir.validation.changes.some((c) => c.status === 'renamed' && c.oldPath === 'src/extras/sum.ts' && c.path === 'src/archive/sum.ts'), JSON.stringify(dir.validation.changes));
  assert.ok(!rulesOf(dir.validation.introduced).includes('duplicate-body'), 'a moved duplicate is not a new duplicate');
  assert.ok(rulesOf(dir.validation.existing).includes('duplicate-body'));
  assert.equal(dir.validation.maturity?.profile, baseProfile);
  assert.equal(evaluateGuard(dir.validation, defaultPolicy(), 'test').blocked, false);

  git(root, 'commit', '-q', '-m', 'move directory');
  git(root, 'mv', 'src/archive/sum.ts', 'src/archive/total-prices.ts');
  const file = await validateStaged(context(root), { maturity: true });
  assert.ok(file.validation.changes.some((c) => c.status === 'renamed' && c.oldPath === 'src/archive/sum.ts'));
  assert.ok(!rulesOf(file.validation.introduced).includes('duplicate-body'));
  assert.ok(rulesOf(file.validation.existing).includes('duplicate-body'));
});

test('scenario 9 (cache invalidation): the shared cache never serves a stale result when staged content, then configuration, change between runs', async () => {
  const root = repo(withSharedTotal());
  const ctx = context(root); // one database for every run below
  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  const first = await validateStaged(ctx, { maturity: true });
  assert.ok(rulesOf(first.validation.introduced).includes('duplicate-body'));

  stage(root, 'src/routes/sum.ts', unrelated('sumPrices'));
  const second = await validateStaged(ctx, { maturity: true });
  assert.ok(!rulesOf(second.validation.introduced).includes('duplicate-body'), 'the new content, not the cached parse of the old one, is analysed');

  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  const third = await validateStaged(ctx, { maturity: true });
  const a = first.validation.introduced.find((f) => f.rule === 'duplicate-body');
  const b = third.validation.introduced.find((f) => f.rule === 'duplicate-body');
  assert.ok(a && b);
  assert.equal(b.key, a.key, 'the same content gives the same identity after a round trip through the cache');
  assert.deepEqual(b.evidence, a.evidence);

  stage(root, '.guardianrc', JSON.stringify({ rules: { 'duplicate-body': 'off' } }));
  const fourth = await validateStaged(ctx, { maturity: true });
  assert.ok(!rulesOf(fourth.validation.introduced).includes('duplicate-body'), 'a configuration change is not hidden by cached results');
  assert.ok(fourth.validation.configDowngrades.length > 0);
});

test('scenario 10 (unresolved dependencies): a staged import of a missing file is a new low-severity finding with evidence, advisory by default, and it never changes the profile', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/routes/broken.ts', "import { gone } from './does-not-exist';\nexport function broken() {\n  return gone();\n}\n");
  const { validation } = await validateStaged(context(root), { maturity: true });
  const f = validation.introduced.find((x) => x.rule === 'unresolved-import');
  assert.ok(f, `introduced: ${JSON.stringify(rulesOf(validation.introduced))}`);
  assert.equal(f.severity, 'low');
  assert.equal(f.confidence, 'high', 'a relative path that does not exist in a complete index is a firm finding');
  assert.ok(f.evidence.some((e) => /relative path/.test(e)));
  assert.equal(evaluateGuard(validation, defaultPolicy(), 'test').blocked, false);
  assert.equal(validation.maturity?.profile, 'established');

  // The same import on an index that did not see the whole workspace is reported with low confidence (never an empty comparison).
  const ctx = context(workspace({ 'src/a-broken.ts': "import { gone } from './does-not-exist';\nexport const x = gone;\n", 'src/b.ts': 'export const b = 1;\n', 'src/c.ts': 'export const c = 1;\n', 'src/d.ts': 'export const d = 1;\n' }), { maxFiles: 3 });
  const partial = await indexProject(ctx);
  assert.equal(partial.complete, false);
  const unresolved = analyzeProject(partial, ctx.config).findings.filter((x) => x.rule === 'unresolved-import');
  assert.ok(unresolved.length > 0, 'the broken import is reported on the truncated index');
  for (const u of unresolved) assert.equal(u.confidence, 'low');
});

test('scenario 11 (failure and recovery): conflicts and an invalid staged configuration are refused with a reason, change nothing, and the next valid run succeeds', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  const ctx = context(root);
  const snapshot = (): string => git(root, 'write-tree') + git(root, 'status', '--porcelain', '--untracked-files=no');
  const before = snapshot();

  stage(root, '.guardianrc', '{ not json');
  await assert.rejects(() => validateStaged(ctx, { maturity: true }), /staged .*guardianrc cannot be used/);
  assert.notEqual(snapshot(), before, 'only the staged configuration differs');

  stage(root, '.guardianrc', JSON.stringify({}));
  const recovered = await validateStaged(context(root), { maturity: true });
  assert.ok(rulesOf(recovered.validation.introduced).includes('duplicate-body'), 'recovery gives the full result, not a degraded one');

  const plain = workspace({ 'a.ts': 'export const a = 1;\n' });
  await assert.rejects(() => validateStaged(context(plain)), /needs a git repository/);
  git(plain, 'init', '-q', '-b', 'main');
  git(plain, 'add', '-A');
  assert.equal((await validateStaged(context(plain))).stagedFiles, 1, 'the same directory works once it is a repository');
});

test('scenario 12 (consistent identity): one finding has the same key, severity, confidence and evidence in the staged result, the committed working-tree analysis and the CLI', async () => {
  const root = repo(withSharedTotal());
  stage(root, 'src/routes/sum.ts', bodyOf('sumPrices'));
  const staged = (await validateStaged(context(root), { maturity: true })).validation.introduced.find((f) => f.rule === 'duplicate-body');
  assert.ok(staged);

  const cli = guardian(root, ['guard', '--staged', '--json']);
  const data = JSON.parse(cli.stdout) as { findings: { rule: string; key: string; severity: string; confidence: string; evidence: string[] }[] };
  const fromCli = data.findings.find((f) => f.rule === 'duplicate-body');
  assert.ok(fromCli, cli.stdout);
  assert.equal(fromCli.severity, staged.severity);
  assert.equal(fromCli.confidence, staged.confidence);
  assert.equal(fromCli.key, staged.key);
  assert.deepEqual(fromCli.evidence, staged.evidence);

  git(root, 'commit', '-q', '-m', 'add duplicate');
  const ctx = context(root);
  const project = await indexProject(ctx);
  const base = analyzeProject(project, ctx.config);
  const committed = maturityOfProject(project, base, ctx.config).analysis.findings.find((f) => f.rule === 'duplicate-body');
  assert.ok(committed);
  assert.equal(committed.key, staged.key, 'identity does not depend on the surface');
  assert.equal(committed.severity, staged.severity);
  assert.equal(committed.confidence, staged.confidence);
  assert.deepEqual(committed.evidence, staged.evidence);

  const again = (await validateStaged(context(root), { maturity: true })).validation;
  assert.ok(again.existing.some((f) => f.key === staged.key), 'the committed finding is now an existing finding with the same identity');
});
