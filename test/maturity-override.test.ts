import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { activeFor, viewOfProject } from '../src/core/maturity/resolve.js';
import { planMaturitySetting, writeMaturitySetting } from '../src/core/maturity/store.js';
import { validateStaged } from '../src/core/validation/staged.js';
import { loadConfig } from '../src/utils/config.js';
import { guardian, repo, stage } from './git-helpers.js';
import { cleanup, context, workspace } from './helpers.js';
import * as F from './fixtures/maturity.js';

after(cleanup);

// Milestone 4, override persistence. What the design defines (see docs/maturity.md):
//   - maturity.profile in .guardianrc is the ONLY override: `auto` (default) or a fixed profile;
//   - an override is never expired or removed by the tool. When the workspace later reads differently, the override stays in force and
//     a warning says what detection would choose ("stale" overrides are therefore visible, not silently dropped);
//   - the tool writes the key only on `guardian maturity set|auto`, atomically, and refuses a file it cannot parse.
// There is deliberately no automatic expiry: an expiring override would change what a commit is judged by without a reviewed change.

const rc = (root: string): string => path.join(root, '.guardianrc');
const read = (root: string): string => fs.readFileSync(rc(root), 'utf8');
const readJson = (root: string): any => JSON.parse(read(root));
const run = (root: string, ...args: string[]) => guardian(root, ['--root', root, ...args]);
const leftovers = (root: string): string[] => fs.readdirSync(root).filter((n) => n.startsWith('.guardianrc.') || n.includes('.tmp-'));

test('an override that is set is read back after the configuration is reloaded, and auto goes back to detection', async () => {
  const root = workspace({ ...F.modular.tree });
  assert.equal(loadConfig(root).maturity.profile, 'auto');
  assert.equal(run(root, 'maturity', 'set', 'bootstrap').status, 0);
  assert.equal(loadConfig(root).maturity.profile, 'bootstrap', 'a fresh load sees the persisted value');

  const ctx = context(root);
  const project = await indexProject(ctx);
  const active = activeFor(viewOfProject(project, analyzeProject(project, ctx.config)), ctx.config.maturity);
  assert.equal(active.mode, 'override');
  assert.equal(active.profile, 'bootstrap');
  assert.equal(active.assessment.profile, 'established');

  assert.equal(run(root, 'maturity', 'auto').status, 0);
  assert.equal(loadConfig(root).maturity.profile, 'auto');
  assert.equal(readJson(root).maturity.profile, 'auto', 'going back to auto is written explicitly, so the intent is visible in review');
});

test('every unrelated setting survives set and auto, including nested rules, ordering and the file indentation', () => {
  const root = workspace({
    ...F.minimalTs.tree,
    '.guardianrc': '{\n\t"ignore": ["dist/", "coverage/"],\n\t"rules": { "orphan-file": "low" },\n\t"exceptions": [{ "rule": "layer-violation", "path": "src/legacy/**", "reason": "migration" }],\n\t"maturity": { "layers": [{ "name": "ui", "paths": ["src/ui/**"] }] },\n\t"maxFiles": 1234\n}\n',
  });
  const before = readJson(root);
  assert.equal(run(root, 'maturity', 'set', 'growth').status, 0);
  const set = readJson(root);
  assert.deepEqual({ ...set, maturity: { ...set.maturity, profile: undefined } }, { ...before, maturity: { ...before.maturity, profile: undefined } });
  assert.equal(set.maturity.profile, 'growth');
  assert.deepEqual(Object.keys(set), Object.keys(before), 'key order is kept');
  assert.match(read(root), /^\{\n\t"ignore"/, 'a tab-indented file stays tab-indented');
  assert.equal(run(root, 'maturity', 'auto').status, 0);
  const back = readJson(root);
  assert.deepEqual(back.maturity.layers, before.maturity.layers);
  assert.equal(back.maxFiles, 1234);
  assert.deepEqual(back.exceptions, before.exceptions);
  assert.deepEqual(leftovers(root), [], 'no temporary file is left behind');
});

test('setting the value that is already set changes nothing, not even the file bytes', () => {
  const root = workspace({ ...F.minimalTs.tree, '.guardianrc': '{ "maturity": { "profile": "growth" },   "ignore": [] }' });
  const before = read(root);
  const result = run(root, 'maturity', 'set', 'growth');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already growth/);
  assert.equal(read(root), before, 'a no-op is byte-for-byte a no-op (formatting included)');
});

test('invalid override values are refused by the command and by the loader, and nothing is written', () => {
  const root = workspace({ ...F.minimalTs.tree, '.guardianrc': '{ "ignore": ["dist/"] }' });
  const before = read(root);
  for (const value of ['giant', 'Growth', '', 'bootstrap,growth', '--help-me']) {
    const r = run(root, 'maturity', 'set', value);
    assert.notEqual(r.status, 0, `"${value}" must be refused`);
    assert.equal(read(root), before);
  }
  for (const bad of [{ profile: 'giant' }, { profile: 3 }, { profile: null }, { profile: ['growth'] }]) {
    fs.writeFileSync(rc(root), JSON.stringify({ maturity: bad }));
    assert.throws(() => loadConfig(root), /maturity\.profile/, JSON.stringify(bad));
  }
  assert.deepEqual(leftovers(root), []);
});

test('a malformed configuration is never repaired: set and auto refuse it, show reports it, and the bytes are unchanged', () => {
  for (const text of ['{ "ignore": [', '', '   ', 'null', '[]', '"growth"', '{ "maturity": ["growth"] }', '{ "maturity": null }']) {
    const root = workspace({ ...F.minimalTs.tree, '.guardianrc': text });
    for (const args of [['maturity', 'set', 'growth'], ['maturity', 'auto']]) {
      const r = run(root, ...args);
      assert.notEqual(r.status, 0, `${JSON.stringify(text)} ${args.join(' ')}`);
      assert.equal(read(root), text, 'the original file is preserved exactly');
    }
    assert.deepEqual(leftovers(root), []);
  }
  const root = workspace({ ...F.minimalTs.tree, '.guardianrc': '{ "ignore": [' });
  const shown = run(root, 'maturity', '--json');
  assert.equal(shown.status, 1, 'a broken file is reported through the exit code');
  const data = JSON.parse(shown.stdout);
  assert.equal(data.mode, 'auto', 'automatic classification is the safe fallback');
  assert.ok(data.configProblems.length > 0);
});

test('other .guardianrc errors do not let an override take effect silently, and fixing them restores it', () => {
  const root = workspace({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'bootstrap' } }) });
  assert.equal(JSON.parse(run(root, 'maturity', '--json').stdout).mode, 'override');
  fs.writeFileSync(rc(root), JSON.stringify({ maturity: { profile: 'bootstrap' }, rules: { 'no-such-rule': 'high' } }));
  const broken = run(root, 'maturity', '--json');
  assert.equal(broken.status, 1);
  const brokenData = JSON.parse(broken.stdout);
  assert.equal(brokenData.mode, 'auto', 'an unreadable configuration never hands out a weaker profile');
  assert.match(brokenData.configProblems.join(' '), /Invalid \.guardianrc[\s\S]*no-such-rule/);
  assert.match(run(root, 'maturity').stderr, /Invalid \.guardianrc/, 'the readable form reports the same problem on stderr');
  fs.writeFileSync(rc(root), JSON.stringify({ maturity: { profile: 'bootstrap' } }));
  assert.equal(JSON.parse(run(root, 'maturity', '--json').stdout).mode, 'override');
});

test('configuration changes while an override is active: unrelated edits keep it, other surfaces keep honouring it', async () => {
  const root = workspace({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'growth' } }) });
  for (const edit of [{ ignore: ['docs/'] }, { rules: { 'orphan-file': 'low' } }, { maxFiles: 999 }]) {
    fs.writeFileSync(rc(root), JSON.stringify({ maturity: { profile: 'growth' }, ...edit }));
    const scan = JSON.parse(run(root, 'scan', '--json').stdout).maturity;
    assert.equal(scan.profile, 'growth', JSON.stringify(edit));
    assert.equal(scan.mode, 'override');
  }
  // Layers are maturity settings too: configuring them next to the override does not clear it.
  fs.writeFileSync(rc(root), JSON.stringify({ maturity: { profile: 'growth', layers: [{ name: 'ui', paths: ['src/routes/**'] }, { name: 'core', paths: ['src/models/**'] }] } }));
  const shown = JSON.parse(run(root, 'maturity', '--json').stdout);
  assert.equal(shown.mode, 'override');
  assert.deepEqual(shown.configProblems, []);
});

test('a stale override is visible, not expired: the workspace outgrew it, the override stays in force, and a warning says what detection would choose', () => {
  const root = workspace({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'bootstrap' } }) });
  const scan = JSON.parse(run(root, 'scan', '--json').stdout).maturity;
  assert.equal(scan.profile, 'bootstrap', 'the override is not removed because it no longer matches');
  assert.equal(scan.detected, 'established');
  assert.match(scan.warnings.join(' '), /bootstrap, but the evidence reads as established/);
  const human = run(root, 'scan').stdout;
  assert.match(human, /^! maturity\.profile is bootstrap, but the evidence reads as established/m);
  // The reverse case: an override that claims more than the evidence supports.
  const young = workspace({ ...F.minimalTs.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'established' } }) });
  const warnings = JSON.parse(run(young, 'scan', '--json').stdout).maturity.warnings.join(' ');
  assert.match(warnings, /established, but the evidence reads as bootstrap/);
});

test('an override that agrees with detection raises no warning', () => {
  const root = workspace({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'established' } }) });
  const scan = JSON.parse(run(root, 'scan', '--json').stdout).maturity;
  assert.deepEqual(scan.warnings, []);
  assert.equal(scan.mode, 'override');
});

test('persistence failure: a failing rename leaves the original byte-identical and removes the temporary file', () => {
  const original = '{\n  "ignore": ["dist/"]\n}\n';
  const root = workspace({ '.guardianrc': original });
  const plan = planMaturitySetting(root, 'established');
  const tempFile = path.join(root, `.guardianrc.tmp-${process.pid}`);
  const configFile = path.join(root, '.guardianrc');
  const originalRename = fs.renameSync;

  const rename = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === tempFile && String(to) === configFile) {
      throw Object.assign(new Error('simulated disk failure'), { code: 'EIO' });
    }

    return originalRename.call(fs, from, to);
  });
  try {
    assert.throws(() => writeMaturitySetting(root, plan), /simulated disk failure/);
  } finally {
    rename.mock.restore();
  }
  assert.equal(read(root), original);
  assert.deepEqual(leftovers(root), [], 'the half-written copy was cleaned up');
  assert.equal(loadConfig(root).maturity.profile, 'auto', 'and the configuration still loads as before');
});

test('persistence failure: a temporary file that is already there is never overwritten, and the original is untouched', () => {
  const original = '{ "ignore": [] }\n';
  const root = workspace({ '.guardianrc': original });
  const tmp = path.join(root, `.guardianrc.tmp-${process.pid}`);
  fs.writeFileSync(tmp, 'someone else');
  assert.throws(() => writeMaturitySetting(root, planMaturitySetting(root, 'growth')), /already exists/);
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'someone else');
  assert.equal(read(root), original);
});

test('persistence failure: a configuration created by someone else while the plan was made is not overwritten', () => {
  const root = workspace({});
  const plan = planMaturitySetting(root, 'growth');
  assert.equal(plan.created, true);
  fs.writeFileSync(rc(root), '{ "ignore": ["theirs/"] }');
  assert.throws(() => writeMaturitySetting(root, plan), /appeared while it was being created/);
  assert.equal(read(root), '{ "ignore": ["theirs/"] }');
});

test('a dry run writes nothing, creates nothing, and says what it would do', () => {
  const root = workspace({ ...F.minimalTs.tree });
  const dry = run(root, 'maturity', 'set', 'growth', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry run: would create \.guardianrc/);
  assert.equal(fs.existsSync(rc(root)), false);
  assert.deepEqual(leftovers(root), []);
});

test('a directory in the place of the configuration is refused and left alone', () => {
  const root = workspace({ ...F.minimalTs.tree });
  fs.mkdirSync(rc(root));
  const r = run(root, 'maturity', 'set', 'growth');
  assert.notEqual(r.status, 0);
  assert.ok(fs.statSync(rc(root)).isDirectory());
});

test('changing the override inside a commit: lowering is reported as a weakened policy, raising or clearing it is not', async () => {
  const withProfile = (profile: string): Record<string, string> => ({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile } }) });
  const downgrades = async (base: Record<string, string>, next: string): Promise<string[]> => {
    const root = repo(base);
    stage(root, '.guardianrc', next);
    const { validation } = await validateStaged(context(root), { maturity: true });
    return validation.configDowngrades.map((d) => d.kind);
  };
  assert.ok((await downgrades(withProfile('established'), JSON.stringify({ maturity: { profile: 'bootstrap' } }))).includes('maturity-lowered'), 'established to bootstrap');
  assert.ok((await downgrades(withProfile('established'), JSON.stringify({ maturity: { profile: 'growth' } }))).includes('maturity-lowered'), 'established to growth');
  assert.ok((await downgrades(F.modular.tree, JSON.stringify({ maturity: { profile: 'bootstrap' } }))).includes('maturity-lowered'), 'auto (established by evidence) to bootstrap');
  assert.ok(!(await downgrades(withProfile('growth'), JSON.stringify({ maturity: { profile: 'established' } }))).includes('maturity-lowered'), 'raising is not a weakening');
  assert.ok(!(await downgrades(withProfile('bootstrap'), JSON.stringify({ maturity: { profile: 'auto' } }))).includes('maturity-lowered'), 'clearing a low override moves toward the evidence');
  assert.ok(!(await downgrades(withProfile('growth'), JSON.stringify({ maturity: { profile: 'growth' }, ignore: ['docs/'] }))).includes('maturity-lowered'), 'an unrelated edit does not touch the profile');
});

test('while the profile is lowered in a staged change, the BASE profile still judges that same commit', async () => {
  const root = repo(F.modular.tree);
  stage(root, '.guardianrc', JSON.stringify({ maturity: { profile: 'bootstrap' } }));
  stage(root, 'src/models/audit.ts', "import { users } from '../routes';\nexport function audit() {\n  return users();\n}\n");
  const { validation } = await validateStaged(context(root), { maturity: true });
  assert.equal(validation.maturity?.profile, 'established');
  assert.equal(validation.maturity?.mode, 'auto');
  assert.ok(validation.configDowngrades.some((d) => d.kind === 'maturity-lowered'));
  assert.ok(validation.introduced.some((f) => ['layer-violation', 'module-cycle', 'boundary-bypass'].includes(f.rule)), 'the architectural check was not switched off by the same commit');
});
