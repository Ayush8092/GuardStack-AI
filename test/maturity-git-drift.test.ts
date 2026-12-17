import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { validateStaged } from '../src/core/validation/staged.js';
import { git, guardian, repo } from './git-helpers.js';
import { cleanup, context } from './helpers.js';
import * as F from './fixtures/maturity.js';

after(cleanup);

// Milestone 4: architectural drift through REAL Git renames. Every scenario builds a temporary repository, performs `git mv` plus the
// import edits a developer would make, stages them and asks the staged analysis (the one `guardian check --staged` and the pre-commit
// hook use). The unit tests in maturity-core.test.ts prove the identity map; these prove the whole path: git rename detection, base
// reconstruction, identity, drift and the guard decision.

const ARCH = new Set(['layer-violation', 'boundary-bypass', 'module-cycle', 'package-bypass', 'shared-bypass', 'module-fragmentation', 'pattern-divergence', 'public-api-change', 'premature-abstraction']);

function mv(root: string, from: string, to: string, edits: Record<string, [string, string]> = {}): void {
  fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
  git(root, 'mv', from, to);
  edit(root, edits);
  git(root, 'add', '-A');
}
function edit(root: string, edits: Record<string, [string, string]>): void {
  for (const [file, [a, b]] of Object.entries(edits)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(text.includes(a), `${file} contains ${a}`);
    fs.writeFileSync(path.join(root, file), text.split(a).join(b));
  }
}
const stagedCheck = async (root: string) => (await validateStaged(context(root), { maturity: true })).validation;
const archRules = (v: { introduced: { rule: string }[] }): string[] => v.introduced.filter((f) => ARCH.has(f.rule)).map((f) => f.rule);

const VIOLATION = "import { users } from '../routes/users';\nexport function audit() {\n  return users;\n}\n";
const withViolation = (): Record<string, string> => ({ ...F.modular.tree, 'src/models/audit.ts': VIOLATION });

test('file rename with import updates: the rename is not a new finding of any kind, and the workspace profile is unchanged', async () => {
  const root = repo(F.modular.tree);
  mv(root, 'src/utils/slug.ts', 'src/utils/slugify.ts', { 'src/utils/index.ts': ["'./slug'", "'./slugify'"] });
  const v = await stagedCheck(root);
  assert.equal(v.scope, 'changes');
  assert.ok(v.changes.some((c) => c.status === 'renamed'), 'git reports a rename, not a delete and an add');
  assert.deepEqual(v.introduced.map((f) => f.key), []);
  assert.deepEqual(v.fixed, []);
  assert.equal(v.maturity?.profile, 'established');
  assert.equal(v.maturity?.afterProfile, 'established', 'the rename does not change how the workspace reads');
  assert.equal(v.partial, false);
});

test('whole-directory rename with import updates is harmless, and a violation that already existed in it stays existing', async () => {
  const edits: Record<string, [string, string]> = { 'src/services/user-service.ts': ["'../models'", "'../entities'"], 'src/services/order-service.ts': ["'../models'", "'../entities'"], 'test/models.test.ts': ["'../src/models'", "'../src/entities'"] };
  const clean = repo(F.modular.tree);
  mv(clean, 'src/models', 'src/entities', edits);
  const a = await stagedCheck(clean);
  assert.ok(a.changes.filter((c) => c.status === 'renamed').length >= 3, 'every file of the directory is a rename');
  assert.deepEqual(a.introduced.map((f) => f.key), []);

  const dirty = repo(withViolation());
  mv(dirty, 'src/models', 'src/entities', edits);
  const b = await stagedCheck(dirty);
  assert.deepEqual(archRules(b), [], 'moving the directory that holds a violation does not make the violation new');
  assert.ok(b.existing.some((f) => f.rule === 'layer-violation' && f.file === 'src/entities/audit.ts'), 'it is the same violation, at its new path');
  assert.deepEqual(b.fixed.filter((f) => ARCH.has(f.rule)), [], 'and it is not reported as fixed either: nothing changed about it');
});

test('layer rename: the unchanged layering reads the same afterwards, and no violation appears or disappears', async () => {
  const root = repo(F.modular.tree);
  mv(root, 'src/services', 'src/application', { 'src/routes/users.ts': ["'../services'", "'../application'"], 'src/routes/orders.ts': ["'../services'", "'../application'"] });
  const v = await stagedCheck(root);
  assert.deepEqual(v.introduced.map((f) => f.key), []);
  assert.deepEqual(v.fixed.filter((f) => ARCH.has(f.rule)), []);
});

test('layer rename of CONFIGURED layers: the new paths are a configuration change to review, and not a pile of new violations', async () => {
  const layers = (services: string) => JSON.stringify({ maturity: { layers: [{ name: 'routes', paths: ['src/routes/**'] }, { name: 'services', paths: [services] }, { name: 'models', paths: ['src/models/**'] }, { name: 'utils', paths: ['src/utils/**'] }] } });
  const root = repo({ ...F.modular.tree, '.guardianrc': layers('src/services/**') });
  mv(root, 'src/services', 'src/application', { 'src/routes/users.ts': ["'../services'", "'../application'"], 'src/routes/orders.ts': ["'../services'", "'../application'"] });
  fs.writeFileSync(path.join(root, '.guardianrc'), layers('src/application/**'));
  git(root, 'add', '-A');
  const v = await stagedCheck(root);
  assert.ok(v.configDowngrades.some((d) => d.kind === 'layers-changed'), JSON.stringify(v.configDowngrades));
  assert.deepEqual(archRules(v), [], 'the same architecture under the new names is not drift');
});

test('rename WITHOUT import updates: the break is reported as a broken import and an orphan, not as architectural drift', async () => {
  const root = repo(F.modular.tree);
  mv(root, 'src/utils/money.ts', 'src/utils/currency.ts');
  const v = await stagedCheck(root);
  const rules = v.introduced.map((f) => f.rule);
  assert.ok(rules.includes('unresolved-import'), `introduced: ${rules.join(', ')}`);
  assert.ok(v.introduced.some((f) => f.rule === 'unresolved-import' && f.file === 'src/utils/index.ts'), 'the importer that was not updated is named');
  assert.deepEqual(archRules(v), [], 'a stale import path is not a layer or boundary problem');
});

test('a rename that preserves the architecture and moves a file between sibling modules of one layer is not drift', async () => {
  const root = repo(F.modular.tree);
  mv(root, 'src/utils/clock.ts', 'src/utils/time.ts', { 'src/utils/index.ts': ["'./clock'", "'./time'"] });
  const v = await stagedCheck(root);
  assert.deepEqual(v.introduced.map((f) => f.key), []);
});

test('a rename that introduces a boundary violation: moving a route into the models layer is a genuinely new finding', async () => {
  const root = repo(F.modular.tree);
  mv(root, 'src/routes/users.ts', 'src/models/users.ts', { 'src/routes/index.ts': ["export { users } from './users';\n", ''] });
  const v = await stagedCheck(root);
  const violation = v.introduced.find((f) => f.rule === 'layer-violation');
  assert.ok(violation, `introduced: ${v.introduced.map((f) => f.rule).join(', ')}`);
  assert.equal(violation.file, 'src/models/users.ts', 'reported at the new location');
  assert.ok(violation.evidence.length > 0);
  assert.ok(v.introduced.some((f) => f.rule === 'module-cycle'), 'and the cycle it closes');
  assert.ok(!v.existing.some((f) => f.rule === 'layer-violation'), 'it was not there before');
});

test('a rename that removes an existing violation reports it as fixed, and nothing new', async () => {
  const root = repo(withViolation());
  mv(root, 'src/models/audit.ts', 'src/routes/audit.ts', { 'src/routes/audit.ts': ["'../routes/users'", "'./users'"] });
  const v = await stagedCheck(root);
  assert.ok(v.fixed.some((f) => f.rule === 'layer-violation'), `fixed: ${v.fixed.map((f) => f.rule).join(', ')}`);
  assert.deepEqual(archRules(v), []);
  assert.ok(!v.existing.some((f) => f.rule === 'layer-violation'));
});

const WRAPPED: Record<string, string> = {
  ...F.modular.tree,
  '.guardianrc': JSON.stringify({ maturity: { profile: 'established' } }),
  'src/lib/http-client.ts': "import axios from 'axios';\nexport function get(url: string) {\n  return axios.get(url);\n}\n",
  'src/routes/health.ts': "import { get } from '../lib/http-client';\nexport function health() {\n  return get('/health');\n}\n",
  'src/services/ping.ts': "import { get } from '../lib/http-client';\nexport function ping() {\n  return get('/ping');\n}\n",
};

test('package-wrapper rename to another directory, with its importers updated, is not a bypass', async () => {
  const root = repo(WRAPPED);
  mv(root, 'src/lib/http-client.ts', 'src/infra/api.ts', { 'src/routes/health.ts': ["'../lib/http-client'", "'../infra/api'"], 'src/services/ping.ts': ["'../lib/http-client'", "'../infra/api'"] });
  const v = await stagedCheck(root);
  assert.deepEqual(v.introduced.filter((f) => f.rule === 'package-bypass'), []);
  assert.deepEqual(archRules(v), []);
});

test('package-wrapper rename WITHOUT importer updates is a broken import, and the wrapper is still not accused of bypassing itself', async () => {
  const root = repo(WRAPPED);
  mv(root, 'src/lib/http-client.ts', 'src/lib/api-client.ts');
  const v = await stagedCheck(root);
  assert.ok(v.introduced.some((f) => f.rule === 'unresolved-import'));
  assert.deepEqual(v.introduced.filter((f) => f.rule === 'package-bypass'), []);
});

test('a wrapper rename that ALSO adds a direct import of the wrapped package is still a bypass (negative control)', async () => {
  const root = repo(WRAPPED);
  mv(root, 'src/lib/http-client.ts', 'src/infra/api.ts', { 'src/routes/health.ts': ["'../lib/http-client'", "'../infra/api'"], 'src/services/ping.ts': ["'../lib/http-client'", "'../infra/api'"] });
  fs.writeFileSync(path.join(root, 'src/models/direct.ts'), "import axios from 'axios';\nexport function direct() {\n  return axios.get('/x');\n}\n");
  git(root, 'add', '-A');
  const v = await stagedCheck(root);
  const bypass = v.introduced.filter((f) => f.rule === 'package-bypass');
  assert.equal(bypass.length, 1, JSON.stringify(bypass.map((f) => f.key)));
  assert.match(bypass[0].key, /src\/models\/direct\.ts\|axios/);
  assert.match(bypass[0].evidence.join(' '), /src\/infra\/api\.ts/, 'the evidence names the wrapper by its current path');
});

test('a rename with an import update that renames an export is a public API change; the same rename keeping the export is not', async () => {
  const renamedExport = repo(F.modular.tree);
  mv(renamedExport, 'src/utils/money.ts', 'src/utils/currency.ts', { 'src/utils/currency.ts': ['export function money()', 'export function currency()'], 'src/utils/index.ts': ["export { money } from './money';", "export { currency } from './currency';"] });
  edit(renamedExport, { 'src/models/order.ts': ["import { money } from '../utils';", "import { currency } from '../utils';"], 'src/services/order-service.ts': ["import { money } from '../utils';", "import { currency } from '../utils';"], 'src/routes/orders.ts': ["import { money } from '../utils';", "import { currency } from '../utils';"] });
  git(renamedExport, 'add', '-A');
  const changed = await stagedCheck(renamedExport);
  assert.ok(changed.introduced.some((f) => f.rule === 'public-api-change'), `introduced: ${changed.introduced.map((f) => f.rule).join(', ')}`);

  const kept = repo(F.modular.tree);
  mv(kept, 'src/utils/money.ts', 'src/utils/currency.ts', { 'src/utils/index.ts': ["'./money'", "'./currency'"] });
  assert.deepEqual((await stagedCheck(kept)).introduced.filter((f) => f.rule === 'public-api-change'), []);
});

test('the lifecycle across commits: the rename commit is clean, then a later commit adds a genuinely new violation in the renamed file', async () => {
  const root = repo(withViolation());
  mv(root, 'src/models/audit.ts', 'src/models/ledger.ts');
  const renameCommit = await stagedCheck(root);
  assert.deepEqual(archRules(renameCommit), [], 'commit 2 (rename only): nothing new');
  assert.ok(renameCommit.existing.some((f) => f.rule === 'layer-violation'), 'the old violation is carried, not re-announced');
  git(root, 'commit', '-q', '-m', 'rename audit to ledger');

  fs.writeFileSync(path.join(root, 'src/models/ledger.ts'), `${VIOLATION.replace('audit', 'ledger')}import { orders } from '../routes/orders';\nexport function more() {\n  return orders;\n}\n`);
  git(root, 'add', '-A');
  const third = await stagedCheck(root);
  const keys = third.introduced.filter((f) => f.rule === 'layer-violation').map((f) => f.key);
  assert.equal(keys.length, 1, `commit 3: exactly the new import is new (${keys.join(', ')})`);
  assert.match(keys[0], /src\/routes\/orders\.ts/);
  assert.ok(third.existing.some((f) => f.rule === 'layer-violation' && /routes\/users\.ts/.test(f.key)), 'the earlier violation is still existing');
});

test('through the CLI: a harmless rename passes check and guard with no new finding, and a violating rename is reported by both', () => {
  const run = (root: string, ...args: string[]) => JSON.parse(guardian(root, ['--root', root, ...args]).stdout);

  const harmless = repo(F.modular.tree);
  mv(harmless, 'src/utils/slug.ts', 'src/utils/slugify.ts', { 'src/utils/index.ts': ["'./slug'", "'./slugify'"] });
  const check = run(harmless, 'check', '--staged', '--json');
  const guard = run(harmless, 'guard', '--staged', '--json');
  assert.deepEqual(check.introduced, []);
  assert.equal(guard.blocked, false);
  assert.deepEqual(guard.findings, []);
  assert.equal(guard.maturity.profile, 'established');

  const violating = repo(F.modular.tree);
  mv(violating, 'src/routes/users.ts', 'src/models/users.ts', { 'src/routes/index.ts': ["export { users } from './users';\n", ''] });
  const bad = run(violating, 'check', '--staged', '--json');
  assert.ok(bad.introduced.some((f: { rule: string }) => f.rule === 'layer-violation'));
  const badGuard = run(violating, 'guard', '--staged', '--json');
  assert.ok(badGuard.findings.some((f: { rule: string }) => f.rule === 'layer-violation'), 'guard lists it');
  assert.equal(badGuard.blocked, false, 'architectural drift is advisory under the default policy');
});
