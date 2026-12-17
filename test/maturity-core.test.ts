import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyConfigRules } from '../src/core/ast/analysis.js';
import { classify, THRESHOLDS } from '../src/core/maturity/classify.js';
import { compareMaturity } from '../src/core/maturity/assess.js';
import { gradeCore, profileFindings } from '../src/core/maturity/detect.js';
import { detectDrift } from '../src/core/maturity/drift.js';
import { guidanceLines } from '../src/core/maturity/guidance.js';
import { markersOf } from '../src/core/maturity/markers.js';
import { activeFor, assessView, maturityConfigProblems, resolveMaturity } from '../src/core/maturity/resolve.js';
import { renderMaturity } from '../src/core/maturity/render.js';
import { planMaturitySetting, writeMaturitySetting } from '../src/core/maturity/store.js';
import { collectSignals } from '../src/core/maturity/signals.js';
import { assessPolicy } from '../src/core/validation/policy.js';
import { parseConfig, parseConfigText } from '../src/utils/config.js';
import * as F from './fixtures/maturity.js';
import { viewOfTree, type Tree } from './maturity-light.js';

const cfg = parseConfig({}).maturity;
const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-maturity-')));
const edit = (base: Tree, change: Record<string, string | null>): Tree => {
  const out: Tree = { ...base };
  for (const [k, v] of Object.entries(change)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
};
const rules = (list: { rule: string }[]): string[] => list.map((f) => f.rule);

// ---- Classification ---------------------------------------------------------------------------------------------------------------

for (const fixture of F.ALL) {
  test(`classification: ${fixture.name} is ${fixture.expect}`, () => {
    const a = assessView(viewOfTree(fixture.tree));
    assert.equal(a.profile, fixture.expect, `${fixture.note}; score ${a.score}; ${a.reasons.join(' ')}`);
    assert.ok(['high', 'medium', 'low'].includes(a.confidence));
    assert.ok(a.reasons.length > 0, 'a result always says why');
    assert.ok(a.limitations.length >= 3, 'a result always states its limits');
    assert.ok(a.evidence.every((e) => e.points >= 0 && e.points <= e.max));
    assert.ok(a.score >= 0 && a.score <= 100);
  });
}

test('classification is deterministic: file order and repeated runs do not change the result', () => {
  const entries = Object.entries(F.modular.tree);
  const forward = assessView(viewOfTree(Object.fromEntries(entries)));
  const reversed = assessView(viewOfTree(Object.fromEntries([...entries].reverse())));
  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward, assessView(viewOfTree(F.modular.tree)));
});

test('size alone does not make a repository established, and a small one is not called poorly designed', () => {
  const big = assessView(viewOfTree(F.largeFlat.tree));
  assert.notEqual(big.profile, 'established');
  assert.match(big.reasons.join(' '), /Size alone|too much code|little visible structure/);
  const small = assessView(viewOfTree(F.smallButStructured.tree));
  assert.notEqual(small.profile, 'bootstrap', 'eight files in three modules with tests and CI show real structure');
  assert.equal(small.profile, 'growth');
});

test('established needs boundaries, shared code and tests, not only a high score', () => {
  const noTests = edit(F.modular.tree, { 'test/users.test.ts': null, 'test/orders.test.ts': null, 'test/models.test.ts': null, 'vitest.config.ts': null });
  const a = assessView(viewOfTree(noTests));
  assert.notEqual(a.profile, 'established');
  if (a.score >= THRESHOLDS.establishedFrom) assert.ok(a.gates.some((g) => !g.passed && /tests/.test(g.name)));
});

test('confidence is lower near a boundary, names the alternative, and drops when the scan was partial', () => {
  const near = assessView(viewOfTree(F.smallButStructured.tree));
  assert.equal(near.confidence, 'low');
  assert.equal(near.alternative, 'established');
  const clear = assessView(viewOfTree(F.modular.tree));
  assert.equal(clear.confidence, 'high');
  const partial = assessView(viewOfTree(F.modular.tree, { complete: false }));
  assert.notEqual(partial.confidence, 'high');
  assert.match(partial.limitations.join(' '), /did not read the whole repository|did not/);
});

test('an empty or nearly empty repository is bootstrap with high confidence and says there is too little code', () => {
  for (const fixture of [F.empty, F.minimalTs]) {
    const a = assessView(viewOfTree(fixture.tree));
    assert.equal(a.profile, 'bootstrap');
    assert.equal(a.confidence, 'high');
    assert.ok(a.gates.some((g) => !g.passed && /enough code/.test(g.name)));
  }
});

test('unusual structures are classified from what is there: mixed languages, no src directory', () => {
  const a = assessView(viewOfTree(F.unusual.tree));
  assert.equal(a.profile, 'bootstrap');
  assert.deepEqual(a.signals.languages, ['javascript', 'python']);
});

test('signals ignore tests when measuring structure and read tooling markers by name only', () => {
  const s = collectSignals(viewOfTree(F.modular.tree));
  assert.equal(s.testFiles, 3);
  assert.ok(s.markers.includes('ci') && s.markers.includes('lint') && s.markers.includes('test-config') && s.markers.includes('lockfile'));
  assert.deepEqual(markersOf(['.env', '.env.local', 'config/.env', 'package-lock.json']), ['lockfile'], 'env files are never listed');
  assert.deepEqual(markersOf(['vendor/eslint.config.js', 'node_modules/x/Dockerfile']), [], 'deep copies of tooling do not count');
});

test('the monorepo is recognised as a workspace with public entry points', () => {
  const s = collectSignals(viewOfTree(F.monorepo.tree));
  assert.equal(s.workspace, true);
  assert.ok(s.publicEntries >= 3);
  assert.match(classify(s).limitations.join(' '), /multi-package workspace/);
});

// ---- Manual overrides -------------------------------------------------------------------------------------------------------------

test('auto uses the detected profile and says so', () => {
  const active = activeFor(viewOfTree(F.modular.tree), { profile: 'auto' });
  assert.equal(active.mode, 'auto');
  assert.equal(active.profile, 'established');
  assert.match(active.explanation[0], /detected automatically/);
});

test('an explicit profile wins, says which one is active, and still reports what detection would say', () => {
  const view = viewOfTree(F.modular.tree);
  const active = activeFor(view, { profile: 'bootstrap' });
  assert.equal(active.mode, 'override');
  assert.equal(active.profile, 'bootstrap');
  assert.equal(active.assessment.profile, 'established');
  assert.ok(active.warnings.some((w) => /not applied/.test(w)));
  assert.match(renderMaturity(active), /BOOTSTRAP \(set in \.guardianrc\)/);
  assert.match(renderMaturity(active), /Automatic classification: established/);
  const stricter = resolveMaturity(assessView(viewOfTree(F.minimalTs.tree)), { profile: 'established' });
  assert.ok(stricter.warnings.some((w) => /more mature/.test(w)));
  const agree = resolveMaturity(assessView(viewOfTree(F.modular.tree)), { profile: 'established' });
  assert.deepEqual(agree.warnings, []);
});

test('invalid maturity settings are rejected with a message that names the fix', () => {
  assert.throws(() => parseConfig({ maturity: { profile: 'huge' } }), /maturity\.profile/);
  assert.throws(() => parseConfig({ maturity: 'growth' }), /must be an object/);
  assert.throws(() => parseConfig({ profile: 'established' }), /framework profile[\s\S]*"maturity": \{ "profile": "established" \}/);
  assert.throws(() => parseConfig({ maturity: { layers: [{ name: 'a', paths: ['x'] }, { name: 'a', paths: ['y'] }] } }), /unique/);
  assert.throws(() => parseConfig({ maturity: { surprise: true } }), /Unrecognized key/);
  assert.throws(() => parseConfigText('{ "maturity": '), /not valid JSON/);
  assert.equal(parseConfig({}).maturity.profile, 'auto', 'the safe default is automatic classification');
  assert.equal(parseConfig({}).profile, 'auto', 'the framework profile is a separate setting');
});

test('a configured layer that matches no file is reported', () => {
  const view = viewOfTree(F.modular.tree);
  const problems = maturityConfigProblems({ layers: [{ name: 'ui', paths: ['src/routes/**'] }, { name: 'ghost', paths: ['nowhere/**'] }] }, view.files.map((f) => f.path));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /ghost/);
});

test('persisting the profile changes only maturity.profile and never overwrites other settings', () => {
  const root = tmp();
  try {
    const created = writeMaturitySetting(root, planMaturitySetting(root, 'growth'));
    assert.equal(created.created, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8')), { maturity: { profile: 'growth' } });

    const original = '{\n    "ignore": ["dist/"],\n    "rules": { "orphan-file": "low" },\n    "maturity": { "layers": [{ "name": "ui", "paths": ["src/ui/**"] }] }\n}\n';
    fs.writeFileSync(path.join(root, '.guardianrc'), original);
    const plan = planMaturitySetting(root, 'established');
    assert.equal(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8'), original, 'planning writes nothing');
    writeMaturitySetting(root, plan);
    const after = JSON.parse(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8'));
    assert.deepEqual(after, { ignore: ['dist/'], rules: { 'orphan-file': 'low' }, maturity: { layers: [{ name: 'ui', paths: ['src/ui/**'] }], profile: 'established' } });
    assert.match(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8'), /^\{\n    "ignore"/, 'indentation is kept');
    assert.equal(planMaturitySetting(root, 'established').changed, false, 'the same value is not rewritten');
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes('.tmp-')), [], 'no temporary file is left');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persisting refuses an invalid or non-object configuration and leaves it untouched', () => {
  const root = tmp();
  try {
    for (const text of ['{ "ignore": ', '[]', '{ "maturity": "growth" }']) {
      fs.writeFileSync(path.join(root, '.guardianrc'), text);
      assert.throws(() => planMaturitySetting(root, 'growth'));
      assert.equal(fs.readFileSync(path.join(root, '.guardianrc'), 'utf8'), text);
    }
    assert.throws(() => planMaturitySetting(root, 'nonsense' as never), /not a maturity profile/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('persisting refuses a symbolic link', (t) => {
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'real.json'), '{}');
    try {
      fs.symlinkSync(path.join(root, 'real.json'), path.join(root, '.guardianrc'));
    } catch {
      t.skip('this platform cannot create symbolic links here');
      return;
    }
    assert.throws(() => planMaturitySetting(root, 'growth'), /not a regular file/);
    assert.equal(fs.readFileSync(path.join(root, 'real.json'), 'utf8'), '{}');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- Profile-specific analysis ----------------------------------------------------------------------------------------------------

const ABSTRACT: Tree = {
  'src/a.ts': "import { makeThing } from './factory';\nmakeThing();\n",
  'src/factory.ts': 'export class ThingFactory {\n  make() {\n    return 1;\n  }\n}\nexport function makeThing() {\n  return new ThingFactory();\n}\n',
  'src/shape.ts': 'export interface Shape {\n  area(): number;\n}\n',
  'src/square.ts': "import { Shape } from './shape';\nexport class Square implements Shape {\n  area() {\n    return 1;\n  }\n}\n",
  'src/b.ts': "import { Square } from './square';\nnew Square();\n",
};

test('bootstrap discourages a factory with one user and an interface with one implementation', () => {
  const found = profileFindings(viewOfTree(ABSTRACT), 'bootstrap', cfg);
  assert.deepEqual(rules(found), ['premature-abstraction', 'premature-abstraction']);
  assert.ok(found.every((f) => f.confidence !== 'high' && f.evidence.length >= 2 && f.severity === 'low'));
});

test('bootstrap does not flag a simple project for lacking enterprise architecture', () => {
  for (const fixture of [F.minimalTs, F.minimalPy, F.empty, F.unusual]) assert.deepEqual(profileFindings(viewOfTree(fixture.tree), 'bootstrap', cfg), [], fixture.name);
});

test('the same abstractions are not flagged outside bootstrap, and mature-project rules do not apply to bootstrap', () => {
  assert.equal(profileFindings(viewOfTree(ABSTRACT), 'growth', cfg).some((f) => f.rule === 'premature-abstraction'), false);
  assert.deepEqual(profileFindings(viewOfTree(F.withExceptions.tree), 'bootstrap', cfg), []);
});

test('a factory that several files use is not flagged', () => {
  const tree = edit(ABSTRACT, { 'src/c.ts': "import { ThingFactory } from './factory';\nnew ThingFactory();\n", 'src/d.ts': "import { ThingFactory } from './factory';\nnew ThingFactory();\n" });
  assert.equal(profileFindings(viewOfTree(tree), 'bootstrap', cfg).some((f) => /ThingFactory/.test(f.message)), false);
});

test('growth finds an import against the layers and a module cycle, with evidence', () => {
  const found = profileFindings(viewOfTree(F.withExceptions.tree), 'growth', cfg);
  const violation = found.find((f) => f.rule === 'layer-violation');
  assert.ok(violation);
  assert.equal(violation.file, 'src/models/audit.ts');
  assert.equal(violation.severity, 'low');
  assert.ok(violation.evidence.some((e) => /inferred from directory names/.test(e)));
  assert.ok(found.some((f) => f.rule === 'module-cycle' && /models → routes/.test(f.message)));
});

test('established raises layer violations to medium and finds a bypassed barrel', () => {
  const found = profileFindings(viewOfTree(F.withExceptions.tree), 'established', cfg);
  assert.equal(found.find((f) => f.rule === 'layer-violation')?.severity, 'medium');
  const bypass = found.find((f) => f.rule === 'boundary-bypass');
  assert.ok(bypass && /around src\/routes\/index\.ts/.test(bypass.message));
  assert.ok(bypass.evidence.some((e) => /outside src\/routes\/ import through/.test(e)));
});

test('a clean layered application has no maturity findings in any profile', () => {
  for (const profile of ['growth', 'established'] as const) assert.deepEqual(profileFindings(viewOfTree(F.modular.tree), profile, cfg), [], profile);
  assert.deepEqual(profileFindings(viewOfTree(F.monorepo.tree), 'established', cfg), []);
});

test('established finds a package reaching into another package', () => {
  const tree = edit(F.monorepo.tree, { 'packages/cli/src/args.ts': "import { chars } from '../../core/src/internal/chars';\nexport function args() {\n  return chars();\n}\n" });
  const found = profileFindings(viewOfTree(tree), 'established', cfg);
  assert.ok(found.some((f) => f.rule === 'boundary-bypass' && f.file === 'packages/cli/src/args.ts' && /internals of another package/.test(f.message)));
});

test('configured layers replace inference and are authoritative', () => {
  const view = viewOfTree(F.modular.tree);
  const layers = { layers: [{ name: 'utilities', paths: ['src/utils/**'] }, { name: 'rest', paths: ['src/**'] }], fragmentMaxLines: 15 };
  const found = profileFindings(view, 'growth', layers);
  assert.ok(found.length > 0, 'utilities are listed above everything, so every import of them is upward');
  assert.ok(found.every((f) => f.rule !== 'layer-violation' || f.confidence !== 'low'));
  assert.ok(found.find((f) => f.rule === 'layer-violation')?.evidence.some((e) => /set in \.guardianrc/.test(e)));
});

test('growth flags groups of tiny single-use files but not files shared through a barrel', () => {
  const tiny: Tree = { 'src/main.ts': "import { a } from './parts/a';\nimport { b } from './parts/b';\nimport { c } from './parts/c';\nexport const run = [a, b, c];\n" };
  for (const n of ['a', 'b', 'c']) tiny[`src/parts/${n}.ts`] = `export const ${n} = 1;\n`;
  tiny['src/parts/index.ts'] = '';
  const view = viewOfTree(tiny);
  const found = profileFindings(view, 'growth', cfg).filter((f) => f.rule === 'module-fragmentation');
  assert.equal(found.length, 0, 'those files are imported by main.ts from another module (src root), so they are a boundary, not a fragment');
  const same: Tree = { 'src/x/main.ts': "import { a } from './a';\nimport { b } from './b';\nimport { c } from './c';\nexport const run = [a, b, c];\n", 'src/x/a.ts': 'export const a = 1;\n\n\n\n\n', 'src/x/b.ts': 'export const b = 1;\n\n\n\n\n', 'src/x/c.ts': 'export const c = 1;\n\n\n\n\n' };
  const hit = profileFindings(viewOfTree(same), 'growth', cfg).filter((f) => f.rule === 'module-fragmentation');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].count, 3);
  assert.equal(profileFindings(viewOfTree(same), 'growth', { ...cfg, fragmentMaxLines: 3 }).some((f) => f.rule === 'module-fragmentation'), false, 'the limit is configurable');
  assert.equal(profileFindings(viewOfTree(F.modular.tree), 'growth', cfg).some((f) => f.rule === 'module-fragmentation'), false);
});

test('growth and established raise duplicates across modules to medium; bootstrap leaves them alone', () => {
  const body = (n: string): string => `export function ${n}(value: string) {\n  const cleaned = value.trim().toLowerCase();\n  const parts = cleaned.split(' ');\n  return parts.join('-') + parts.length;\n}\n`;
  const view = viewOfTree({ 'src/a/one.ts': body('one'), 'src/b/two.ts': body('two'), 'src/a/x.ts': "import { one } from './one';\none('x');\n", 'src/b/y.ts': "import { two } from './two';\ntwo('x');\n" });
  const duplicate = view.analysis.findings.find((f) => f.rule === 'duplicate-body');
  assert.ok(duplicate);
  duplicate.severity = 'low';
  const grown = gradeCore([duplicate], 'growth')[0];
  assert.equal(grown.severity, 'medium');
  assert.equal(grown.key, duplicate.key, 'the key does not change, so a baseline comparison still matches it');
  assert.ok(grown.evidence.at(-1)?.includes('different modules'));
  assert.equal(duplicate.severity, 'low', 'the input finding is not modified');
  assert.equal(gradeCore([duplicate], 'bootstrap')[0].severity, 'low');
});

test('rules can be turned off, re-levelled and excepted for the maturity rules like for every other rule', () => {
  const found = profileFindings(viewOfTree(F.withExceptions.tree), 'established', cfg);
  assert.ok(found.length >= 3);
  const off = applyConfigRules(found.map((f) => ({ ...f })), { rules: { 'layer-violation': 'off' }, exceptions: [] });
  assert.equal(off.some((f) => f.rule === 'layer-violation'), false);
  const level = applyConfigRules(found.map((f) => ({ ...f })), { rules: { 'module-cycle': 'low' }, exceptions: [] });
  assert.equal(level.find((f) => f.rule === 'module-cycle')?.severity, 'low');
  const excepted = applyConfigRules(found.map((f) => ({ ...f })), { rules: {}, exceptions: [{ rule: 'layer-violation', path: 'src/models/**', symbol: 'src/routes/users.ts', reason: 'audit reads the route table on purpose' }, { rule: 'boundary-bypass', path: 'src/models/audit.ts' }, { rule: 'module-cycle', path: 'src/models/audit.ts' }] });
  assert.deepEqual(excepted, []);
  assert.doesNotThrow(() => parseConfig({ exceptions: [{ rule: 'layer-violation', path: 'src/**', reason: 'legacy' }] }));
});

// ---- Architectural drift ----------------------------------------------------------------------------------------------------------

const ROLE_BASE: Tree = {
  'src/api/users.service.ts': 'export const users = 1;\n',
  'src/api/orders.service.ts': 'export const orders = 1;\n',
  'src/api/billing.service.ts': 'export const billing = 1;\n',
  'src/main.ts': "import { users } from './api/users.service';\nimport { orders } from './api/orders.service';\nimport { billing } from './api/billing.service';\nconsole.log(users, orders, billing);\n",
};

const drift = (base: Tree, change: Record<string, string | null>, profile: 'bootstrap' | 'growth' | 'established' = 'established', options: { complete?: boolean } = {}) =>
  detectDrift({ before: viewOfTree(base, options), after: viewOfTree(edit(base, change), options), profile });

test('drift: removing or changing an export that others import is reported with evidence; compatible changes are not', () => {
  const removed = drift(F.modular.tree, { 'src/utils/slug.ts': 'export function other() {\n  return 1;\n}\n' });
  assert.deepEqual(rules(removed), ['public-api-change']);
  assert.equal(removed[0].confidence, 'high');
  assert.ok(removed[0].evidence.some((e) => /had importers and no longer exist/.test(e)));
  const changed = drift(F.modular.tree, { 'src/utils/money.ts': 'export function money(cents: number) {\n  return cents;\n}\n' });
  assert.equal(changed[0]?.confidence, 'medium');
  assert.match(changed[0]?.message ?? '', /Changed the signature of money/);
  assert.deepEqual(drift(F.modular.tree, { 'src/utils/money.ts': "export function money() {\n  return 'a different body';\n}\n" }), [], 'a compatible change is not drift');
  assert.deepEqual(drift(F.modular.tree, { 'src/utils/extra.ts': 'export function extra() {\n  return 1;\n}\n' }), [], 'adding an export is not drift');
});

test('drift: a moved file keeps its identity when the baseline maps the rename', () => {
  const before = viewOfTree(F.modular.tree);
  const moved = edit(F.modular.tree, { 'src/utils/slug.ts': null, 'src/utils/text/slug.ts': F.modular.tree['src/utils/slug.ts'], 'src/utils/index.ts': F.modular.tree['src/utils/index.ts'].replace("'./slug'", "'./text/slug'") });
  const found = detectDrift({ before, after: viewOfTree(moved), profile: 'established', identify: (p) => (p === 'src/utils/slug.ts' ? 'src/utils/text/slug.ts' : p) });
  assert.deepEqual(found, []);
});

test('drift: a package only a wrapper imported is now imported directly', () => {
  const wrapped = edit(F.modular.tree, {
    'src/utils/http-client.ts': "import axios from 'axios';\nexport function get() {\n  return axios;\n}\n",
    'src/services/user-service.ts': "import { User } from '../models';\nimport { get } from '../utils/http-client';\nexport function userService() {\n  get();\n  return User();\n}\n",
    'src/services/order-service.ts': "import { Order } from '../models';\nimport { get } from '../utils/http-client';\nexport function orderService() {\n  get();\n  return Order();\n}\n",
  });
  const found = drift(wrapped, { 'src/routes/new.ts': "import axios from 'axios';\nexport function n() {\n  return axios;\n}\n" });
  assert.deepEqual(rules(found), ['package-bypass']);
  assert.equal(found[0].confidence, 'medium');
  assert.ok(found[0].evidence[0].includes('http-client.ts'));
  assert.deepEqual(drift(wrapped, { 'src/routes/new.ts': "import { get } from '../utils/http-client';\nexport function n() {\n  return get();\n}\n" }), [], 'using the wrapper is the convention');
  assert.deepEqual(drift(wrapped, { 'src/routes/new.ts': "import type { AxiosResponse } from 'axios';\nexport type N = AxiosResponse;\n" }), [], 'a type-only import is not a runtime dependency');
  assert.deepEqual(drift(wrapped, { 'src/routes/new.ts': "import axios from 'axios';\nexport function n() {\n  return axios;\n}\n" }, 'growth'), [], 'growth does not apply this check');
});

test('drift: new code that repeats a shared implementation without importing it', () => {
  const body = (n: string): string => `export function ${n}(value: string) {\n  const cleaned = value.trim().toLowerCase();\n  const parts = cleaned.split(' ');\n  return parts.join('-') + parts.length;\n}\n`;
  const base = edit(F.modular.tree, { 'src/utils/slug.ts': body('slug') });
  const found = drift(base, { 'src/routes/own.ts': body('makeSlug') });
  assert.deepEqual(rules(found), ['shared-bypass']);
  assert.ok(found[0].evidence.some((e) => /does not import src\/utils\/slug\.ts/.test(e)));
  assert.deepEqual(rules(drift(base, { 'src/routes/own.ts': `import { slug } from '../utils/slug';\nexport function own() {\n  return slug('x');\n}\n` })), []);
});

test('drift: a new file that breaks a naming convention every sibling shares', () => {
  const found = drift(ROLE_BASE, { 'src/api/payments.ts': 'export const payments = 1;\n' });
  assert.deepEqual(rules(found), ['pattern-divergence']);
  assert.equal(found[0].confidence, 'low');
  assert.deepEqual(drift(ROLE_BASE, { 'src/api/payments.service.ts': 'export const payments = 1;\n' }), []);
  assert.deepEqual(drift(ROLE_BASE, { 'src/other/payments.ts': 'export const payments = 1;\n' }), [], 'a new directory has no convention yet');
  const two = edit(ROLE_BASE, { 'src/api/billing.service.ts': null });
  assert.deepEqual(drift(two, { 'src/api/payments.ts': 'export const payments = 1;\n' }), [], 'two siblings are not a convention');
});

test('drift: bootstrap never reports drift, and growth reports only the checks meant for it', () => {
  assert.deepEqual(drift(F.modular.tree, { 'src/utils/slug.ts': 'export function other() {\n  return 1;\n}\n' }, 'bootstrap'), []);
  assert.deepEqual(drift(F.modular.tree, { 'src/utils/slug.ts': 'export function other() {\n  return 1;\n}\n' }, 'growth'), []);
  assert.deepEqual(rules(drift(ROLE_BASE, { 'src/api/payments.ts': 'export const payments = 1;\n' }, 'growth')), ['pattern-divergence']);
});

test('drift: an explicit exception removes the finding; a partial scan lowers confidence', () => {
  const found = drift(F.modular.tree, { 'src/utils/slug.ts': 'export function other() {\n  return 1;\n}\n' });
  assert.deepEqual(applyConfigRules(found.map((f) => ({ ...f })), { rules: {}, exceptions: [{ rule: 'public-api-change', path: 'src/utils/**', reason: 'slug was replaced on purpose' }] }), []);
  const partial = drift(F.modular.tree, { 'src/utils/slug.ts': 'export function other() {\n  return 1;\n}\n' }, 'established', { complete: false });
  assert.equal(partial[0].confidence, 'medium', 'high becomes medium when the scan was partial');
});

test('compareMaturity: the base profile governs both sides and lowering the setting is reported', () => {
  const before = viewOfTree(F.modular.tree);
  const after = viewOfTree(edit(F.modular.tree, { 'src/models/audit.ts': "import { users } from '../routes/users';\nexport function audit() {\n  return users;\n}\n" }));
  const base = parseConfig({});
  const lowered = parseConfig({ maturity: { profile: 'bootstrap' } });
  const result = compareMaturity({ before, after, baseConfig: base, config: lowered });
  assert.equal(result.active.profile, 'established', 'the base decides');
  assert.ok(result.afterFindings.some((f) => f.rule === 'layer-violation') && !result.beforeFindings.some((f) => f.rule === 'layer-violation'));
  assert.match(result.lowered ?? '', /changed from auto to bootstrap/);
  assert.equal(compareMaturity({ before, after, baseConfig: base, config: base }).lowered, undefined);
});

test('policy: changing the layers, which decide what counts as a violation, is a weakening to review', () => {
  const view = { ignore: [], rules: {}, exceptions: [], entryPoints: [] };
  const result = assessPolicy({ before: { ...view, maturity: { layers: [{ name: 'a', paths: ['x'] }] } }, now: { ...view, maturity: { layers: [] } }, fixed: [], lowered: [] });
  assert.ok(result.downgrades.some((d) => d.kind === 'layers-changed'));
  assert.deepEqual(assessPolicy({ before: { ...view, maturity: { layers: [] } }, now: { ...view, maturity: { layers: [] } }, fixed: [], lowered: [] }).downgrades, []);
});

// ---- Guidance ---------------------------------------------------------------------------------------------------------------------

test('guidance follows the active profile and states only what the index shows', () => {
  const view = viewOfTree(F.modular.tree);
  const established = guidanceLines(activeFor(view, { profile: 'auto' }), view, cfg).join('\n');
  assert.match(established, /Workspace maturity is established/);
  assert.match(established, /Preserve the existing architecture/);
  assert.match(established, /Layers \(inferred from directory names\)/);
  assert.match(established, /public entry point/);
  const tiny = viewOfTree(F.minimalTs.tree);
  const bootstrap = guidanceLines(activeFor(tiny, { profile: 'auto' }), tiny, cfg).join('\n');
  assert.match(bootstrap, /premature abstraction/);
  assert.doesNotMatch(bootstrap, /Layers \(/);
  const forced = guidanceLines(activeFor(tiny, { profile: 'established' }), tiny, cfg).join('\n');
  assert.match(forced, /set in \.guardianrc/);
  assert.match(forced, /Preserve the existing architecture/);
});

// ---- Directory-level and module-level identity across moves ------------------------------------------------------------------------

const renameDir = (tree: Tree, from: string, to: string): { tree: Tree; identify: (p: string) => string } => {
  const moved: Tree = {};
  for (const [p, text] of Object.entries(tree)) moved[p.startsWith(`${from}/`) ? `${to}/${p.slice(from.length + 1)}` : p] = text.split(from.replace(/^src\//, '') + '/').join(to.replace(/^src\//, '') + '/');
  return { tree: moved, identify: (p) => (p.startsWith(`${from}/`) ? `${to}/${p.slice(from.length + 1)}` : p) };
};
const FRAGMENTED: Tree = {
  'src/x/main.ts': "import { a } from './a';\nimport { b } from './b';\nimport { c } from './c';\nexport const run = [a, b, c];\n",
  'src/x/a.ts': 'export const a = 1;\n\n\n\n\n',
  'src/x/b.ts': 'export const b = 1;\n\n\n\n\n',
  'src/x/c.ts': 'export const c = 1;\n\n\n\n\n',
};

test('identity: a directory finding keeps its key when the whole directory is renamed (it is the same finding, not a new one)', () => {
  const before = viewOfTree(FRAGMENTED);
  const { tree, identify } = renameDir(FRAGMENTED, 'src/x', 'src/y');
  const after = viewOfTree(tree);
  const was = profileFindings(before, 'growth', cfg, identify).filter((f) => f.rule === 'module-fragmentation');
  const now = profileFindings(after, 'growth', cfg).filter((f) => f.rule === 'module-fragmentation');
  assert.equal(was.length, 1);
  assert.equal(now.length, 1);
  assert.equal(was[0].key, now[0].key);
  assert.equal(was[0].key, 'module-fragmentation|src/y');
  // Without the mapping the keys differ: this is what the old behaviour did, reporting a moved directory as new drift.
  assert.notEqual(profileFindings(before, 'growth', cfg).find((f) => f.rule === 'module-fragmentation')?.key, now[0].key);
});

test('identity: a directory split between two places keeps its own name, so the comparison does not match it silently', () => {
  const identify = (p: string): string => (p === 'src/x/a.ts' ? 'src/y/a.ts' : p);
  const was = profileFindings(viewOfTree(FRAGMENTED), 'growth', cfg, identify).filter((f) => f.rule === 'module-fragmentation');
  assert.equal(was[0].key, 'module-fragmentation|src/x');
});

const CYCLE: Tree = {
  'src/alpha/a.ts': "import { b } from '../beta/b';\nexport function a() {\n  return b();\n}\n",
  'src/alpha/d.ts': 'export function d() {\n  return 1;\n}\n',
  'src/beta/b.ts': 'export function b() {\n  return 1;\n}\n',
  'src/beta/c.ts': "import { d } from '../alpha/d';\nexport function c() {\n  return d();\n}\n",
};

test('identity: a module cycle keeps its key when one of its modules is renamed', () => {
  const find = (v: ReturnType<typeof viewOfTree>, id?: (p: string) => string) => profileFindings(v, 'growth', cfg, id).filter((f) => f.rule === 'module-cycle');
  assert.equal(find(viewOfTree(CYCLE)).length, 1, 'the fixture has a cycle');
  const { tree, identify } = renameDir(CYCLE, 'src/beta', 'src/gamma');
  const was = find(viewOfTree(CYCLE), identify);
  const now = find(viewOfTree(tree));
  assert.equal(now.length, 1);
  assert.equal(was[0].key, now[0].key);
  assert.equal(now[0].key, 'module-cycle|alpha,gamma');
});
