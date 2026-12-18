import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { closeDb, openDb, type Db } from '../src/db/client.js';
import { currentUserSid, readSddls } from '../src/db/windows-acl.js';
import { addedDenyFor, daclFlags, inheritanceProblems, restoreBlockers, restoreFailureReport, restoreProblems } from './acl-sddl.js';
import { cleanup, workspace } from './helpers.js';
import { privateDir, restore, restoreAndVerify, restrict } from './windows-icacls.js';
import { evaluateSqliteRun, redactPaths, runSqliteFallbackWithoutBackupPrivileges } from './windows-sqlite-fallback.js';

// The cache directory is `<workspace>/.guardian`. When Windows denies the current user access to it (an ACL, not a mode bit), openDb() must not crash, must
// not write anywhere else, and must keep the cache in memory; once the ACL is back the next call must use a real cache.db again.
//
// prepareStateDir() cannot see this denial itself: on Windows fs.accessSync() looks at the read-only attribute, not at the ACL, and tightenStateDir() is a no-op
// there. The fallback therefore happens further in, when the cache file cannot be created or opened. This test pins the OBSERVABLE contract (in memory, nothing
// created, usable again afterwards), not which step noticed.
//
// Real icacls.exe, no mocked permission checks. Windows only (skipped elsewhere; a skip is not evidence). REQUIRED by the Windows evidence gate
// (REQUIRED_WINDOWS_ACL_FALLBACK in scripts/assert-windows-evidence.mjs, 1 of the 45 tests): a skipped, missing, duplicated or failed run fails the gate.
// How the SDDL strings are read and compared lives in test/acl-sddl.ts, which is unit-tested on every platform (test/acl-sddl.test.ts); what Windows does to the
// security descriptor can only be observed here, on Windows.
// WHY THE DENIED-DIRECTORY STEPS RUN IN A CHILD. Node's fs (libuv) opens files with FILE_FLAG_BACKUP_SEMANTICS. A process that holds SeBackupPrivilege or
// SeRestorePrivilege ENABLED (the GitHub Actions runner does: it is the built-in Administrator) then skips the DACL check for those opens, so a deny entry for the
// current user does not stop it: neither the write assertion nor openDb's fallback can be observed in such a process. So the steps that depend on the denial run in a
// child whose token has both privileges disabled (test/windows-no-privilege.ts, proven by test/windows-no-privilege-acl.test.ts), through
// test/windows-sqlite-fallback.ts. The child verifies for itself that both privileges are present and Disabled, repeats the two assertions that the denial bites
// (write and listing must fail with EACCES/EPERM), calls the REAL openDb() of src/db/client.ts and reports what it observed. This process keeps its token, creates
// the ACL, puts it back and verifies it, and checks that its own privileges were not changed.
// The deny entry covers read-data, write-data, append-data and delete-child only. It leaves READ_CONTROL and WRITE_DAC alone, so the owner can always put the ACL
// back; SYSTEM and Administrators are also granted full control explicitly as a recovery path that does not depend on the current user.

const real = process.platform === 'win32' ? false : 'these tests use the Windows ACL tools';

after(cleanup);

const inMemory = (db: Db): boolean => (db.prepare('PRAGMA database_list').get() as { file: string }).file === '';

test('real Windows: openDb falls back to in-memory SQLite when its .guardian directory is denied by an ACL, creates no cache files, and uses a real cache again once the ACL is restored', { skip: real }, (t) => {
  const base = workspace({}, 'guardian-acl-fallback-');
  const root = path.join(base, 'workspace');
  const control = path.join(base, 'control');
  const keyHome = path.join(base, 'keys');
  const guardian = path.join(root, '.guardian');
  const sid = currentUserSid();
  const saved = process.env.GUARDIAN_STATE_HOME;
  const dbs: Db[] = [];
  let restricted = false;
  let preserve = false;
  let originalSddl = '';
  let failure: unknown;
  try {
    // A private key directory (as the machine-key tests use), so loadMachineKey() accepts it and the cache can be file-backed at all.
    privateDir(keyHome, sid);
    process.env.GUARDIAN_STATE_HOME = path.join(keyHome, 'state');
    fs.mkdirSync(root);
    fs.mkdirSync(control);

    // Control: with the same key directory and an UNRESTRICTED .guardian the cache is file-backed. Without this, an in-memory result below could just mean
    // "the key directory was not accepted" and the test would prove nothing about the ACL.
    const ctl = openDb(control);
    dbs.push(ctl);
    assert.equal(inMemory(ctl), false, 'control: a normal .guardian must give a file-backed cache; if not, the key directory or the environment is not usable and this test is invalid');
    assert.ok(fs.existsSync(path.join(control, '.guardian', 'cache.db')), 'control: cache.db exists');
    closeDb(dbs.pop() as Db);
    // The reference for "what an untouched .guardian looks like here": the directory and its cache.db as the control call created them.
    const controlGuardian = path.join(control, '.guardian');
    const [controlDirSddl, controlDbSddl] = readSddls([controlGuardian, path.join(controlGuardian, 'cache.db')]);

    fs.mkdirSync(guardian);
    [originalSddl] = readSddls([guardian]);
    t.diagnostic(`original ACL of .guardian (SDDL): ${originalSddl}`);
    // restore() removes by SID every entry of the current user (deny AND allow) and every grant of SYSTEM and Administrators that is set directly on .guardian. A
    // directory the kernel just created from its parent carries none of those directly (its entries are inherited, and icacls leaves inherited entries alone). If this
    // one does, restore() could not put the ACL back exactly: stop BEFORE changing anything instead of destroying an entry the test did not add. An INHERITED allow
    // entry of the current user is fine and expected (the built-in Administrator account, alias LA, has one on a GitHub Actions runner): only entries set directly count.
    const direct = restoreBlockers(originalSddl, sid);
    assert.deepEqual(direct, [], `the test cannot restore this directory exactly: it already has entries of its own that restore() would remove. SDDL: ${originalSddl}`);

    restricted = true; // from here the finally block restores
    restrict(guardian, sid);
    const [deniedSddl] = readSddls([guardian]);
    t.diagnostic(`restricted ACL of .guardian (SDDL): ${deniedSddl}`);
    // A deny entry for this user that the original DACL did not have. (Testing only for "some deny entry" would pass vacuously if the original had one.)
    assert.ok(addedDenyFor(originalSddl, deniedSddl, sid).length > 0, `the deny entry for the current user must be new in the ACL; original: ${originalSddl}; restricted: ${deniedSddl}`);

    // The restriction must really bite, or the rest proves nothing; and openDb must fall back. Both are observed in a child whose token has SeBackupPrivilege and
    // SeRestorePrivilege disabled (see the comment at the top). Inside it: writing into the denied .guardian must fail and listing it must fail (EACCES or EPERM, the
    // same two assertions as before), then the real openDb(root) must return an in-memory database that works, and cache.db, -wal, -shm and -journal must not exist.
    // A probe file that did get created is removed by the child; the complete listing of .guardian is checked below, after the ACL is back.
    const run = runSqliteFallbackWithoutBackupPrivileges(root);
    const hide = (text: string): string => redactPaths(text, [base, keyHome]);
    for (const line of run.adjusterLines) t.diagnostic(`[no-priv] wrapper: ${line.trim()}`);
    t.diagnostic(`[no-priv] child exit code: ${String(run.exitCode)}${run.timedOut ? ' (timed out)' : ''}; node in the child: ${run.report?.node ?? 'unknown'}; node here: ${process.version}`);
    t.diagnostic(`[no-priv] child privileges: ${run.report?.privileges.map((p) => `${p.name}=${p.state}`).join(', ') ?? 'unknown'}; check: ${run.report?.privilegeCheck ?? 'unknown'}`);
    t.diagnostic(`[no-priv] write: ${JSON.stringify(run.report?.write ?? null)}; list: ${JSON.stringify(run.report?.list ?? null)}; openDb: ${JSON.stringify(run.report?.openDb ?? null)}; files: ${JSON.stringify(run.report?.files ?? null)}`);
    if (run.stderr) t.diagnostic(`[no-priv] child stderr (paths hidden): ${hide(run.stderr)}`);
    t.diagnostic(`[no-priv] privileges of this process before: ${run.parentBefore.map((p) => `${p.name}=${p.state}`).join(', ')}`);
    t.diagnostic(`[no-priv] privileges of this process after : ${run.parentAfter.map((p) => `${p.name}=${p.state}`).join(', ')}`);
    assert.deepEqual(evaluateSqliteRun(run).map(hide), [], 'in a child without the backup/restore privileges, writing into the denied .guardian must fail and openDb must fall back to an in-memory cache without creating cache files');

    // Put the ACL back exactly as it was, then look at what the denied call left behind. The restore counts as DONE only after the restored DACL has been
    // read and has passed the comparison below: `restricted` stays true until then, so a restore that exited 0 but left something else, a failed read of the
    // restored SDDL and a failed assertion all end in the finally block, which restores again and verifies the final ACL.
    restore(guardian, sid);
    const [restoredSddl] = readSddls([guardian]);
    t.diagnostic(`restored ACL of .guardian (SDDL): ${restoredSddl}`);
    const shown = `\n original: ${originalSddl}\n restored: ${restoredSddl}`;
    // 1. Entries, deny entries and control flags, compared with the DACL read before the restriction (rules in test/acl-sddl.ts, unit-tested everywhere):
    //    - the entries are the original ones; if the original had a deny entry their order is unchanged too;
    //    - the deny entries are exactly the original ones: a deny entry that existed before is kept, and none was introduced by this test;
    //    - protection is exactly what it was (here: not protected, so the directory still inherits from its parent), no flag is lost, and the only flag that may
    //      appear is AI, which icacls sets on every DACL it writes. Whether AI is harmless for the propagation of later changes to existing children is NOT
    //      assumed here: test/windows-acl-inheritance.test.ts observes it.
    assert.deepEqual(restoreProblems(originalSddl, restoredSddl as string), [], `the restored ACL differs from the original${shown}`);
    assert.equal(daclFlags(originalSddl).includes('P'), false, `the original .guardian must have inherited its ACL, not been protected${shown}`);
    restricted = false; // the restored SDDL has been read and verified: only now is there nothing left to undo
    t.diagnostic(`DACL control flags: before [${daclFlags(originalSddl).join(',')}], after [${daclFlags(restoredSddl as string).join(',')}] (a difference of AI only is the Windows security API marking the DACL as auto-inherited)`);
    // 3. Effective permissions and inheritance, observed rather than read off the ACL: the restored directory has exactly the entries AND the protection of an
    //    untouched sibling that inherited from the same parent, and the current user can create, read and delete in it.
    assert.deepEqual(inheritanceProblems(controlDirSddl as string, restoredSddl as string), [], `the restored .guardian must have the ACL of an untouched .guardian beside it\n untouched: ${controlDirSddl}\n restored:  ${restoredSddl}`);
    const probe = path.join(guardian, 'probe-after-restore.tmp');
    fs.writeFileSync(probe, 'x');
    assert.equal(fs.readFileSync(probe, 'utf8'), 'x');
    fs.rmSync(probe);

    assert.deepEqual(fs.readdirSync(guardian), [], 'nothing was created in .guardian: no cache.db, -wal, -shm, -journal, probe or private name');
    assert.deepEqual(fs.readdirSync(root), ['.guardian'], 'nothing else was written into the workspace');
    const keyState = path.join(keyHome, 'state');
    assert.deepEqual(fs.readdirSync(keyState).filter((n) => n !== 'cache-key'), [], 'outside the workspace only the machine key may exist, in the key directory chosen for this test');
    assert.deepEqual(fs.readdirSync(base).sort(), ['control', 'keys', 'workspace'], 'and nothing was written next to the workspace');

    // A later call with the permissions back works normally and creates the real cache.
    const again = openDb(root);
    dbs.push(again);
    assert.equal(inMemory(again), false, 'after the ACL is restored the cache is file-backed again');
    assert.ok(fs.existsSync(path.join(guardian, 'cache.db')), 'and cache.db now exists in .guardian');
    t.diagnostic('subsequent call: file-backed cache.db created in the restored .guardian');
    closeDb(dbs.pop() as Db);
    // Inheritance still works through the restored directory: a file created in it gets the same entries as one created in the untouched sibling.
    const [childSddl] = readSddls([path.join(guardian, 'cache.db')]);
    // The same entries AND the same DACL protection (a protected child would no longer inherit from its parent, whatever its entries are today).
    assert.deepEqual(inheritanceProblems(controlDbSddl as string, childSddl as string), [], `a cache.db created in the restored .guardian must inherit the same entries, with the same DACL protection, as the untouched one\n untouched: ${controlDbSddl}\n restored:  ${childSddl}`);
    t.diagnostic(`child cache.db DACL flags: untouched [${daclFlags(controlDbSddl as string).join(',')}], created in the restored directory [${daclFlags(childSddl as string).join(',')}]`);
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    for (const db of dbs.splice(0)) {
      try {
        closeDb(db);
      } catch {
        // the database is only a handle here
      }
    }
    if (saved === undefined) delete process.env.GUARDIAN_STATE_HOME;
    else process.env.GUARDIAN_STATE_HOME = saved;
    let problem = '';
    if (restricted) {
      // The restore did not complete and verify inside the test: try again, read the ACL back and compare it with the original. If it still does not match, say
      // exactly how to repair it (an elevated prompt can always do it: SYSTEM and Administrators have explicit full control).
      const failed = restoreAndVerify(guardian, sid, originalSddl);
      if (failed !== null) {
        problem = restoreFailureReport(guardian, sid, failed);
        preserve = true;
      }
    }
    if (preserve) {
      // The original ACL was NOT restored and verified: the directory is kept, never deleted.
      problem += `; the temporary directory ${base} was PRESERVED because its original ACL could not be verified`;
    } else {
      try {
        fs.rmSync(base, { recursive: true, force: true });
      } catch (err) {
        problem ||= `could not remove the temporary directory ${base}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    // Reported even when the test itself failed first, with that failure, so the recovery command is never hidden behind it.
    if (problem) throw new Error(failure === undefined ? problem : `${problem}; the test had already failed with: ${failure instanceof Error ? failure.message : String(failure)}`);
  }
});
