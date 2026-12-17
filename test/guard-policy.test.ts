import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Introduced } from '../src/core/validation/delta.js';
import { bypassReason, defaultPolicy, judgeFinding, weakenedPolicy } from '../src/core/validation/guard.js';
import { guardSchema } from '../src/utils/config.js';
import { cleanup } from './helpers.js';
import { baseFiles, bodyOf, git, guardian, repo, stage, unrelated } from './git-helpers.js';

after(cleanup);

const finding = (over: Partial<Introduced>): Introduced => ({ rule: 'duplicate-body', severity: 'high', confidence: 'high', file: 'a.ts', message: 'm', evidence: [], remediation: 'r', key: 'k', count: 1, method: 'exact-text-match', inChangedFile: true, ...over }) as Introduced;
const policy = (over: Record<string, unknown> = {}) => guardSchema.parse(over);
const rc = (guard: Record<string, unknown>, extra: Record<string, unknown> = {}): string => JSON.stringify({ guard, ...extra });

// ---- the decision table -----------------------------------------------------------------------------------------------------------

test('defaults: block high severity with at least medium confidence, warn on medium, ignore low confidence', () => {
  const p = defaultPolicy();
  assert.equal(judgeFinding(finding({ severity: 'high', confidence: 'high' }), p).tier, 'block');
  assert.equal(judgeFinding(finding({ severity: 'high', confidence: 'medium' }), p).tier, 'block');
  assert.equal(judgeFinding(finding({ severity: 'high', confidence: 'low' }), p).tier, 'ignore', 'a low-confidence claim never blocks by default');
  assert.equal(judgeFinding(finding({ severity: 'medium', confidence: 'high' }), p).tier, 'warn');
  assert.equal(judgeFinding(finding({ severity: 'medium', confidence: 'low' }), p).tier, 'ignore');
  assert.equal(judgeFinding(finding({ severity: 'low', confidence: 'high' }), p).tier, 'ignore');
});

test('thresholds, per-rule pins and "never" are configurable, and every decision explains itself', () => {
  assert.equal(judgeFinding(finding({ severity: 'medium', confidence: 'high' }), policy({ block: { severity: 'medium' } })).tier, 'block');
  assert.equal(judgeFinding(finding({ severity: 'high', confidence: 'high' }), policy({ block: { severity: 'never' } })).tier, 'warn');
  assert.equal(judgeFinding(finding({ rule: 'orphan-file', severity: 'low', confidence: 'low' }), policy({ rules: { 'orphan-file': 'block' } })).tier, 'block');
  assert.equal(judgeFinding(finding({}), policy({ rules: { 'duplicate-body': 'ignore' } })).tier, 'ignore');
  const why = judgeFinding(finding({ severity: 'medium', confidence: 'high' }), defaultPolicy()).why;
  assert.match(why, /guard\.warn/);
  assert.match(why, /guard\.block/);
  assert.match(judgeFinding(finding({}), policy({ rules: { 'duplicate-body': 'warn' } })).why, /guard\.rules\["duplicate-body"\]/);
  assert.throws(() => guardSchema.parse({ block: { severity: 'critical' } }));
  assert.throws(() => guardSchema.parse({ rules: { 'no-such-rule': 'block' } }));
  assert.throws(() => guardSchema.parse({ unknown: 1 }));
});

test('policy weakening: only loosened settings are reported', () => {
  const strict = policy({ block: { severity: 'medium', confidence: 'low' }, partial: 'block', rules: { 'orphan-file': 'block' } });
  assert.deepEqual(weakenedPolicy(defaultPolicy(), defaultPolicy()), []);
  assert.deepEqual(weakenedPolicy(defaultPolicy(), strict), [], 'a stricter policy is not a weakening');
  const loosened = weakenedPolicy(strict, policy({ block: { severity: 'high', confidence: 'high' }, partial: 'ignore', configWeakening: 'warn', rules: { 'orphan-file': 'warn', 'duplicate-body': 'ignore' } }));
  for (const part of [/block\.severity/, /block\.confidence/, /guard\.partial/, /configWeakening/, /orphan-file.*warn/, /duplicate-body.*ignore/]) assert.ok(loosened.some((l) => part.test(l)), `${part} in ${JSON.stringify(loosened)}`);
  assert.ok(weakenedPolicy(policy({ rules: { 'orphan-file': 'block' } }), defaultPolicy()).some((l) => /no longer pinned/.test(l)));
});

test('bypass value rules: a reason is required; empty, 0, false, no and off are not bypasses', () => {
  assert.equal(bypassReason({ GUARDIAN_BYPASS: 'hotfix reviewed by hand' }), 'hotfix reviewed by hand');
  for (const v of ['', ' ', '0', 'false', 'No', 'OFF']) assert.equal(bypassReason({ GUARDIAN_BYPASS: v }), undefined, v);
  assert.equal(bypassReason({}), undefined);
});

// ---- the policy at work through the command ---------------------------------------------------------------------------------------

test('the policy of the commit being compared decides: a commit cannot loosen the gate it is judged by', () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  stage(root, '.guardianrc', rc({ block: { severity: 'never' }, configWeakening: 'warn' }));
  const r = guardian(root, ['guard', '--staged']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /Reasons:/);
  assert.match(r.stdout, /new finding.*block tier/);
  assert.match(r.stdout, /weakens the validation/);
  assert.match(r.stdout, /guard\.block\.severity changed from "high" to "never"/);
});

test('a stricter policy edit is accepted and takes effect for the next commit', () => {
  const root = repo({ ...baseFiles(), '.guardianrc': rc({}) });
  stage(root, '.guardianrc', rc({ block: { severity: 'medium' } }));
  const r = guardian(root, ['guard', '--staged']);
  assert.equal(r.status, 0, r.stdout);
  git(root, 'commit', '-q', '-m', 'stricter');
  stage(root, 'src/c.ts', 'export const orphan = 1;\n');
  assert.equal(guardian(root, ['guard', '--staged']).status, 1, 'the orphan file (medium) now blocks');
});

test('custom thresholds and pins from the committed configuration', () => {
  const root = repo({ ...baseFiles(), '.guardianrc': rc({ block: { severity: 'medium' } }) });
  stage(root, 'src/c.ts', 'export const orphan = 1;\n');
  assert.equal(guardian(root, ['guard', '--staged']).status, 1);

  const ignoring = repo({ ...baseFiles(), '.guardianrc': rc({ rules: { 'duplicate-body': 'ignore' } }) });
  stage(ignoring, 'src/b.ts', bodyOf('totalB'));
  const r = guardian(ignoring, ['guard', '--staged', '--verbose']);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /Ignored by policy/);

  const warning = repo({ ...baseFiles(), '.guardianrc': rc({ rules: { 'duplicate-body': 'warn' } }) });
  stage(warning, 'src/b.ts', bodyOf('totalB'));
  const w = guardian(warning, ['guard', '--staged']);
  assert.equal(w.status, 0);
  assert.match(w.stdout, /Warnings \(\d+, not blocking\)/);
});

test('disabled rules and explicit exceptions from the committed configuration are honoured', () => {
  const off = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ rules: { 'duplicate-body': 'off' } }) });
  stage(off, 'src/b.ts', bodyOf('totalB'));
  assert.equal(guardian(off, ['guard', '--staged']).status, 0);

  const excepted = repo({ ...baseFiles(), '.guardianrc': JSON.stringify({ exceptions: [{ rule: 'duplicate-body', path: 'src/a.ts' }] }) });
  stage(excepted, 'src/b.ts', bodyOf('totalB'));
  assert.equal(guardian(excepted, ['guard', '--staged']).status, 0);
});

test('adding an exception or turning a rule off in the same commit is a weakening, blocked by default and only warned with configWeakening "warn"', () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  stage(root, '.guardianrc', JSON.stringify({ exceptions: [{ rule: 'duplicate-body', path: 'src/a.ts' }] }));
  const blocked = guardian(root, ['guard', '--staged']);
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stdout, /weakens the validation/);

  const lenient = repo({ ...baseFiles(), '.guardianrc': rc({ configWeakening: 'warn' }) });
  stage(lenient, 'src/b.ts', bodyOf('totalB'));
  stage(lenient, '.guardianrc', JSON.stringify({ guard: { configWeakening: 'warn' }, rules: { 'duplicate-body': 'off' } }));
  const warned = guardian(lenient, ['guard', '--staged']);
  assert.equal(warned.status, 0, warned.stdout);
  assert.match(warned.stdout, /This change weakens the validation/);
});

test('partial analysis fails closed by default; \"warn\" and \"ignore\" are explicit compatibility opt-outs', () => {
  const files = (guard: Record<string, unknown>) => ({ ...baseFiles(), '.guardianrc': JSON.stringify({ maxFileKb: 1, guard }) });
  const big = `export const big = \"${'x'.repeat(3000)}\";\n`;

  const byDefault = repo(files({}));
  stage(byDefault, 'src/big.ts', big);
  const blockedByDefault = guardian(byDefault, ['guard', '--staged']);
  assert.equal(blockedByDefault.status, 1, blockedByDefault.stdout);
  assert.match(blockedByDefault.stdout, /guard\.partial is \"block\"/);
  assert.match(blockedByDefault.stdout, /larger than maxFileKb/);
  assert.doesNotMatch(blockedByDefault.stdout, /Validation: COMPLETE/);

  const explicit = repo(files({ partial: 'block' }));
  stage(explicit, 'src/big.ts', big);
  assert.equal(guardian(explicit, ['guard', '--staged']).status, 1);

  const warnRepo = repo(files({ partial: 'warn' }));
  stage(warnRepo, 'src/big.ts', big);
  const warned = guardian(warnRepo, ['guard', '--staged']);
  assert.equal(warned.status, 0, warned.stdout);
  assert.match(warned.stdout, /The analysis is partial/);
  assert.match(warned.stdout, /Validation: PARTIAL/);

  const quiet = repo(files({ partial: 'ignore' }));
  stage(quiet, 'src/big.ts', big);
  const ignored = guardian(quiet, ['guard', '--staged']);
  assert.equal(ignored.status, 0);
  assert.doesNotMatch(ignored.stdout, /The analysis is partial/);
});

test('fixing an existing finding is never reported as a new one', () => {
  const root = repo({ ...baseFiles(), 'src/b.ts': bodyOf('totalB') });
  stage(root, 'src/b.ts', unrelated('shout'));
  const r = guardian(root, ['guard', '--staged', '--json']);
  const data = JSON.parse(r.stdout) as { blocked: boolean; fixed: number; findings: { rule: string }[] };
  assert.equal(data.blocked, false);
  assert.ok(data.fixed >= 1);
  assert.ok(!data.findings.some((f) => f.rule === 'duplicate-body'));
});

test('CI and local use the same semantics: guard --base judges a branch like the staged guard judges a commit', () => {
  const root = repo({ ...baseFiles(), '.guardianrc': rc({ block: { severity: 'medium' } }) });
  git(root, 'checkout', '-q', '-b', 'feature');
  stage(root, 'src/b.ts', bodyOf('totalB'));
  git(root, 'commit', '-q', '-m', 'feature');
  const ci = guardian(root, ['guard', '--base', 'main']);
  assert.equal(ci.status, 1, ci.stdout);
  assert.match(ci.stdout, /duplicate-body/);
  assert.match(ci.stdout, /working tree against main/);
  assert.match(ci.stdout, /Policy \(\.guardianrc at/);

  git(root, 'checkout', '-q', '-b', 'clean', 'main');
  stage(root, 'src/c.ts', unrelated('shout'));
  stage(root, 'src/main.ts', "import { totalA } from './a';\nimport { shout } from './c';\nconsole.log(totalA([1]), shout('x'));\n");
  git(root, 'commit', '-q', '-m', 'clean');
  assert.equal(guardian(root, ['guard', '--base', 'main']).status, 0);
  assert.notEqual(guardian(root, ['guard', '--staged', '--base', 'main']).status, 0, 'the two modes cannot be combined');
});

test('the bypass variable is ignored outside the hook, so CI cannot be skipped from its environment', () => {
  const root = repo(baseFiles());
  stage(root, 'src/b.ts', bodyOf('totalB'));
  assert.equal(guardian(root, ['guard', '--staged'], { GUARDIAN_BYPASS: 'please' }).status, 1);
});
