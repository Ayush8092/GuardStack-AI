import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error the script is plain JavaScript without declarations
import { REQUIRED, REQUIRED_LOCK_OWNER, REQUIRED_PROCESS_AND_ACL, REQUIRED_WINDOWS_ACL_FALLBACK, REQUIRED_WINDOWS_ACL_INHERITANCE, REQUIRED_WINDOWS_ACL_POSITIVE, REQUIRED_WINDOWS_ACL_REPARSE, REQUIRED_WINDOWS_LINKS } from '../scripts/assert-windows-evidence.mjs';

// Pins the shape of .github/workflows/ci.yml that the release evidence depends on. This reads the file as text; it does not run GitHub
// Actions, so it proves the workflow is configured to produce the evidence, not that any run on Windows or macOS has happened.

const ci = fs.readFileSync('.github/workflows/ci.yml', 'utf8');

// The test files that hold the Windows link, junction, removal-race and tunneling tests the gate requires (REQUIRED_WINDOWS_LINKS).
const WINDOWS_LINK_FILES = [
  'test/state-dir-junction.test.ts',
  'test/integrations-state-dir-link.test.ts',
  'test/integrations-log-read-retry.test.ts',
  'test/safe-file-remove-windows-native.test.ts',
  'test/safe-file-windows-identity.test.ts',
];

// The test file with the ACL and reparse-point tests the gate requires (REQUIRED_WINDOWS_ACL_REPARSE).
const ACL_REPARSE_FILE = 'test/windows-acl-reparse.test.ts';
// The test file with the positive ACL test the gate requires (REQUIRED_WINDOWS_ACL_POSITIVE); it also holds tests that are not required.
const ACL_POSITIVE_FILE = 'test/integration-audit.test.ts';
// The test file with the SQLite cache ACL fallback test the gate requires (REQUIRED_WINDOWS_ACL_FALLBACK).
const ACL_FALLBACK_FILE = 'test/cache-state-dir-windows-acl.test.ts';
// The test file with the ACL inheritance test the gate requires (REQUIRED_WINDOWS_ACL_INHERITANCE): the D: -> D:AI normalization of a restored directory.
const ACL_INHERITANCE_FILE = 'test/windows-acl-inheritance.test.ts';
const ACL_ICACLS_HELPERS = 'test/windows-icacls.ts'; // the real-icacls helpers shared by the Windows ACL tests (restrict, restore, restoreAndVerify)

// Every file the Windows evidence step runs, in the order of the step. The gate, the step and the test sources must agree on this list.
const EVIDENCE_FILES = ['test/process-safety-windows.test.ts', 'test/cache-key-windows.test.ts', 'test/lock-owner-bounded-read.test.ts', ...WINDOWS_LINK_FILES, ACL_REPARSE_FILE, ACL_POSITIVE_FILE, ACL_FALLBACK_FILE, ACL_INHERITANCE_FILE];

// The number of required tests, derived from the groups the gate exports, so one list cannot grow without the totals following.
const GROUPS = [REQUIRED_PROCESS_AND_ACL, REQUIRED_LOCK_OWNER, REQUIRED_WINDOWS_LINKS, REQUIRED_WINDOWS_ACL_REPARSE, REQUIRED_WINDOWS_ACL_POSITIVE, REQUIRED_WINDOWS_ACL_FALLBACK, REQUIRED_WINDOWS_ACL_INHERITANCE] as string[][];
const TOTAL = GROUPS.reduce((sum, group) => sum + group.length, 0);

function evidenceStep(): string {
  const start = ci.indexOf('- name: Windows evidence');
  assert.ok(start >= 0, 'the step exists');
  const next = ci.indexOf('\n      - name:', start + 10);
  return ci.slice(start, next < 0 ? undefined : next);
}

test('the matrix is the six jobs: three operating systems times Node 22 and 24, none stopping the others', () => {
  assert.match(ci, /os:\s*\[ubuntu-latest,\s*macos-latest,\s*windows-latest\]/);
  assert.match(ci, /node:\s*\[22,\s*24\]/);
  assert.match(ci, /fail-fast:\s*false/);
});

test('every job installs, type-checks, builds, runs the suite and the pack smoke test', () => {
  for (const step of ['npm ci --ignore-scripts', 'npm run typecheck', 'npm run build', 'npm test', 'node scripts/pack-smoke.mjs']) assert.ok(ci.includes(step), step);
});

test('the Windows evidence step runs every evidence test file (all 12, the SQLite cache ACL fallback and ACL inheritance test files included) with the TAP reporter and GUARDSTACK_WINDOWS_SLOW=1 and then the gate, only on Windows, and cannot be ignored', () => {
  const step = evidenceStep();
  assert.match(step, /if:\s*runner\.os == 'Windows'/);
  assert.match(step, /test\/process-safety-windows\.test\.ts/);
  assert.match(step, /test\/cache-key-windows\.test\.ts/);
  assert.match(step, /test\/lock-owner-bounded-read\.test\.ts/);
  assert.equal(EVIDENCE_FILES.length, 12, 'the evidence step runs 12 test files');
  assert.match(step, /test\/windows-acl-inheritance\.test\.ts/);
  for (const file of EVIDENCE_FILES) assert.ok(step.includes(file), `the evidence step must run ${file}`);
  assert.match(step, /GUARDSTACK_WINDOWS_SLOW=1/, 'the NTFS tunneling test is slow and skipped unless this is set; the evidence step sets it');
  // the variable must be set on the very command that runs the tests (it is not an environment of another command), the gate must run after it on the TAP file
  assert.match(step, /GUARDSTACK_WINDOWS_SLOW=1 node --import tsx --test --test-reporter=tap /, 'GUARDSTACK_WINDOWS_SLOW=1 prefixes the test command itself');
  assert.ok(step.indexOf('assert-windows-evidence.mjs') > step.indexOf('--test-reporter=tap'), 'the gate runs after the tests');
  assert.match(step, /--test-reporter=tap/);
  assert.match(step, /node scripts\/assert-windows-evidence\.mjs/);
  assert.doesNotMatch(step, /continue-on-error/);
  assert.doesNotMatch(step, /--allow-non-windows/);
  assert.doesNotMatch(ci, /continue-on-error:\s*true/);
});

test('the files the evidence step runs are exactly the files the gate and these tests know, each exists, and each is listed once', () => {
  const command = /node --import tsx --test --test-reporter=tap ([^>]+)>/.exec(evidenceStep())?.[1];
  assert.ok(command, 'the test command of the evidence step was found');
  const listed = (command as string).trim().split(/\s+/);
  assert.deepEqual([...listed].sort(), [...EVIDENCE_FILES].sort(), 'the step runs the same files as EVIDENCE_FILES, no more, no fewer');
  assert.equal(new Set(listed).size, listed.length, 'no file is listed twice');
  for (const file of listed) assert.ok(fs.existsSync(file), `${file} does not exist`);
  const gate = fs.readFileSync('scripts/assert-windows-evidence.mjs', 'utf8');
  assert.ok(gate.includes('<the files listed in the Windows evidence step of .github/workflows/ci.yml>'), 'the usage comment of the gate points at the step, not at a copy of the list');
});

test('required test names survive the TAP reporter unchanged: none contains a backslash or a # (the reporter escapes both), none is listed twice', () => {
  const all = REQUIRED as string[];
  assert.equal(new Set(all).size, all.length, 'no name is listed twice, in one group or across groups');
  for (const name of all) assert.doesNotMatch(name, /[\\#]/, `the reporter would print this name differently from the source: ${name}`);
});

// The Windows-only tests of the two files: the literal `test('name', { skip: windows|real })` ones, and the ones a loop generates from a
// template literal (`for (const mode of [...] as const) { test(`when taskkill is ${mode}, ...`, ...) }`), expanded for each mode.
function windowsOnlyTests(): string[] {
  const literal = /^test\(('(?:[^'\\]|\\.)*'),\s*\{\s*skip:\s*(?:windows|real)\s*\}/gm;
  const looped = /for \(const (\w+) of \[([^\]]+)\] as const\)\s*\{\s*test\(`([^`]+)`,\s*\{\s*skip:\s*(?:windows|real)\s*\}/g;
  const found: string[] = [];
  for (const file of ['test/process-safety-windows.test.ts', 'test/cache-key-windows.test.ts']) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(literal)) found.push((match[1] as string).slice(1, -1).replace(/\\'/g, "'"));
    for (const match of source.matchAll(looped)) {
      for (const value of (match[2] as string).matchAll(/'([^']+)'/g)) found.push((match[3] as string).replace('${' + match[1] + '}', value[1] as string));
    }
  }
  return found;
}

test('the gate requires every Windows-only test of the two files, generated names included, and nothing else (the lock-owner tests are required in addition)', () => {
  const required = new Set(REQUIRED_PROCESS_AND_ACL as string[]);
  const found = windowsOnlyTests();
  assert.equal(found.length, 18, `found ${found.length} Windows-only tests by pattern: ${found.join(' | ')}`);
  assert.equal(new Set(found).size, found.length, 'no Windows-only test name is duplicated');
  for (const name of found) assert.ok(required.has(name), `a Windows-only test is not required by the gate: ${name}`);
  for (const name of required) assert.ok(found.includes(name), `the gate requires a test that is not Windows-only in the sources: ${name}`);
  assert.equal(required.size, 18);
  for (const mode of ['missing', 'hung', 'failing']) assert.ok(found.includes(`when taskkill is ${mode}, cancelling still ends the launcher and releases the caller`), mode);
});

test('the step keeps the name prefix the publish gate looks for, and the publish gate still needs the Windows job and its evidence step', () => {
  const name = /- name: (Windows evidence[^\n]*)/.exec(ci)?.[1];
  assert.ok(name, 'the step exists');
  assert.match(name as string, /^Windows evidence\b/, 'scripts/assert-ci-success.mjs finds the step with /^Windows evidence\\b/');
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.ok(gate.includes('export const WINDOWS_STEP = /^Windows evidence\\b/;'));
  const publish = fs.readFileSync('.github/workflows/publish.yml', 'utf8');
  assert.match(publish, /needs:\s*verify-ci/);
  assert.match(publish, /node scripts\/assert-ci-success\.mjs/);
});

test('every Windows link, junction, removal-race and tunneling test the gate requires exists in the sources and is not skipped by platform', () => {
  assert.equal((REQUIRED as string[]).length, TOTAL);
  assert.deepEqual((REQUIRED as string[]).slice(20, 20 + (REQUIRED_WINDOWS_LINKS as string[]).length), REQUIRED_WINDOWS_LINKS);
  const sources = WINDOWS_LINK_FILES.map((file) => fs.readFileSync(file, 'utf8'));
  const dirLink = fs.readFileSync('test/integrations-state-dir-link.test.ts', 'utf8');
  for (const name of REQUIRED_WINDOWS_LINKS as string[]) {
    // the integrations tests are generated once per kind of link and named "<kind>: <name>"; the others carry their full name
    const base = name.startsWith('junction: ') && dirLink.includes(`t('${name.slice('junction: '.length)}'`) ? name.slice('junction: '.length) : name;
    const quoted = [`test('${base}'`, `t('${base}'`, `test('${name}'`];
    assert.ok(sources.some((source) => quoted.some((q) => source.includes(q))), `no test is named: ${name}`);
  }
  for (const file of WINDOWS_LINK_FILES) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /skip:[^\n]*process\.platform === 'win32' \?/, `${file} skips tests by platform instead of by capability`);
  }
});

test('the lock-owner tests the gate requires exist in the test file, are not skipped on Windows, and are required in addition to the 18', () => {
  const source = fs.readFileSync('test/lock-owner-bounded-read.test.ts', 'utf8');
  assert.equal((REQUIRED as string[]).length, TOTAL);
  assert.deepEqual((REQUIRED as string[]).slice(0, 18), REQUIRED_PROCESS_AND_ACL);
  assert.deepEqual((REQUIRED as string[]).slice(18, 20), REQUIRED_LOCK_OWNER);
  for (const name of REQUIRED_LOCK_OWNER as string[]) {
    assert.ok(source.includes(`test('${name}'`), `no test is named: ${name}`);
  }
  assert.doesNotMatch(source, /skip:[^\n]*win32/, 'no lock-owner test is skipped on Windows by platform');
});

test('the ACL and reparse-point tests the gate requires exist in their file: one runs everywhere, the two that use the real Windows ACL tools are skipped only off Windows', () => {
  const source = fs.readFileSync(ACL_REPARSE_FILE, 'utf8');
  const names = REQUIRED_WINDOWS_ACL_REPARSE as string[];
  assert.equal(names.length, 3);
  assert.equal(names.filter((name) => name.startsWith('real Windows: ')).length, 2);
  for (const name of names) assert.ok(source.includes(`test('${name}'`), `no test is named: ${name}`);
  // exactly three tests, so a fourth one cannot be added without the gate (and this test) being told
  assert.equal([...source.matchAll(/^test\(/gm)].length, names.length, 'every test of the file is required by the gate');
  // the two real-ACL tests skip by `real`, which is false on Windows; the junction test has no skip at all
  assert.match(source, /const real = process\.platform === 'win32' \? false : /);
  assert.equal([...source.matchAll(/\{ skip: real \}/g)].length, 2);
  assert.doesNotMatch(source, /skip:(?!\s*real\b)/, 'no other skip condition');
});

test('the positive ACL test the gate requires exists in integration-audit.test.ts, is skipped only off Windows, and keeps its POSIX counterpart', () => {
  const source = fs.readFileSync(ACL_POSITIVE_FILE, 'utf8');
  const names = REQUIRED_WINDOWS_ACL_POSITIVE as string[];
  assert.equal(names.length, 1);
  const name = names[0];
  assert.ok(name.startsWith('real Windows: '));
  const at = source.indexOf(`test('${name}'`);
  assert.ok(at >= 0, `no test is named: ${name}`);
  assert.equal(source.split(`test('${name}'`).length - 1, 1, 'the name is used by exactly one test');
  // skipped by `real` (false on Windows) and by nothing else; the POSIX test beside it still exists and still skips on Windows
  assert.match(source, /const real = process\.platform === 'win32' \? false : /);
  assert.match(source.slice(at, at + name.length + 40), /\{ skip: real \}/);
  assert.ok(source.includes("test('a key directory next to the workspace is accepted (the check is not over-broad)', { skip: process.platform === 'win32'"), 'the POSIX test is unchanged');
  // the real check, not a stub: the test must call checkWindowsAcls and must not pass an acl option to loadMachineKey
  const body = source.slice(at);
  assert.ok(body.includes('checkWindowsAcls('), 'it calls the production ACL check');
  assert.doesNotMatch(body, /loadMachineKey\([^)]*acl\s*:/, 'and does not stub it');
});

test('the SQLite cache ACL fallback test the gate requires exists in its own file, is the only test there, and is skipped only off Windows', () => {
  const source = fs.readFileSync(ACL_FALLBACK_FILE, 'utf8');
  const names = REQUIRED_WINDOWS_ACL_FALLBACK as string[];
  assert.equal(names.length, 1);
  const name = names[0];
  assert.ok(name.startsWith('real Windows: '));
  assert.equal(source.split(`test('${name}'`).length - 1, 1, 'the name is used by exactly one test');
  assert.equal([...source.matchAll(/^test\(/gm)].length, 1, 'every test of the file is required by the gate');
  assert.match(source, /const real = process\.platform === 'win32' \? false : /);
  assert.ok(source.includes(`test('${name}', { skip: real }`), 'skipped by `real` (false on Windows) and by nothing else');
  assert.doesNotMatch(source, /skip:(?!\s*real\b)/, 'no other skip condition');
  // a real restriction and the production openDb, not stubs; and the ACL is put back, including when the test fails
  const helpers = fs.readFileSync(ACL_ICACLS_HELPERS, 'utf8');
  assert.ok(helpers.includes("execFileSync('icacls.exe'") && source.includes('openDb(root)'), 'it uses the real icacls.exe (through the shared helpers) and the production openDb()');
  assert.doesNotMatch(source + helpers, /mock\.method|mock\.fn/, 'no mocked permission checks');
  assert.match(source, /finally \{[\s\S]*restoreAndVerify\(guardian, sid, originalSddl\)/, 'the finally block restores the ACL again and verifies it');
});


test('the SQLite cache ACL fallback test file is run exactly once by the Windows evidence step, with the slow variable, on Windows only, and the whole evidence is 46 tests', () => {
  const step = evidenceStep();
  assert.equal(step.split(ACL_FALLBACK_FILE).length - 1, 1, `${ACL_FALLBACK_FILE} appears exactly once in the evidence step`);
  assert.equal(ci.split(ACL_FALLBACK_FILE).length - 1, 2, 'in ci.yml it appears only in the evidence step: once in its comment and once in its command');
  const command = /(GUARDSTACK_WINDOWS_SLOW=1 node --import tsx --test --test-reporter=tap [^>]+)>/.exec(step)?.[1];
  assert.ok(command, 'the test command of the evidence step was found');
  assert.ok((command as string).split(/\s+/).includes(ACL_FALLBACK_FILE), 'the file is an argument of the command that has GUARDSTACK_WINDOWS_SLOW=1 and the TAP reporter');
  assert.match(step, /if:\s*runner\.os == 'Windows'/);
  // 46 everywhere: the groups, the gate, and the arithmetic of the groups
  assert.equal(TOTAL, 46);
  assert.equal((REQUIRED as string[]).length, 46);
  assert.deepEqual(GROUPS.map((group) => group.length), [18, 2, 20, 3, 1, 1, 1]);
  assert.deepEqual((REQUIRED as string[]).slice(-2), [...(REQUIRED_WINDOWS_ACL_FALLBACK as string[]), ...(REQUIRED_WINDOWS_ACL_INHERITANCE as string[])], 'the fallback test and then the inheritance test are the last two groups of the gate');
  assert.equal((REQUIRED as string[]).filter((name) => name === (REQUIRED_WINDOWS_ACL_FALLBACK as string[])[0]).length, 1, 'and is required exactly once');
});

test('the gate script exports the SQLite cache ACL fallback group as part of REQUIRED, and the Windows identity audit states the 46-test gate', () => {
  const gate = fs.readFileSync('scripts/assert-windows-evidence.mjs', 'utf8');
  assert.ok(gate.includes('export const REQUIRED_WINDOWS_ACL_FALLBACK = ['), 'the group is exported');
  assert.ok(gate.includes('...REQUIRED_WINDOWS_ACL_POSITIVE, ...REQUIRED_WINDOWS_ACL_FALLBACK, ...REQUIRED_WINDOWS_ACL_INHERITANCE]'), 'and is part of REQUIRED, followed by the inheritance group');
  const audit = fs.readFileSync('docs/WINDOWS-IDENTITY-AUDIT.md', 'utf8');
  assert.match(audit, /requires 46 tests/, 'the Windows identity audit states the 46-test gate');
  assert.ok(gate.includes('export const REQUIRED_WINDOWS_ACL_INHERITANCE = ['), 'the inheritance group is exported');
  assert.ok(gate.includes('...REQUIRED_WINDOWS_ACL_FALLBACK, ...REQUIRED_WINDOWS_ACL_INHERITANCE]'), 'and is part of REQUIRED, after the fallback group');
});

test('the ACL fallback test is not described as outside the evidence gate anywhere in the two Windows ACL test files', () => {
  for (const file of [ACL_FALLBACK_FILE, ACL_POSITIVE_FILE, ACL_INHERITANCE_FILE]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /not part of the windows evidence gate/i, `${file} still says it is not part of the gate`);
    assert.match(source, /REQUIRED by the Windows evidence gate/, `${file} says it is required by the gate`);
  }
});

test('the ACL fallback test keeps the restore guarantees: it reads the original DACL first, compares with the shared SDDL rules, restores in finally, and names a complete recovery command', () => {
  const source = fs.readFileSync(ACL_FALLBACK_FILE, 'utf8');
  assert.ok(source.includes("from './acl-sddl.js'"), 'it uses the SDDL rules that test/acl-sddl.test.ts checks');
  assert.ok(source.includes('restoreProblems(originalSddl, restoredSddl as string)'), 'the restored DACL is compared with the original one');
  assert.ok(source.includes('addedDenyFor(originalSddl, deniedSddl, sid)'), 'the restriction must add a deny entry that the original did not have');
  assert.doesNotMatch(source, /assert\.ok\(!after\.some\(isDeny\)/, 'no unconditional "no deny entry" assertion contradicts an original that had a deny entry');
  assert.ok(source.indexOf('[originalSddl] = readSddls([guardian])') < source.indexOf('restrict(guardian, sid)'), 'the original DACL is read before it is changed');
  assert.match(source, /restricted = true;[^\n]*\n\s*restrict\(guardian, sid\)/, 'the flag that makes the finally block restore is set before the restriction');
  // the restore counts as done only after the restored DACL has been read and verified: the flag is cleared AFTER the comparison, never right after restore()
  const restored = source.indexOf('restore(guardian, sid);');
  const readBack = source.indexOf('const [restoredSddl] = readSddls([guardian])', restored);
  const compared = source.indexOf('restoreProblems(originalSddl, restoredSddl as string)', readBack);
  const cleared = source.indexOf('restricted = false;', compared);
  assert.ok(restored > 0 && readBack > restored && compared > readBack && cleared > compared, 'restore, then read the restored SDDL, then compare it with the original, and only then clear the flag');
  assert.equal([...source.matchAll(/^\s+restricted = false;/gm)].length, 1, 'the flag is cleared in exactly one place (the declaration is not a clearing)');
  assert.ok(source.includes("fs.writeFileSync(probe, 'x')") && source.includes('fs.rmSync(probe)'), 'a file is created, read and deleted in the restored directory');
  assert.ok(source.includes("path.join(guardian, 'cache.db')") && source.includes('inheritanceProblems(controlDbSddl as string, childSddl as string)'), 'a new cache.db inherits the entries AND the DACL protection of the one in the untouched sibling');
  assert.ok(source.includes('inheritanceProblems(controlDirSddl as string, restoredSddl as string)'), 'the restored directory is compared with the untouched sibling, entries and protection');
  // the retry-and-verify and the complete repair command
  const helpers = fs.readFileSync(ACL_ICACLS_HELPERS, 'utf8');
  assert.ok(helpers.includes('restoreProblems(originalSddl, restored as string)') && helpers.includes('readSddls([dir])'), 'restoreAndVerify reads the ACL back and compares it with the original');
  assert.match(helpers, /attempt <= attempts/, 'restoreAndVerify retries');
  assert.ok(source.includes('restoreFailureReport(guardian, sid, failed)'), 'a failed restore reports the repair command together with the failure');
  const acl = fs.readFileSync('test/acl-sddl.ts', 'utf8');
  assert.ok(acl.includes('/remove:d *${sid} /remove:g *S-1-5-18 /remove:g *S-1-5-32-544'), 'the recovery command undoes the deny entry and both grants');
  assert.ok(acl.includes('Repair it from an elevated prompt: ${repairCommand(dir, sid)}'), 'a failed restore reports the recovery command');
});

test('the ACL inheritance test the gate requires exists in its own file, is the only test there, is skipped only off Windows, and keeps its real-icacls and restore guarantees', () => {
  const source = fs.readFileSync(ACL_INHERITANCE_FILE, 'utf8');
  const names = REQUIRED_WINDOWS_ACL_INHERITANCE as string[];
  assert.equal(names.length, 1);
  const name = names[0];
  assert.ok(name.startsWith('real Windows: '));
  assert.equal(source.split(`test('${name}'`).length - 1, 1, 'the name is used by exactly one test');
  assert.equal([...source.matchAll(/^test\(/gm)].length, 1, 'every test of the file is required by the gate');
  assert.match(source, /const real = process\.platform === 'win32' \? false : /);
  assert.ok(source.includes(`test('${name}', { skip: real }`), 'skipped by `real` (false on Windows) and by nothing else');
  assert.doesNotMatch(source, /skip:(?!\s*real\b)/, 'no other skip condition');
  const helpers = fs.readFileSync(ACL_ICACLS_HELPERS, 'utf8');
  assert.ok(helpers.includes("execFileSync('icacls.exe'"), 'it uses the real icacls.exe through the shared helpers');
  assert.doesNotMatch(source + helpers, /mock\.method|mock\.fn/, 'no mocked permission checks');
  assert.match(source, /finally \{[\s\S]*restoreAndVerify\(touched\.dir, sid, originalSddl\)/, 'the finally block restores the ACL again and verifies it');
  assert.doesNotMatch(source, /NOT part of the \d+-test Windows evidence gate/i, 'it no longer says it is outside the gate');
  assert.doesNotMatch(source, /not yet run on Windows: run it with/, 'the stale outside-the-gate sentence is gone');
});

test('the ACL inheritance test file is run exactly once by the Windows evidence step, with the slow variable and the TAP reporter, on Windows only, and is the last file of the command', () => {
  const step = evidenceStep();
  assert.equal(step.split(ACL_INHERITANCE_FILE).length - 1, 1, `${ACL_INHERITANCE_FILE} appears exactly once in the evidence step`);
  assert.equal(ci.split(ACL_INHERITANCE_FILE).length - 1, 2, 'in ci.yml it appears only for the evidence step: once in its comment and once in its command');
  const command = /(GUARDSTACK_WINDOWS_SLOW=1 node --import tsx --test --test-reporter=tap [^>]+)>/.exec(step)?.[1];
  assert.ok(command, 'the test command of the evidence step was found');
  const files = (command as string).trim().split(/\s+/);
  assert.equal(files.filter((f) => f === ACL_INHERITANCE_FILE).length, 1, 'exactly one argument names the file');
  assert.equal(files[files.length - 1], ACL_INHERITANCE_FILE, 'it is the last file of the command');
  assert.match(step, /if:\s*runner\.os == 'Windows'/);
  assert.ok(step.indexOf(ACL_INHERITANCE_FILE) < step.indexOf('assert-windows-evidence.mjs'), 'the gate runs after the test');
  assert.doesNotMatch(step, /continue-on-error/);
});

test('the documentation states the 46-test gate and no longer states 45 as the current gate', () => {
  for (const file of ['README.md', 'docs/WINDOWS-IDENTITY-AUDIT.md']) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /\b46\b/, `${file} mentions the 46-test gate`);
    assert.doesNotMatch(text, /requires \*{0,2}45\*{0,2} (named )?tests/, `${file} does not say the gate requires 45 tests`);
  }
});
