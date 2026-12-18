import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runScriptWithoutBackupPrivileges } from './windows-no-privilege.js';
import { CHILD_SCRIPT, SQLITE_PREFIX, evaluateSqliteRun, parseSqliteResult, redactPaths, type SqliteReport, type SqliteRun } from './windows-sqlite-fallback.js';

// The pure half of the SQLite fallback scenario, on every platform: how the child's report is READ and judged, that paths are hidden, and that the child fails closed
// off Windows. What Windows does with the token, the ACL and openDb is observed only by test/cache-state-dir-windows-acl.test.ts, on Windows.

const goodReport = (): SqliteReport => ({
  node: 'v22.0.0', platform: 'win32', tokenRowsSeen: 6,
  privileges: [{ name: 'SeBackupPrivilege', state: 'Disabled' }, { name: 'SeRestorePrivilege', state: 'Disabled' }],
  privilegeCheck: 'ok', write: { outcome: 'FAILED', code: 'EPERM', errno: -4048, syscall: 'open' }, list: { outcome: 'FAILED', code: 'EPERM' }, probeLeftover: 'none',
  openDb: { databaseListFile: '', memoryProperty: true, selectOne: 1 },
  files: { 'cache.db': 'absent', 'cache.db-wal': 'absent', 'cache.db-shm': 'absent', 'cache.db-journal': 'absent' }, error: null,
});
const snap = [{ name: 'SeBackupPrivilege', description: '', state: 'Enabled' }, { name: 'SeRestorePrivilege', description: '', state: 'Enabled' }];
const ran = (over: Partial<SqliteRun> = {}): SqliteRun => ({
  launchFailure: '', timedOut: false, exitCode: 0, adjusterVerified: true, adjusterLines: [], stdout: '', stderr: '', parentBefore: snap, parentAfter: snap, report: goodReport(), ...over,
});
const withReport = (change: (r: SqliteReport) => void, over: Partial<SqliteRun> = {}): string[] => {
  const report = goodReport();
  change(report);
  return evaluateSqliteRun(ran({ report, ...over }));
};

test('only a fully shown fallback passes: both privileges disabled, denial effective, in-memory database, no cache files, parent unchanged', () => {
  assert.deepEqual(evaluateSqliteRun(ran()), []);
  assert.deepEqual(withReport((r) => { r.write = { outcome: 'FAILED', code: 'EACCES' }; }), []);
});

test('a database that is not in memory is a failure, whichever observation shows it', () => {
  assert.ok(withReport((r) => { (r.openDb as { databaseListFile: string }).databaseListFile = 'C:\\x\\cache.db'; }, { exitCode: 0 }).some((p) => /in-memory cache: PRAGMA database_list/.test(p)));
  assert.ok(withReport((r) => { (r.openDb as { memoryProperty: boolean }).memoryProperty = false; }).some((p) => /not an in-memory database/.test(p)));
  assert.ok(withReport((r) => { (r.openDb as { selectOne: number }).selectOne = 0; }).some((p) => /SELECT 1 did not return 1/.test(p)));
});

test('a created cache file, an unknown file state, or an unchecked name is a failure', () => {
  assert.ok(withReport((r) => { (r.files as Record<string, string>)['cache.db-wal'] = 'exists'; }).some((p) => /cache\.db-wal must not exist/.test(p)));
  assert.ok(withReport((r) => { (r.files as Record<string, string>)['cache.db'] = 'unknown (EIO)'; }).some((p) => /cache\.db must not exist.*unknown \(EIO\)/.test(p)));
  // a lookup the denied directory refuses is not evidence either way: tolerated here, the parent's complete listing after the restore is the authoritative check
  assert.deepEqual(withReport((r) => { (r.files as Record<string, string>)['cache.db'] = 'unknown (EPERM)'; }), []);
  assert.ok(withReport((r) => { (r.files as Record<string, string>)['cache.db'] = 'exists'; }).some((p) => /cache\.db must not exist.*exists/.test(p)));
  assert.ok(withReport((r) => { delete (r.files as Record<string, string>)['cache.db-shm']; }).some((p) => /cache\.db-shm must not exist/.test(p)));
});

test('the two original denial assertions are kept: a successful write or listing, or another error code, fails', () => {
  assert.ok(withReport((r) => { r.write = { outcome: 'SUCCEEDED' }; }).some((p) => /writing into the denied \.guardian must fail: it SUCCEEDED/.test(p)));
  assert.ok(withReport((r) => { r.write = { outcome: 'FAILED', code: 'ENOENT', errno: -4058 }; }).some((p) => /EACCES or EPERM, not ENOENT/.test(p)));
  assert.ok(withReport((r) => { r.list = { outcome: 'SUCCEEDED' }; }).some((p) => /listing the denied \.guardian must fail/.test(p)));
  assert.ok(withReport((r) => { r.write = null; }).some((p) => /did not attempt the write/.test(p)));
});

const bothDisabled = [{ name: 'SeBackupPrivilege', state: 'Disabled' }, { name: 'SeRestorePrivilege', state: 'Disabled' }];

test('privileges: each one is accepted when listed and Disabled, or when not held (not listed); the meaning is that of the independent proof', () => {
  assert.deepEqual(withReport((r) => { r.privileges = bothDisabled; }), []);
  // not held by the token (the developer machine: both absent), or only one of them held
  assert.deepEqual(withReport((r) => { r.privileges = []; }), []);
  assert.deepEqual(withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Disabled' }]; }), []);
  assert.deepEqual(withReport((r) => { r.privileges = [{ name: 'SeRestorePrivilege', state: 'Disabled' }]; }), []);
  assert.deepEqual(withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'disabled' }]; }), []); // the letter case of the state does not matter, as in evaluatePrivilegeRows
});

test('privileges: an Enabled one, an unknown, empty or foreign-language state, a duplicate row that hides an Enabled one, or a gate that did not say ok, is a failure', () => {
  const enabledBackup = withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Enabled' }, { name: 'SeRestorePrivilege', state: 'Disabled' }]; r.privilegeCheck = 'SeBackupPrivilege is ENABLED'; });
  assert.ok(enabledBackup.some((p) => /SeBackupPrivilege is "Enabled"/.test(p)));
  assert.ok(withReport((r) => { r.privileges = [{ name: 'SeRestorePrivilege', state: 'Enabled' }]; r.privilegeCheck = 'SeRestorePrivilege is ENABLED'; }).some((p) => /SeRestorePrivilege is "Enabled"/.test(p)));
  // an Enabled one is a failure even when the other is not held
  assert.ok(withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Enabled' }]; }).some((p) => /SeBackupPrivilege is "Enabled"/.test(p)));
  assert.ok(withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Deaktiviert' }, { name: 'SeRestorePrivilege', state: 'Disabled' }]; }).some((p) => /SeBackupPrivilege is "Deaktiviert"/.test(p)));
  assert.ok(withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Disabled' }, { name: 'SeRestorePrivilege', state: '' }]; }).some((p) => /SeRestorePrivilege is ""/.test(p)));
  assert.ok(withReport((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Disabled' }, { name: 'SeBackupPrivilege', state: 'Enabled' }, bothDisabled[1] as (typeof bothDisabled)[number]]; }).some((p) => /SeBackupPrivilege is "Enabled"/.test(p)));
  // the child's own gate failing closed (unreadable or malformed whoami output) or having read no token rows at all is not accepted, even if the rows look fine
  assert.ok(withReport((r) => { r.privilegeCheck = 'no privilege rows could be read from whoami /priv: the privilege state cannot be established'; r.privileges = []; r.tokenRowsSeen = 0; }).some((p) => /did not confirm that both privileges are disabled or not held/.test(p)));
  assert.ok(withReport((r) => { r.privilegeCheck = 'whoami /priv failed: the privilege state cannot be established'; }).some((p) => /did not confirm/.test(p)));
  assert.ok(withReport((r) => { r.tokenRowsSeen = 0; }).some((p) => /did not confirm/.test(p)));
  assert.ok(withReport((r) => { r.privilegeCheck = 'SeRestorePrivilege has the unrecognized state "x"'; }).some((p) => /did not confirm/.test(p)));
});

test('privileges: the wrapper verdict is still required, whatever the child reports: an unverified or missing VERIFIED=True is a BLOCKER, also when both privileges are not held', () => {
  assert.ok(evaluateSqliteRun(ran({ adjusterVerified: null })).some((p) => /^BLOCKER/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ adjusterVerified: false })).some((p) => /^BLOCKER/.test(p)));
  const notHeld = goodReport();
  notHeld.privileges = [];
  assert.deepEqual(evaluateSqliteRun(ran({ report: notHeld })), []);
  assert.ok(evaluateSqliteRun(ran({ report: notHeld, adjusterVerified: null })).some((p) => /^BLOCKER/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ report: notHeld, adjusterVerified: false })).some((p) => /^BLOCKER/.test(p)));
});

test('the child asks the shared gate with its default (Disabled or not held passes), not the strict requirePresent mode that exited 3 on a token without the privileges', () => {
  const source = fs.readFileSync(CHILD_SCRIPT, 'utf8');
  assert.match(source, /readPrivilegeGate\(\)/);
  assert.doesNotMatch(source, /readPrivilegeGate\(\s*true\s*\)/);
  assert.doesNotMatch(source, /requirePresent/);
});

test('parent token: a change, or a missing snapshot, is a failure; a timeout, a launch failure, no result and a non-zero exit are failures', () => {
  assert.ok(evaluateSqliteRun(ran({ parentAfter: [{ name: 'SeBackupPrivilege', description: '', state: 'Disabled' }, snap[1] as (typeof snap)[number]] })).some((p) => /SeBackupPrivilege: Enabled -> Disabled/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ parentBefore: [] })).some((p) => /not shown/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ timedOut: true, launchFailure: 'spawnSync ETIMEDOUT', exitCode: null })).some((p) => /did not finish within 150 s/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ launchFailure: 'spawn failed' })).some((p) => /could not run powershell/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ report: null, exitCode: 97 })).some((p) => /no \(or no single, valid\) result/.test(p)));
  assert.ok(evaluateSqliteRun(ran({ exitCode: 4 })).some((p) => /exited with code 4/.test(p)));
  assert.ok(withReport((r) => { r.error = 'boom'; r.openDb = null; r.files = null; }, { exitCode: 5 }).some((p) => /openDb threw in the child: boom/.test(p)));
});

test('the result line: exactly one, valid, well-shaped; missing optional fields are filled in, not trusted', () => {
  const line = `${SQLITE_PREFIX}${JSON.stringify(goodReport())}`;
  assert.equal(parseSqliteResult(`noise\r\n${line}\r\n`)?.openDb?.selectOne, 1);
  assert.equal(parseSqliteResult(`${line}\n${line}`), null);
  assert.equal(parseSqliteResult(`${SQLITE_PREFIX}{broken`), null);
  assert.equal(parseSqliteResult(`${SQLITE_PREFIX}${JSON.stringify({ error: 'unexpected failure: x' })}`), null);
  const bare = parseSqliteResult(`${SQLITE_PREFIX}${JSON.stringify({ privileges: [], privilegeCheck: 'not run' })}`);
  assert.ok(bare && bare.write === null && bare.openDb === null && bare.files === null && bare.error === null);
});

const line = (report: unknown): string => `${SQLITE_PREFIX}${JSON.stringify(report)}`;
const parsedWith = (change: (r: Record<string, unknown>) => void): SqliteReport | null => {
  const r = JSON.parse(JSON.stringify(goodReport())) as Record<string, unknown>;
  change(r);
  return parseSqliteResult(line(r));
};

test('a well-formed report parses to exactly the fields that are read; shapes the child really produces are accepted', () => {
  const good = parseSqliteResult(line(goodReport()));
  assert.deepEqual(good, goodReport());
  // the child also writes its pid: it is not part of what is read, and is not carried on
  assert.equal(Object.hasOwn(parsedWith((r) => { r.pid = 42; }) as object, 'pid'), false);
  // privileges absent (not held) or Disabled: parsed; Enabled or an unknown state is parsed too, and judged by evaluateSqliteRun() below
  for (const privileges of [[], [{ name: 'SeBackupPrivilege', state: 'Disabled' }], [{ name: 'SeRestorePrivilege', state: 'Enabled' }], [{ name: 'SeBackupPrivilege', state: 'Deaktiviert' }]]) {
    assert.ok(parsedWith((r) => { r.privileges = privileges; }), JSON.stringify(privileges));
  }
  // an operation without code/errno/syscall (a SUCCEEDED one), with only some of them, and the file states of the three kinds
  assert.ok(parsedWith((r) => { r.write = { outcome: 'SUCCEEDED' }; }));
  assert.ok(parsedWith((r) => { r.list = { outcome: 'FAILED', code: 'EPERM' }; }));
  assert.ok(parsedWith((r) => { r.files = { 'cache.db': 'exists', 'cache.db-wal': 'absent', 'cache.db-shm': 'unknown (EPERM)', 'cache.db-journal': 'unknown (undefined)' }; }));
  // a report of a child that stopped early: the nulls are real
  assert.ok(parsedWith((r) => { r.write = null; r.list = null; r.openDb = null; r.files = null; r.error = 'boom'; }));
});

test('malformed reports are "no result": a wrong type, an unknown value or a wrong shape in ANY field that is read', () => {
  const bad: Array<[string, (r: Record<string, unknown>) => void]> = [
    ['node is a number', (r) => { r.node = 22; }],
    ['platform is not a string', (r) => { r.platform = null; }],
    ['tokenRowsSeen is a string', (r) => { r.tokenRowsSeen = '6'; }],
    ['tokenRowsSeen is negative', (r) => { r.tokenRowsSeen = -1; }],
    ['tokenRowsSeen is fractional', (r) => { r.tokenRowsSeen = 1.5; }],
    ['privilegeCheck is not a string', (r) => { r.privilegeCheck = true; }],
    ['privileges is not an array', (r) => { r.privileges = { name: 'SeBackupPrivilege', state: 'Disabled' }; }],
    ['a privilege entry is a string', (r) => { r.privileges = ['SeBackupPrivilege']; }],
    ['a privilege entry is null', (r) => { r.privileges = [null]; }],
    ['a privilege entry is an array', (r) => { r.privileges = [['SeBackupPrivilege', 'Disabled']]; }],
    ['a privilege has no state', (r) => { r.privileges = [{ name: 'SeBackupPrivilege' }]; }],
    ['a privilege state is not a string', (r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: false }]; }],
    ['a privilege has no name', (r) => { r.privileges = [{ state: 'Disabled' }]; }],
    ['a privilege name is not a privilege name', (r) => { r.privileges = [{ name: 'Backup', state: 'Disabled' }]; }],
    ['a privilege name is a number', (r) => { r.privileges = [{ name: 7, state: 'Disabled' }]; }],
    ['one good and one malformed privilege entry', (r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Disabled' }, { name: 'SeRestorePrivilege' }]; }],
    ['write is a string', (r) => { r.write = 'FAILED'; }],
    ['write is an array', (r) => { r.write = [{ outcome: 'FAILED' }]; }],
    ['write has no outcome', (r) => { r.write = { code: 'EPERM' }; }],
    ['write has an unknown outcome', (r) => { r.write = { outcome: 'DENIED', code: 'EPERM' }; }],
    ['write outcome is lower case', (r) => { r.write = { outcome: 'failed', code: 'EPERM' }; }],
    ['write code is a number', (r) => { r.write = { outcome: 'FAILED', code: 13 }; }],
    ['write code is null', (r) => { r.write = { outcome: 'FAILED', code: null }; }],
    ['write errno is a string', (r) => { r.write = { outcome: 'FAILED', code: 'EPERM', errno: '-4048' }; }],
    ['write errno is fractional', (r) => { r.write = { outcome: 'FAILED', code: 'EPERM', errno: -4048.5 }; }],
    ['write syscall is a number', (r) => { r.write = { outcome: 'FAILED', code: 'EPERM', syscall: 5 }; }],
    ['list has an unknown outcome', (r) => { r.list = { outcome: 'OK' }; }],
    ['list is a number', (r) => { r.list = 1; }],
    ['probeLeftover is not a string', (r) => { r.probeLeftover = 0; }],
    ['openDb is a string', (r) => { r.openDb = 'memory'; }],
    ['openDb is an array', (r) => { r.openDb = []; }],
    ['openDb.databaseListFile is missing', (r) => { r.openDb = { memoryProperty: true, selectOne: 1 }; }],
    ['openDb.databaseListFile is null', (r) => { r.openDb = { databaseListFile: null, memoryProperty: true, selectOne: 1 }; }],
    ['openDb.memoryProperty is a string', (r) => { r.openDb = { databaseListFile: '', memoryProperty: 'true', selectOne: 1 }; }],
    ['openDb.memoryProperty is 1', (r) => { r.openDb = { databaseListFile: '', memoryProperty: 1, selectOne: 1 }; }],
    ['openDb.selectOne is a string', (r) => { r.openDb = { databaseListFile: '', memoryProperty: true, selectOne: '1' }; }],
    ['openDb.selectOne is missing', (r) => { r.openDb = { databaseListFile: '', memoryProperty: true }; }],
    ['openDb.selectOne is null', (r) => { r.openDb = { databaseListFile: '', memoryProperty: true, selectOne: null }; }],
    ['files is an array', (r) => { r.files = ['absent', 'absent', 'absent', 'absent']; }],
    ['files is a string', (r) => { r.files = 'absent'; }],
    ['files lacks a cache file name', (r) => { r.files = { 'cache.db': 'absent', 'cache.db-wal': 'absent', 'cache.db-shm': 'absent' }; }],
    ['files has an unknown extra name', (r) => { r.files = { 'cache.db': 'absent', 'cache.db-wal': 'absent', 'cache.db-shm': 'absent', 'cache.db-journal': 'absent', other: 'absent' }; }],
    ['files has the wrong names', (r) => { r.files = { a: 'absent', b: 'absent', c: 'absent', d: 'absent' }; }],
    ['a file state is a boolean', (r) => { r.files = { 'cache.db': false, 'cache.db-wal': 'absent', 'cache.db-shm': 'absent', 'cache.db-journal': 'absent' }; }],
    ['a file state is unknown text', (r) => { r.files = { 'cache.db': 'maybe', 'cache.db-wal': 'absent', 'cache.db-shm': 'absent', 'cache.db-journal': 'absent' }; }],
    ['a file state is "unknown" without a code', (r) => { r.files = { 'cache.db': 'unknown', 'cache.db-wal': 'absent', 'cache.db-shm': 'absent', 'cache.db-journal': 'absent' }; }],
    ['a file state is "absent" with a suffix', (r) => { r.files = { 'cache.db': 'absent (probably)', 'cache.db-wal': 'absent', 'cache.db-shm': 'absent', 'cache.db-journal': 'absent' }; }],
    ['error is a number', (r) => { r.error = 5; }],
    ['error is an object', (r) => { r.error = { message: 'x' }; }],
  ];
  for (const [what, change] of bad) assert.equal(parsedWith(change), null, what);
  // and at the top level
  assert.equal(parseSqliteResult(line([])), null);
  assert.equal(parseSqliteResult(line(null)), null);
  assert.equal(parseSqliteResult(line('report')), null);
  assert.equal(parseSqliteResult(line({ ...goodReport(), privileges: null })), null);
  assert.equal(parseSqliteResult(line({ ...goodReport(), privilegeCheck: undefined })), null);
});

test('a parsed report is still judged as before: absent or Disabled privileges pass; Enabled, unknown and malformed ones do not; the wrapper verdict and the parent token still count', () => {
  const judged = (change: (r: Record<string, unknown>) => void, over: Partial<SqliteRun> = {}): string[] => {
    const r = JSON.parse(JSON.stringify(goodReport())) as Record<string, unknown>;
    change(r);
    const report = parseSqliteResult(line(r));
    return report === null ? ['NO RESULT'] : evaluateSqliteRun(ran({ report, ...over }));
  };
  assert.deepEqual(judged(() => undefined), []);
  assert.deepEqual(judged((r) => { r.privileges = []; }), []); // neither held
  assert.deepEqual(judged((r) => { r.privileges = [{ name: 'SeRestorePrivilege', state: 'Disabled' }]; }), []); // one held, disabled
  assert.ok(judged((r) => { r.privileges = [{ name: 'SeBackupPrivilege', state: 'Enabled' }]; }).some((p) => /SeBackupPrivilege is "Enabled"/.test(p)));
  assert.ok(judged((r) => { r.privileges = [{ name: 'SeRestorePrivilege', state: 'Deaktiviert' }]; }).some((p) => /SeRestorePrivilege is "Deaktiviert"/.test(p)));
  assert.deepEqual(judged((r) => { r.privileges = [{ name: 'SeBackupPrivilege' }]; }), ['NO RESULT']);
  assert.ok(judged(() => undefined, { adjusterVerified: null }).some((p) => /^BLOCKER/.test(p)));
  assert.ok(judged(() => undefined, { parentAfter: [{ name: 'SeBackupPrivilege', description: '', state: 'Disabled' }, snap[1] as (typeof snap)[number]] }).some((p) => /privileges changed/.test(p)));
});

// The child module is imported (it does not run when imported) so that its redaction and its crash report are exercised without Windows.
type ChildModule = {
  redactText: (value: unknown, dirs?: { specific: string[]; broad: string[] }) => string;
  newReport: () => Record<string, unknown>;
  recordCrash: (report: Record<string, unknown>, e: unknown, dirs?: { specific: string[]; broad: string[] }) => Record<string, unknown>;
};
const loadChild = async (): Promise<ChildModule> => (await import(pathToFileURL(CHILD_SCRIPT).href)) as ChildModule;
const dirs = { specific: ['C:\\Users\\alice\\AppData\\Local\\Temp\\guardian-acl-fallback-AbC123\\workspace', 'C:\\Users\\alice\\AppData\\Local\\Temp\\guardian-acl-fallback-AbC123'], broad: ['C:\\Users\\alice'] };

test('the child redacts known directories (either slash form, any case) and every other absolute path it can recognize, before it cuts the text', async () => {
  const { redactText } = await loadChild();
  const cases: string[] = [
    "EPERM: operation not permitted, open 'C:\\Users\\alice\\AppData\\Local\\Temp\\guardian-acl-fallback-AbC123\\workspace\\.guardian\\cache.db'",
    'c:/users/ALICE/appdata/local/temp/GUARDIAN-ACL-FALLBACK-abc123/workspace/.guardian',
    "Cannot find module 'C:\\Users\\alice\\repo\\src\\db\\client.js' imported from C:\\Users\\alice\\repo\\test\\child.mjs",
    'failed at file:///C:/Users/alice/repo/src/db/client.ts:10:5',
    'cannot open \\\\fileserver\\share\\alice\\keys\\cache-key',
    'open "D:\\Some Folder With Spaces\\bob\\x.db" failed',
    'D:\\other\\place\\file.txt and E:/another/one.txt',
    'ENOENT: no such file, open /home/alice/repo/src/db/client.js',
    "module '/opt/build/agent/work/src/x.js' not found",
  ];
  for (const text of cases) {
    const out = redactText(text, dirs);
    assert.doesNotMatch(out, /alice|bob|fileserver|Some Folder|AbC123|abc123|[A-Za-z]:[\\/]|\\\\|\/home\/|\/opt\//i, `${text}  ->  ${out}`);
  }
  // the name below a known directory stays readable; text that is not a path is untouched
  assert.equal(redactText("open 'C:\\Users\\alice\\AppData\\Local\\Temp\\guardian-acl-fallback-AbC123\\workspace\\.guardian\\cache.db'", dirs), "open '<dir>\\.guardian\\cache.db'");
  assert.equal(redactText('SQLITE_CANTOPEN: unable to open database file (and/or retry; run whoami /priv)', dirs), 'SQLITE_CANTOPEN: unable to open database file (and/or retry; run whoami /priv)');
  // everything is replaced BEFORE the cut: the 300-character limit ends this text inside the host name of a UNC path (`\\filese`), a remnant that no rule could still
  // recognize as a path if the cut came first
  const { recordCrash, newReport } = await loadChild();
  const straddling = `${'x'.repeat(291)} \\\\fileserver\\share\\keys\\cache-key`;
  assert.equal(straddling.slice(0, 300).endsWith('\\\\filese'), true, 'the test text is cut inside the host name');
  assert.doesNotMatch(redactText(straddling, dirs).slice(0, 300), /filese/);
  assert.doesNotMatch(String(recordCrash(newReport(), new Error(straddling), dirs).error), /filese|share|keys/);
});

test('the outer catch reports a COMPLETE report that parseSqliteResult accepts, carries no path, and is judged as "openDb threw"', async () => {
  const { newReport, recordCrash } = await loadChild();
  const thrown: unknown[] = [
    new Error("Cannot find module 'C:\\Users\\alice\\repo\\src\\db\\client.js' imported from C:\\Users\\alice\\repo\\test\\windows-sqlite-fallback-child.mjs"),
    Object.assign(new Error('EACCES: permission denied, scandir \'C:\\Users\\alice\\AppData\\Local\\Temp\\guardian-acl-fallback-AbC123\\workspace\\.guardian\''), { code: 'EACCES' }),
    'a thrown string with C:\\Users\\alice\\secret.txt',
    { message: 'object with file:///C:/Users/alice/x.js' },
    null,
    undefined,
    42,
  ];
  for (const e of thrown) {
    const report = recordCrash(newReport(), e, dirs);
    const stdout = `${line(report)}\n`;
    assert.doesNotMatch(stdout, /alice|AbC123|[A-Za-z]:[\\/]/, String(e));
    const parsed = parseSqliteResult(stdout);
    assert.ok(parsed, `valid for parseSqliteResult: ${String(e)}`);
    assert.match(parsed.error ?? '', /^unexpected failure: /);
    assert.ok(parsed.error !== null && parsed.error.length <= 320);
    // complete: every field the parent reads is there, with the values of a child that observed nothing
    assert.deepEqual(Object.keys(parsed).sort(), Object.keys(goodReport()).sort());
    assert.equal(parsed.privilegeCheck, 'not run');
    const problems = evaluateSqliteRun(ran({ report: parsed, exitCode: 5 }));
    assert.ok(problems.some((p) => /openDb threw in the child: unexpected failure/.test(p)), problems.join(' | '));
    assert.ok(problems.some((p) => /exited with code 5/.test(p)));
  }
  // what main() had observed before the failure stays in the report
  const partial = newReport();
  partial.write = { outcome: 'FAILED', code: 'EPERM' };
  partial.list = { outcome: 'FAILED', code: 'EPERM' };
  const kept = parseSqliteResult(line(recordCrash(partial, new Error('boom'), dirs)));
  assert.deepEqual(kept?.write, { outcome: 'FAILED', code: 'EPERM' });
  assert.equal(kept?.error, 'unexpected failure: boom');
});

test('paths are hidden in logs and messages, in either slash form and any letter case', () => {
  const base = 'C:\\Users\\runner\\AppData\\Local\\Temp\\guardian-acl-fallback-AbC123';
  const text = `Cannot use ${base}\\workspace\\.guardian (EPERM); also c:/users/runner/appdata/local/temp/GUARDIAN-ACL-FALLBACK-abc123/keys`;
  const out = redactPaths(text, [base]);
  assert.equal(out, 'Cannot use <dir>\\workspace\\.guardian (EPERM); also <dir>/keys');
  assert.equal(redactPaths('nothing here', [base, '']), 'nothing here');
});

test('off Windows the generic runner does not start anything, and the child script fails closed without touching the target', { skip: process.platform === 'win32' }, () => {
  const run = runScriptWithoutBackupPrivileges({ script: CHILD_SCRIPT });
  assert.equal(run.launchFailure, 'not Windows');
  assert.equal(run.stdout, '');
  const r = spawnSync(process.execPath, [CHILD_SCRIPT], { encoding: 'utf8', env: { ...process.env, GUARDIAN_SQLITE_ROOT: path.join(import.meta.dirname, 'does-not-exist') } });
  assert.equal(r.status, 6);
  const report = parseSqliteResult(r.stdout);
  assert.ok(report);
  assert.match(report.privilegeCheck, /not Windows/);
  assert.equal(report.write, null);
  assert.equal(report.list, null);
  assert.equal(report.openDb, null);
  assert.equal(report.files, null);
  assert.equal(spawnSync(process.execPath, [CHILD_SCRIPT], { encoding: 'utf8', env: { ...process.env, GUARDIAN_SQLITE_ROOT: '' } }).status, 2);
});
