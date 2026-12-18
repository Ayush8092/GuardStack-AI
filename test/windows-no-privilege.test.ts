import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { evaluatePrivilegeRows } from './windows-no-privilege-probe.mjs';
import { evaluateRun, parseAdjusterOutput, parseProbeResult, privilegeChanges, RESULT_PREFIX, type LaunchResult, type ProbeReport } from './windows-no-privilege.js';

// The pure half of the no-privilege launcher, on every platform. It proves how results are READ and judged, and that the child's gate fails closed. It says nothing
// about what Windows does with a token: that is observed only by test/windows-no-privilege-acl.test.ts, on Windows.

const good = (): ProbeReport => ({
  node: 'v22.0.0', platform: 'win32', pid: 1, tokenRowsSeen: 5,
  privileges: [{ name: 'SeBackupPrivilege', state: 'Disabled' }, { name: 'SeRestorePrivilege', state: 'Disabled' }],
  privilegeCheck: 'ok', write: { outcome: 'FAILED', code: 'EPERM', errno: -4048, syscall: 'open' }, list: { outcome: 'FAILED', code: 'EPERM' }, leftover: 'none',
});
const snapshot = [{ name: 'SeBackupPrivilege', description: '', state: 'Enabled' }, { name: 'SeChangeNotifyPrivilege', description: '', state: 'Enabled' }];
const ran = (over: Partial<LaunchResult> = {}): LaunchResult => ({ launchFailure: '', exitCode: 0, adjusterVerified: true, adjusterLines: [], report: good(), stderr: '', parentBefore: snapshot, parentAfter: snapshot, ...over });

test('a fully verified run with a denied write is the only run that passes', () => {
  assert.deepEqual(evaluateRun(ran()), []);
  const report = good();
  report.write = { outcome: 'FAILED', code: 'EACCES' };
  assert.deepEqual(evaluateRun(ran({ report })), []);
});

test('a write that SUCCEEDS is reported as a failure, not hidden', () => {
  const report = good();
  report.write = { outcome: 'SUCCEEDED' };
  report.leftover = 'removed';
  const problems = evaluateRun(ran({ report, exitCode: 4 }));
  assert.ok(problems.some((p) => /writeFileSync SUCCEEDED/.test(p)));
  assert.ok(problems.some((p) => /probe file left/.test(p)));
});

test('another error code is not accepted as "denied"', () => {
  const report = good();
  report.write = { outcome: 'FAILED', code: 'ENOENT', errno: -4058 };
  assert.ok(evaluateRun(ran({ report, exitCode: 5 })).some((p) => /not EACCES or EPERM/.test(p)));
});

test('BLOCKER: without the wrapper\'s verification, or with a privilege still enabled, nothing is trusted', () => {
  assert.ok(evaluateRun(ran({ adjusterVerified: null })).some((p) => /^BLOCKER/.test(p)));
  assert.ok(evaluateRun(ran({ adjusterVerified: false })).some((p) => /^BLOCKER/.test(p)));
  const report = good();
  report.privileges = [{ name: 'SeRestorePrivilege', state: 'Enabled' }];
  report.privilegeCheck = 'SeRestorePrivilege is ENABLED';
  const problems = evaluateRun(ran({ report, exitCode: 3 }));
  assert.ok(problems.some((p) => /did not confirm that both privileges are disabled/.test(p)));
  assert.ok(problems.some((p) => /SeRestorePrivilege is "Enabled"/.test(p)));
});

test('the parent token must be shown unchanged; a missing snapshot is not "unchanged"', () => {
  const changed = [{ name: 'SeBackupPrivilege', description: '', state: 'Disabled' }, snapshot[1] as (typeof snapshot)[number]];
  assert.ok(evaluateRun(ran({ parentAfter: changed })).some((p) => /SeBackupPrivilege: Enabled -> Disabled/.test(p)));
  assert.ok(evaluateRun(ran({ parentBefore: [] })).some((p) => /not shown/.test(p)));
  assert.deepEqual(privilegeChanges(snapshot, snapshot), []);
  assert.deepEqual(privilegeChanges(snapshot, []), ['SeBackupPrivilege: Enabled -> not listed', 'SeChangeNotifyPrivilege: Enabled -> not listed']);
});

test('no result, a duplicated result, a launch failure and a non-zero exit are all failures', () => {
  assert.ok(evaluateRun(ran({ report: null, exitCode: 97 })).some((p) => /no \(or no single\) result/.test(p)));
  assert.ok(evaluateRun(ran({ launchFailure: 'spawn failed' })).some((p) => /could not run powershell/.test(p)));
  assert.ok(evaluateRun(ran({ exitCode: 1 })).some((p) => /exited with code 1/.test(p)));
  const line = `${RESULT_PREFIX}${JSON.stringify(good())}`;
  assert.deepEqual(parseProbeResult(`noise\n${line}\n`)?.privilegeCheck, 'ok');
  assert.equal(parseProbeResult(`${line}\n${line}\n`), null);
  assert.equal(parseProbeResult(`${RESULT_PREFIX}{not json`), null);
  assert.equal(parseProbeResult('nothing'), null);
});

test('the wrapper verdict is read from exactly one VERIFIED= line', () => {
  assert.equal(parseAdjusterOutput('PRIVILEGE a\nVERIFIED=True\n').verified, true);
  assert.equal(parseAdjusterOutput('VERIFIED=False').verified, false);
  assert.equal(parseAdjusterOutput('PRIVILEGE a only').verified, null);
  assert.equal(parseAdjusterOutput('VERIFIED=True\nVERIFIED=True').verified, null);
});

const row = (name: string, state: string): string => `"${name}","Description, with comma","${state}"`;
test('the child\'s gate: Disabled or not held passes; Enabled, an unknown state, a failed or unreadable whoami all fail closed', () => {
  const base = [row('SeChangeNotifyPrivilege', 'Enabled')];
  assert.equal(evaluatePrivilegeRows(true, [...base, row('SeBackupPrivilege', 'Disabled'), row('SeRestorePrivilege', 'Disabled')].join('\r\n')).check, 'ok');
  assert.equal(evaluatePrivilegeRows(true, base.join('\r\n')).check, 'ok'); // neither held
  assert.match(evaluatePrivilegeRows(true, [...base, row('SeBackupPrivilege', 'Enabled')].join('\n')).check, /SeBackupPrivilege is ENABLED/);
  assert.match(evaluatePrivilegeRows(true, [...base, row('SeRestorePrivilege', 'Deaktiviert')].join('\n')).check, /unrecognized state "Deaktiviert"/);
  assert.match(evaluatePrivilegeRows(false, '').check, /cannot be established/);
  assert.match(evaluatePrivilegeRows(true, 'garbage output').check, /cannot be established/);
  assert.equal(evaluatePrivilegeRows(true, base.join('\n')).tokenRowsSeen, 1);
});

test('the probe script refuses to probe when it cannot show the privilege state (run here, off Windows)', { skip: process.platform === 'win32' }, () => {
  const script = path.join(import.meta.dirname, 'windows-no-privilege-probe.mjs');
  const dir = process.cwd();
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, GUARDIAN_PROBE_DIR: dir } });
  assert.equal(r.status, 6);
  const report = parseProbeResult(r.stdout);
  assert.ok(report);
  assert.equal(report.write, null, 'no write was attempted');
  assert.match(report.privilegeCheck, /not Windows/);
  const noDir = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, GUARDIAN_PROBE_DIR: '' } });
  assert.equal(noDir.status, 2);
});
