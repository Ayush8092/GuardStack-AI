import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { validateStaged } from '../src/core/validation/staged.js';
import { defaultPolicy, evaluateGuard, renderDecision } from '../src/core/validation/guard.js';
import { renderValidation } from '../src/core/ast/report.js';
import { cleanup, context } from './helpers.js';
import { repo, stage } from './git-helpers.js';

after(cleanup);

// Repeated logic through the staged path (the pre-commit guard): a finding is attributed to the change that creates the repeat, never to
// one that was already in the base commit, and it never blocks a commit by default.

const RUN = (v: string): string =>
  `  const ${v} = fetchAccount(accountId);\n  if (!${v} || ${v}.status === 'closed') {\n    audit('missing', accountId);\n    throw new Error('Account not available: ' + accountId);\n  }\n  const ${v}Owner = ${v}.owner;\n`;
const OWN = (k: string): string =>
  `  const ${k}One = ${k}Load(accountId);\n  ${k}Send(${k}One, '${k}');\n  const ${k}Two = ${k}One.items.filter((x: any) => x.${k}Flag).map((x: any) => ${k}Pick(x, ${k}One));\n  for (const entry of ${k}Two) {\n    ${k}Save(entry, ${k}Two.length);\n    ${k}Count[entry.${k}Id] = (${k}Count[entry.${k}Id] ?? 0) + 1;\n  }\n  while (${k}Two.length > 100) {\n    ${k}Two.pop();\n  }\n  try {\n    ${k}Done(accountId, ${k}Two.length);\n  } catch (err) {\n    ${k}Fail(err, ${k}One);\n  }\n`;
const HEAD = "import { fetchAccount, audit } from './svc';\n\n";
const fn = (name: string, k: string, v: string): string => `export function ${name}(accountId: string) {\n${OWN(k)}${RUN(v)}  return ${k}Two;\n}\n`;
const noRun = (name: string, k: string): string => `export function ${name}(accountId: string) {\n${OWN(k)}  return ${k}Two;\n}\n`;

const base = (): Record<string, string> => ({
  'src/svc.ts': 'export const fetchAccount = (id: string) => ({ id, status: "open", owner: "o" });\nexport const audit = (a: string, b: string) => void [a, b];\n',
  'src/service.ts': HEAD + fn('closeAccount', 'close', 'account'),
  'src/main.ts': "import { closeAccount } from './service';\nconsole.log(closeAccount('1'));\n",
});

const kinds = (list: { rule: string }[]): string[] => list.map((f) => f.rule);
const repeated = <T extends { rule: string }>(list: T[]): T[] => list.filter((f) => f.rule === 'repeated-logic');

test('a staged copy of an existing block is introduced by this change, attributed to the changed file, low, and not blocking', async () => {
  const root = repo(base());
  // zeta.ts sorts after service.ts, so the finding is reported at the unchanged file: the staged file must still be named as the cause.
  stage(root, 'src/zeta.ts', HEAD + fn('refundAccount', 'refund', 'acct'));
  const { validation } = await validateStaged(context(root), { maturity: true });
  const found = repeated(validation.introduced);
  assert.equal(found.length, 1, JSON.stringify(kinds(validation.introduced)));
  const f = found[0];
  assert.equal(f.file, 'src/service.ts');
  assert.equal(f.inChangedFile, true, 'a block in a staged file counts as in the changed file');
  assert.deepEqual((f.duplicate?.locations ?? []).map((l) => l.file).sort(), ['src/service.ts', 'src/zeta.ts']);
  assert.equal(f.severity, 'low');
  assert.equal(f.confidence, 'low');
  assert.equal(repeated(validation.existing).length, 0);

  const decision = evaluateGuard(validation, defaultPolicy(), 'test');
  assert.equal(decision.blocked, false, 'a low-confidence hint never blocks by default');
  assert.notEqual(decision.judged.find((j) => j.finding.rule === 'repeated-logic')?.tier, 'block');
  const shown = renderValidation(validation);
  assert.match(shown, /Repeated logic/);
  assert.match(shown, /not a confirmed duplicate/);
});

test('M4 does not extend architectural drift to repeated logic: no shared-bypass, no raised severity, whatever the profile', async () => {
  const root = repo({ ...base(), 'src/utils/total.ts': 'export function totalItems(items: number[]) {\n  let sum = 0;\n  for (const item of items) {\n    if (item > 0) {\n      sum += item * 2;\n    }\n  }\n  return sum;\n}\n' });
  stage(root, 'src/routes/zeta.ts', HEAD + fn('refundAccount', 'refund', 'acct'));
  const { validation } = await validateStaged(context(root), { maturity: true });
  const found = repeated(validation.introduced);
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'low', 'the maturity grading raises only exact, structural and near duplicates across modules');
  assert.ok(!validation.introduced.some((f) => f.rule === 'shared-bypass' && /refund|close/.test(f.message)), 'a shared block is not a shared implementation that was bypassed');
});

test('a repeat that was already in the base commit is existing, and an unrelated staged change does not introduce it', async () => {
  const root = repo({ ...base(), 'src/zeta.ts': HEAD + fn('refundAccount', 'refund', 'acct') });
  stage(root, 'src/other.ts', 'export function shout(a: string) {\n  return a.trim().toUpperCase() + "!";\n}\n');
  const { validation } = await validateStaged(context(root), { maturity: true });
  assert.equal(repeated(validation.introduced).length, 0);
  assert.equal(repeated(validation.existing).length, 1);
  assert.equal(evaluateGuard(validation, defaultPolicy(), 'test').blocked, false);
});

test('a third copy introduces only the pairs it takes part in', async () => {
  const root = repo({ ...base(), 'src/zeta.ts': HEAD + fn('refundAccount', 'refund', 'acct') });
  stage(root, 'src/yota.ts', HEAD + fn('freezeAccount', 'freeze', 'record'));
  const { validation } = await validateStaged(context(root), { maturity: true });
  const added = repeated(validation.introduced);
  assert.equal(added.length, 2, JSON.stringify(added.map((f) => f.key)));
  assert.ok(added.every((f) => f.duplicate?.locations.some((l) => l.name === 'freezeAccount')));
  assert.ok(added.every((f) => f.inChangedFile));
  assert.equal(repeated(validation.existing).length, 1, 'the pair that already existed stays existing');
});

test('removing the repeat in a staged change is reported as fixed', async () => {
  const root = repo({ ...base(), 'src/zeta.ts': HEAD + fn('refundAccount', 'refund', 'acct') });
  stage(root, 'src/zeta.ts', HEAD + noRun('refundAccount', 'refund'));
  const { validation } = await validateStaged(context(root), { maturity: true });
  assert.equal(repeated(validation.fixed).length, 1);
  assert.equal(repeated(validation.introduced).length, 0);
});

test('the same staged change is judged the same twice', async () => {
  const root = repo(base());
  stage(root, 'src/zeta.ts', HEAD + fn('refundAccount', 'refund', 'acct'));
  const a = await validateStaged(context(root), { maturity: true });
  const b = await validateStaged(context(root), { maturity: true });
  assert.deepEqual(repeated(a.validation.introduced).map((f) => [f.key, f.line, f.message]), repeated(b.validation.introduced).map((f) => [f.key, f.line, f.message]));
});

test('a rule turned off in the committed configuration is not reported, and turning it off in the staged change is reported as weakening the validation', async () => {
  const off = JSON.stringify({ rules: { 'repeated-logic': 'off' } });
  const root = repo({ ...base(), '.guardianrc': off });
  stage(root, 'src/zeta.ts', HEAD + fn('refundAccount', 'refund', 'acct'));
  const quiet = await validateStaged(context(root), { maturity: true });
  assert.equal(repeated(quiet.validation.introduced).length, 0);

  const open = repo({ ...base(), 'src/zeta.ts': HEAD + fn('refundAccount', 'refund', 'acct') });
  stage(open, '.guardianrc', off);
  const weakened = await validateStaged(context(open), { maturity: true });
  assert.ok(weakened.validation.configDowngrades.some((d) => d.kind === 'rule-disabled' && /repeated-logic/.test(d.detail)), JSON.stringify(weakened.validation.configDowngrades));
  assert.equal(repeated(weakened.validation.suppressedByPolicy).length, 1, 'the repeat that stopped being reported only because of the setting is listed as suppressed');
  assert.equal(repeated(weakened.validation.fixed).length, 0, 'and is not counted as fixed');
});

test('a long staged function: the part that was not searched is stated in the result and in the rendered report, and the validation is not called complete coverage of it', async () => {
  const filler = Array.from({ length: 90 }, (_, i) => `  let pad${i} = 0;\n`).join('');
  const root = repo(base());
  stage(root, 'src/zeta.ts', HEAD + `export function refundAccount(accountId: string) {\n${OWN('refund')}${RUN('acct')}${filler}  return refundTwo;\n}\n`);
  const { validation } = await validateStaged(context(root), { maturity: true });
  assert.ok(validation.analysisLimits?.some((l) => /repeated-logic looked only at the first statements of 1 long function/.test(l)), JSON.stringify(validation.analysisLimits));
  const found = repeated(validation.introduced);
  assert.equal(found.length, 1);
  assert.ok(found[0].duplicate?.caveats.some((c) => /refundAccount is long/.test(c)));
  assert.match(renderValidation(validation), /Duplicate search is incomplete: repeated-logic looked only/);
  const decision = evaluateGuard(validation, defaultPolicy(), 'test');
  assert.match(renderDecision(decision, validation, { label: 'staged changes', changes: validation.changes.length }), /Duplicate search is incomplete: repeated-logic looked only/);
});
