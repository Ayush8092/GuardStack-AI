import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { currentUserSid, readSddls } from '../src/db/windows-acl.js';
import { addedDenyFor, restoreBlockers, restoreFailureReport, restoreProblems } from './acl-sddl.js';
import { cleanup, workspace } from './helpers.js';
import { evaluateRun, runProbeWithoutBackupPrivileges } from './windows-no-privilege.js';
import { restore, restoreAndVerify, restrict } from './windows-icacls.js';

// PROOF of the token-isolation mechanism, before it is used by any other test. Real icacls.exe, real Windows token APIs, nothing mocked. Windows only (skipped
// elsewhere; a skip is not evidence).
//
// A directory gets the SAME restriction as test/cache-state-dir-windows-acl.test.ts (restrict(): a deny entry for the current user). A child process whose token has
// SeBackupPrivilege and SeRestorePrivilege DISABLED (test/windows-no-privilege.ts) then tries fs.writeFileSync() and fs.readdirSync() there. Required: the wrapper
// and the child both showed the privileges disabled, the write and the listing failed with EACCES/EPERM, nothing was left behind, and the privileges of THIS process
// were the same before and after. ACL restoration and the keep-the-directory-if-it-cannot-be-verified rule are the same as in the test it mirrors.

const real = process.platform === 'win32' ? false : 'these tests use the Windows ACL tools';

after(cleanup);

test('real Windows: with SeBackupPrivilege and SeRestorePrivilege disabled in a child token, fs.writeFileSync into an ACL-denied directory fails with EACCES/EPERM, and the parent token is unchanged', { skip: real }, (t) => {
  const base = workspace({}, 'guardian-nopriv-');
  const guardian = path.join(base, '.guardian');
  const sid = currentUserSid();
  let restricted = false;
  let preserve = false;
  let originalSddl = '';
  let failure: unknown;
  try {
    fs.mkdirSync(guardian);
    [originalSddl] = readSddls([guardian]);
    t.diagnostic(`original ACL of .guardian (SDDL): ${originalSddl}`);
    const direct = restoreBlockers(originalSddl, sid);
    assert.deepEqual(direct, [], `the test cannot restore this directory exactly: it already has entries of its own that restore() would remove. SDDL: ${originalSddl}`);

    restricted = true; // from here the finally block restores
    restrict(guardian, sid);
    const [deniedSddl] = readSddls([guardian]);
    t.diagnostic(`restricted ACL of .guardian (SDDL): ${deniedSddl}`);
    assert.ok(addedDenyFor(originalSddl, deniedSddl, sid).length > 0, `the deny entry for the current user must be new in the ACL; original: ${originalSddl}; restricted: ${deniedSddl}`);

    const run = runProbeWithoutBackupPrivileges(guardian);
    for (const line of run.adjusterLines) t.diagnostic(`[no-priv] wrapper: ${line.trim()}`);
    t.diagnostic(`[no-priv] child report: ${JSON.stringify(run.report)}`);
    t.diagnostic(`[no-priv] child exit code: ${String(run.exitCode)}; node in the child: ${run.report?.node ?? 'unknown'}; node in the parent: ${process.version}`);
    if (run.stderr) t.diagnostic(`[no-priv] child stderr: ${run.stderr}`);
    t.diagnostic(`[no-priv] parent privileges before: ${run.parentBefore.map((p) => `${p.name}=${p.state}`).join(', ')}`);
    t.diagnostic(`[no-priv] parent privileges after : ${run.parentAfter.map((p) => `${p.name}=${p.state}`).join(', ')}`);
    assert.deepEqual(evaluateRun(run), [], 'the child must be shown to run without the backup/restore privileges, and the denied write must fail with EACCES/EPERM');

    restore(guardian, sid);
    const [restoredSddl] = readSddls([guardian]);
    t.diagnostic(`restored ACL of .guardian (SDDL): ${restoredSddl}`);
    assert.deepEqual(restoreProblems(originalSddl, restoredSddl as string), [], `the restored ACL differs from the original\n original: ${originalSddl}\n restored: ${restoredSddl}`);
    restricted = false; // the restored SDDL has been read and verified: only now is there nothing left to undo
    assert.deepEqual(fs.readdirSync(guardian), [], 'nothing was created in .guardian');
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    let problem = '';
    if (restricted) {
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
    if (problem) throw new Error(failure === undefined ? problem : `${problem}; the test had already failed with: ${failure instanceof Error ? failure.message : String(failure)}`);
  }
});
