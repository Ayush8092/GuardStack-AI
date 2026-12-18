import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error the script is plain JavaScript without declarations
import { REQUIRED, REQUIRED_LOCK_OWNER, REQUIRED_PROCESS_AND_ACL, REQUIRED_WINDOWS_ACL_FALLBACK, REQUIRED_WINDOWS_ACL_INHERITANCE, REQUIRED_WINDOWS_ACL_POSITIVE, REQUIRED_WINDOWS_ACL_REPARSE, REQUIRED_WINDOWS_LINKS, evidenceProblems, parseTap } from '../scripts/assert-windows-evidence.mjs';

// The gate that stops a skipped Windows test from counting as Windows evidence. It runs on every platform, on sample TAP text.

const tap = (lines: string[]): string => `TAP version 13\n${lines.join('\n')}\n1..${lines.length}\n`;
const allOk = (): string[] => (REQUIRED as string[]).map((name, i) => `ok ${i + 1} - ${name}`);

test('the gate requires 46 tests: the 18 process-tree and ACL tests (12 process-tree incl. client-pipe shutdown and taskkill missing, hung and failing; 6 real Windows ACL), the 2 lock-owner link tests, and the 26 link, junction, removal-race, tunneling and ACL tests of the other groups', () => {
  const names = REQUIRED_PROCESS_AND_ACL as string[];
  assert.equal(names.length, 18);
  assert.equal(new Set(names).size, 18, 'no name is listed twice');
  assert.equal(names.filter((n) => n.startsWith('real Windows:')).length, 6);
  assert.equal(names.filter((n) => !n.startsWith('real Windows:')).length, 12);
  for (const mode of ['missing', 'hung', 'failing']) assert.ok(names.includes(`when taskkill is ${mode}, cancelling still ends the launcher and releases the caller`), mode);
  assert.ok(names.includes('the client closing the pipe stops the server and the git process tree it was waiting on'));
  assert.deepEqual(REQUIRED_LOCK_OWNER, [
    'a symbolic link as owner.json is not followed, on every platform including Windows',
    'a hard-linked owner record in a lock directory is "owner unknown"',
  ]);
  assert.deepEqual(REQUIRED, [...names, ...(REQUIRED_LOCK_OWNER as string[]), ...(REQUIRED_WINDOWS_LINKS as string[]), ...(REQUIRED_WINDOWS_ACL_REPARSE as string[]), ...(REQUIRED_WINDOWS_ACL_POSITIVE as string[]), ...(REQUIRED_WINDOWS_ACL_FALLBACK as string[]), ...(REQUIRED_WINDOWS_ACL_INHERITANCE as string[])]);
  assert.equal(new Set(REQUIRED as string[]).size, 20 + (REQUIRED_WINDOWS_LINKS as string[]).length + (REQUIRED_WINDOWS_ACL_REPARSE as string[]).length + (REQUIRED_WINDOWS_ACL_POSITIVE as string[]).length + (REQUIRED_WINDOWS_ACL_FALLBACK as string[]).length + (REQUIRED_WINDOWS_ACL_INHERITANCE as string[]).length);
  assert.equal((REQUIRED_WINDOWS_LINKS as string[]).length, 20, 'the Windows link, junction and removal-race tests');
  assert.equal((REQUIRED_WINDOWS_ACL_REPARSE as string[]).length, 3, 'the ACL and reparse-point tests of windows-acl-reparse.test.ts');
  assert.equal((REQUIRED_WINDOWS_ACL_POSITIVE as string[]).length, 1, 'the positive ACL test of integration-audit.test.ts');
  assert.equal((REQUIRED_WINDOWS_ACL_FALLBACK as string[]).length, 1, 'the SQLite cache ACL fallback test of cache-state-dir-windows-acl.test.ts');
  assert.equal((REQUIRED_WINDOWS_ACL_INHERITANCE as string[]).length, 1, 'the D: -> D:AI inheritance test of windows-acl-inheritance.test.ts');
  assert.equal((REQUIRED as string[]).length, 46, 'the whole gate: 18 process-tree and ACL, 2 lock-owner, 20 link/junction/removal-race/tunneling, 3 ACL/reparse, 1 positive ACL, 1 SQLite cache ACL fallback, 1 ACL inheritance');
});

test('the Windows link, junction, removal-race, tunneling and ACL/reparse tests are required: each is rejected when it was skipped (a machine that cannot create the link proves nothing)', () => {
  const names = [...(REQUIRED_WINDOWS_LINKS as string[]), ...(REQUIRED_WINDOWS_ACL_REPARSE as string[]), ...(REQUIRED_WINDOWS_ACL_POSITIVE as string[]), ...(REQUIRED_WINDOWS_ACL_FALLBACK as string[]), ...(REQUIRED_WINDOWS_ACL_INHERITANCE as string[])];
  assert.equal(new Set(names).size, names.length, 'no name is listed twice');
  assert.equal(names.filter((n) => n.startsWith('junction: ')).length, 15, 'six cache-directory and nine integrations junction tests');
  assert.ok(names.includes('win32: after the tunneling window the creation time moves on (16 s; GUARDSTACK_WINDOWS_SLOW=1)'));
  for (const name of names) {
    const skipped = allOk().map((l) => (l.endsWith(` - ${name}`) ? `${l} # SKIP cannot create the link here` : l));
    assert.deepEqual(evidenceProblems(tap(skipped)), [`was skipped: ${name}`]);
    assert.deepEqual(evidenceProblems(tap(allOk().filter((l) => !l.endsWith(` - ${name}`)))), [`did not run at all: ${name}`]);
    assert.deepEqual(evidenceProblems(tap(allOk().map((l) => (l.endsWith(` - ${name}`) ? `not ${l}` : l)))), [`failed: ${name}`]);
  }
});

test('every required test ran and passed: no problems', () => {
  assert.deepEqual(evidenceProblems(tap(allOk())), []);
});

test('a skipped required test is a problem, however it is worded', () => {
  const lines = allOk();
  lines[2] += ' # SKIP the process tree behaviour under test is specific to Windows';
  assert.deepEqual(evidenceProblems(tap(lines)), [`was skipped: ${(REQUIRED as string[])[2]}`]);
});

test('a TODO directive does not count as a pass either', () => {
  const lines = allOk();
  lines[0] += ' # TODO later';
  assert.equal(evidenceProblems(tap(lines)).length, 1);
});

test('the failing-taskkill test is required: a run without it is rejected', () => {
  const failing = 'when taskkill is failing, cancelling still ends the launcher and releases the caller';
  const without = allOk().filter((l) => !l.includes(failing));
  assert.equal(without.length, (REQUIRED as string[]).length - 1, 'one of the required results is gone');
  assert.deepEqual(evidenceProblems(tap(without)), [`did not run at all: ${failing}`]);
  assert.deepEqual(evidenceProblems(tap(allOk().map((l) => (l.includes(failing) ? `not ${l}` : l)))), [`failed: ${failing}`]);
  assert.deepEqual(evidenceProblems(tap(allOk().map((l) => (l.includes(failing) ? `${l} # SKIP not on this platform` : l)))), [`was skipped: ${failing}`]);
  assert.deepEqual(evidenceProblems(tap(allOk().map((l) => (l.includes(failing) ? `${l} # TODO later` : l)))), [`was skipped: ${failing}`]);
});

test('every required test is rejected when missing, failed, skipped or TODO', () => {
  for (const [i, name] of (REQUIRED as string[]).entries()) {
    const lines = allOk();
    assert.deepEqual(evidenceProblems(tap(lines.filter((_, j) => j !== i))), [`did not run at all: ${name}`]);
    assert.deepEqual(evidenceProblems(tap(lines.map((l, j) => (j === i ? `not ${l}` : l)))), [`failed: ${name}`]);
    assert.deepEqual(evidenceProblems(tap(lines.map((l, j) => (j === i ? `${l} # SKIP x` : l)))), [`was skipped: ${name}`]);
    assert.deepEqual(evidenceProblems(tap(lines.map((l, j) => (j === i ? `${l} # TODO x` : l)))), [`was skipped: ${name}`]);
  }
});

test('a required test that never appeared is a problem', () => {
  assert.deepEqual(evidenceProblems(tap(allOk().slice(1))), [`did not run at all: ${(REQUIRED as string[])[0]}`]);
});

test('a failing required test, and a failing test of the same files, are problems', () => {
  const lines = allOk();
  lines[4] = `not ok 5 - ${(REQUIRED as string[])[4]}`;
  lines.push('not ok 99 - some other test in those files');
  assert.deepEqual(evidenceProblems(tap(lines)), [`failed: ${(REQUIRED as string[])[4]}`, 'failed: some other test in those files']);
});

test('an empty or unrelated stream proves nothing', () => {
  assert.equal(evidenceProblems('').length, REQUIRED.length);
  assert.equal(evidenceProblems(tap(['ok 1 - something unrelated'])).length, REQUIRED.length);
});

test('a duplicated required test is a problem, even when both copies passed', () => {
  const lines = allOk();
  const name = (REQUIRED_LOCK_OWNER as string[])[0] as string;
  lines.push(`ok 99 - ${name}`);
  assert.deepEqual(evidenceProblems(tap(lines)), [`duplicated (2 results, one is required): ${name}`]);
  const nested = allOk();
  nested.push(`    ok 1 - ${(REQUIRED as string[])[0]}`);
  assert.deepEqual(evidenceProblems(tap(nested)), [`duplicated (2 results, one is required): ${(REQUIRED as string[])[0]}`]);
});

test('the lock-owner tests are found when NESTED (indented, inside a describe) and rejected when missing, skipped, TODO or failed', () => {
  const [symlink, hardlink] = REQUIRED_LOCK_OWNER as string[];
  const process = (REQUIRED_PROCESS_AND_ACL as string[]).map((n, i) => `ok ${i + 1} - ${n}`);
  const links = [...(REQUIRED_WINDOWS_LINKS as string[]), ...(REQUIRED_WINDOWS_ACL_REPARSE as string[]), ...(REQUIRED_WINDOWS_ACL_POSITIVE as string[]), ...(REQUIRED_WINDOWS_ACL_FALLBACK as string[]), ...(REQUIRED_WINDOWS_ACL_INHERITANCE as string[])].map((n, i) => `ok ${100 + i} - ${n}`);
  const nestedOk = ['# Subtest: readLockOwner reads only a small regular file', `    ok 5 - ${symlink}`, `    ok 8 - ${hardlink}`, 'ok 1 - readLockOwner reads only a small regular file'];
  assert.deepEqual(evidenceProblems(tap([...process, ...links, ...nestedOk])), []);
  assert.deepEqual(evidenceProblems(tap([...process, ...links, nestedOk[2] as string])), [`did not run at all: ${symlink}`]);
  assert.deepEqual(evidenceProblems(tap([...process, ...links, `    ok 5 - ${symlink} # SKIP this platform cannot create file links here`, nestedOk[2] as string])), [`was skipped: ${symlink}`]);
  assert.deepEqual(evidenceProblems(tap([...process, ...links, nestedOk[1] as string, `    ok 8 - ${hardlink} # SKIP this platform cannot create hard links here`])), [`was skipped: ${hardlink}`]);
  assert.deepEqual(evidenceProblems(tap([...process, ...links, `    not ok 5 - ${symlink}`, nestedOk[2] as string])), [`failed: ${symlink}`]);
});

test('a line inside a YAML diagnostic block is never a result, so an error message cannot fake or hide a required test', () => {
  const [symlink, hardlink] = REQUIRED_LOCK_OWNER as string[];
  const process = (REQUIRED_PROCESS_AND_ACL as string[]).map((n, i) => `ok ${i + 1} - ${n}`);
  const links = [...(REQUIRED_WINDOWS_LINKS as string[]), ...(REQUIRED_WINDOWS_ACL_REPARSE as string[]), ...(REQUIRED_WINDOWS_ACL_POSITIVE as string[]), ...(REQUIRED_WINDOWS_ACL_FALLBACK as string[]), ...(REQUIRED_WINDOWS_ACL_INHERITANCE as string[])].map((n, i) => `ok ${100 + i} - ${n}`);
  const faked = ['not ok 1 - some other test', '  ---', `  error: |-`, `    ok 5 - ${symlink}`, `    ok 8 - ${hardlink}`, '  ...'];
  assert.deepEqual(evidenceProblems(tap([...process, ...links, ...faked])), [`did not run at all: ${symlink}`, `did not run at all: ${hardlink}`, 'failed: some other test']);
});

test('the parser reads names with # inside them and CRLF line ends', () => {
  const parsed = parseTap('ok 1 - a # b\r\nok 2 - c # SKIP why\r\nnot ok 3 - d\r\n');
  assert.deepEqual(parsed, [
    { name: 'a # b', ok: true, directive: null },
    { name: 'c', ok: true, directive: 'SKIP' },
    { name: 'd', ok: false, directive: null },
  ]);
});

test('every required name exists in the Windows test files, so the gate cannot require a test that was renamed away', async () => {
  const { readFileSync } = await import('node:fs');
  const source = ['test/process-safety-windows.test.ts', 'test/cache-key-windows.test.ts', 'test/lock-owner-bounded-read.test.ts', 'test/state-dir-junction.test.ts', 'test/integrations-log-read-retry.test.ts', 'test/safe-file-remove-windows-native.test.ts', 'test/safe-file-windows-identity.test.ts', 'test/windows-acl-reparse.test.ts', 'test/integration-audit.test.ts', 'test/windows-acl-inheritance.test.ts', 'test/cache-state-dir-windows-acl.test.ts'].map((f) => readFileSync(f, 'utf8')).join('\n');
  // the integrations tests are generated once per kind of link ("<kind>: <name>"): the "junction: " ones are found by their base name
  const dirLink = readFileSync('test/integrations-state-dir-link.test.ts', 'utf8');
  // the generated taskkill tests are written once as a template; the modes come from the loop that generates them
  const loop = /for \(const mode of \[([^\]]+)\] as const\)\s*\{\s*test\(`([^`]+)`/.exec(source);
  assert.ok(loop, 'the taskkill mode loop exists');
  const modes = [...(loop?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
  assert.deepEqual(modes, ['missing', 'hung', 'failing']);
  const generated = modes.map((mode) => (loop?.[2] ?? '').replace('${mode}', mode));
  for (const name of REQUIRED as string[]) {
    const viaKind = name.startsWith('junction: ') && dirLink.includes(`t('${name.slice('junction: '.length)}'`);
    assert.ok(source.includes(name) || generated.includes(name) || viaKind, `no test is named: ${name}`);
  }
});

test('the SQLite cache ACL fallback test is mandatory: missing, skipped, TODO, failed and duplicated results each fail the gate alone, and a run with all 46 passes', () => {
  const [name] = REQUIRED_WINDOWS_ACL_FALLBACK as string[];
  assert.ok(name, 'the group has its test');
  assert.equal((REQUIRED as string[]).filter((n) => n === name).length, 1, 'it is required exactly once');
  assert.equal((REQUIRED as string[]).length, 46);
  assert.deepEqual(evidenceProblems(tap(allOk())), [], 'all 46 present: the gate passes');
  const ok = allOk();
  const at = ok.findIndex((l) => l.endsWith(` - ${name}`));
  assert.ok(at >= 0, 'its line is in the fixture');
  // missing
  assert.deepEqual(evidenceProblems(tap(ok.filter((_, i) => i !== at))), [`did not run at all: ${name}`]);
  // skipped (what a run on any platform other than Windows reports) and TODO
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `${l} # SKIP these tests use the Windows ACL tools` : l)))), [`was skipped: ${name}`]);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `${l} # TODO later` : l)))), [`was skipped: ${name}`]);
  // failed
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `not ${l}` : l)))), [`failed: ${name}`]);
  // duplicated: a second passing copy, a second copy that is nested, and a second copy that failed
  assert.deepEqual(evidenceProblems(tap([...ok, `ok 99 - ${name}`])), [`duplicated (2 results, one is required): ${name}`]);
  assert.deepEqual(evidenceProblems(tap([...ok, `    ok 1 - ${name}`])), [`duplicated (2 results, one is required): ${name}`]);
  assert.deepEqual(evidenceProblems(tap([...ok, `not ok 99 - ${name}`])), [`duplicated (2 results, one is required): ${name}`]);
  // a failure inside the test's YAML block cannot hide or fake it
  const faked = [...ok.filter((_, i) => i !== at), 'not ok 98 - other', '  ---', '  error: |-', `    ok 97 - ${name}`, '  ...'];
  assert.deepEqual(evidenceProblems(tap(faked)), [`did not run at all: ${name}`, 'failed: other']);
  // a near-miss name does not count: the gate compares names exactly
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `ok ${i + 1} - ${name} ` : l)))), [`did not run at all: ${name}`]);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `ok ${i + 1} - ${name.replace('real Windows: ', '')}` : l)))), [`did not run at all: ${name}`]);
});

test('a run with 45 results (the gate as it was before the ACL inheritance test) is not enough, and neither is one without the SQLite cache ACL fallback test', () => {
  const [fallback] = REQUIRED_WINDOWS_ACL_FALLBACK as string[];
  const [inheritance] = REQUIRED_WINDOWS_ACL_INHERITANCE as string[];
  const forty5 = allOk().filter((l) => !l.endsWith(` - ${inheritance}`));
  assert.equal(forty5.length, 45);
  assert.deepEqual(evidenceProblems(tap(forty5)), [`did not run at all: ${inheritance}`]);
  const withoutFallback = allOk().filter((l) => !l.endsWith(` - ${fallback}`));
  assert.equal(withoutFallback.length, 45);
  assert.deepEqual(evidenceProblems(tap(withoutFallback)), [`did not run at all: ${fallback}`]);
});

test('the ACL inheritance test is mandatory: missing, skipped, TODO, failed and duplicated results each fail the gate alone, and a run with all 46 passes', () => {
  const [name] = REQUIRED_WINDOWS_ACL_INHERITANCE as string[];
  assert.ok(name, 'the group has its test');
  assert.ok(name.startsWith('real Windows: '));
  assert.equal((REQUIRED as string[]).filter((n) => n === name).length, 1, 'it is required exactly once');
  assert.equal((REQUIRED as string[]).indexOf(name), 45, 'it is the last of the 46');
  assert.deepEqual(evidenceProblems(tap(allOk())), [], 'all 46 present: the gate passes');
  const ok = allOk();
  const at = ok.findIndex((l) => l.endsWith(` - ${name}`));
  assert.equal(at, 45);
  assert.deepEqual(evidenceProblems(tap(ok.filter((_, i) => i !== at))), [`did not run at all: ${name}`]);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `${l} # SKIP these tests use the Windows ACL tools` : l)))), [`was skipped: ${name}`]);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `${l} # TODO later` : l)))), [`was skipped: ${name}`]);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `not ${l}` : l)))), [`failed: ${name}`]);
  assert.deepEqual(evidenceProblems(tap([...ok, `ok 99 - ${name}`])), [`duplicated (2 results, one is required): ${name}`]);
  assert.deepEqual(evidenceProblems(tap([...ok, `    ok 1 - ${name}`])), [`duplicated (2 results, one is required): ${name}`]);
  assert.deepEqual(evidenceProblems(tap([...ok, `not ok 99 - ${name}`])), [`duplicated (2 results, one is required): ${name}`]);
  const faked = [...ok.filter((_, i) => i !== at), 'not ok 98 - other', '  ---', '  error: |-', `    ok 97 - ${name}`, '  ...'];
  assert.deepEqual(evidenceProblems(tap(faked)), [`did not run at all: ${name}`, 'failed: other']);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `ok ${i + 1} - ${name} ` : l)))), [`did not run at all: ${name}`]);
  assert.deepEqual(evidenceProblems(tap(ok.map((l, i) => (i === at ? `ok ${i + 1} - ${name.replace('real Windows: ', '')}` : l)))), [`did not run at all: ${name}`]);
});

test('the name the gate requires for the ACL inheritance test is the name its source declares, and the TAP reporter prints it unchanged', async () => {
  const { readFileSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const [name] = REQUIRED_WINDOWS_ACL_INHERITANCE as string[];
  const source = readFileSync('test/windows-acl-inheritance.test.ts', 'utf8');
  assert.equal(source.split(`test('${name}', { skip: real }`).length - 1, 1, 'declared exactly once, skipped only by `real`');
  const dir = mkdtempSync(join(tmpdir(), 'tap-name-'));
  try {
    const file = join(dir, 'name.test.mjs');
    writeFileSync(file, `import { test } from 'node:test';\ntest(${JSON.stringify(name)}, { skip: 'these tests use the Windows ACL tools' }, () => {});\n`);
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    const results = parseTap(run.stdout) as Array<{ name: string; ok: boolean; directive: string | null }>;
    assert.deepEqual(results, [{ name, ok: true, directive: 'SKIP' }], run.stdout);
    assert.deepEqual(evidenceProblems(run.stdout).filter((p) => p.includes(name)), [`was skipped: ${name}`], 'and a skip of it fails the gate');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the name the gate requires for the SQLite cache ACL fallback test is the name its source declares, and the TAP reporter prints it unchanged', async () => {
  const { readFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const [name] = REQUIRED_WINDOWS_ACL_FALLBACK as string[];
  const source = readFileSync('test/cache-state-dir-windows-acl.test.ts', 'utf8');
  assert.equal(source.split(`test('${name}', { skip: real }`).length - 1, 1, 'declared exactly once, skipped only by `real`');
  // Run a stub that declares the same name, skipped, through the real TAP reporter: the printed line must parse to exactly that name and a SKIP directive.
  const dir = mkdtempSync(join(tmpdir(), 'tap-name-'));
  try {
    const file = join(dir, 'name.test.mjs');
    writeFileSync(file, `import { test } from 'node:test';\ntest(${JSON.stringify(name)}, { skip: 'these tests use the Windows ACL tools' }, () => {});\n`);
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    const results = parseTap(run.stdout) as Array<{ name: string; ok: boolean; directive: string | null }>;
    assert.deepEqual(results, [{ name, ok: true, directive: 'SKIP' }], run.stdout);
    assert.deepEqual(evidenceProblems(run.stdout).filter((p) => p.includes(name)), [`was skipped: ${name}`], 'and a skip of it fails the gate');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
