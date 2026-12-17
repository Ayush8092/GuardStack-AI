import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentUserSid, readSddls } from './src/db/windows-acl.ts';
import { aceList, addedAces, addedDenyFor, daclFlags, explicitAcesFor, inheritedAcesFor, restoreBlockers, restoreProblems } from './test/acl-sddl.ts';
import { DENIED_RIGHTS, icacls, restoreAndVerify, restrict } from './test/windows-icacls.ts';

// Observes what the real icacls.exe does to a directory's ACL, for the restrict/restore helpers of test/windows-icacls.ts, and prints the raw SDDL strings. It
// asserts nothing by assumption: every claim below is read back from Windows. Run it on Windows (a GitHub Actions runner runs as the built-in Administrator, SDDL
// alias LA, which is the case that matters):
//   node --import tsx windows-acl-probe.ts
// Exit code 0: every check held. 1: a check failed (the report says which, with the SDDL strings). 2: not Windows, nothing was observed. 3: the original ACL of the
// temporary directory could not be restored and verified, so the directory was KEPT (its path, final SDDL, the error and a recovery command are printed).
// It only ever touches a temporary directory it creates. That directory is deleted only after its DACL has been read back and compared with the original one
// (restoreProblems, the same rules as the tests); otherwise it is preserved. A cleanup problem is added to the report and never replaces an earlier failure.

if (process.platform !== 'win32') {
  console.log('NOT WINDOWS: this probe observes icacls.exe and has nothing to observe here.');
  process.exit(2);
}

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail?: string): void => {
  checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
};
const show = (label: string, value: unknown): void => console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);

const sid = currentUserSid();
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-acl-probe-'));
const dir = path.join(base, 'dir');
let originalSddl = '';
let preserved: { dir: string; base: string; finalSddl: string; error: string } | undefined;
const psq = (v: string): string => `'${v.replace(/'/g, "''")}'`; // a PowerShell single-quoted literal

// What can be undone SAFELY, decided from the two SDDL strings and nothing else. icacls /remove works by trustee: it deletes every EXPLICIT entry of that SID (inherited
// entries are never touched). That is only harmless for a trustee when the ORIGINAL DACL had no explicit entry of it, because then every explicit entry now present
// was added by the probe. A removal command is therefore produced only when ALL of these hold, and only for the trustees whose added entries it removes:
//   - the original and the final SDDL were both read;
//   - the original had no explicit entry for the current user, SYSTEM or Administrators (restoreBlockers is empty);
//   - nothing of the original is missing from the final DACL, and its protection flag is unchanged (removing entries cannot bring either back);
//   - every entry the final DACL has beyond the original is an explicit deny or allow of the current user, or an explicit allow of SYSTEM or Administrators;
//   - the current user is not itself SYSTEM or Administrators (the three removals could not be told apart).
// Anything else: no command, and the reason is printed instead. Pure function; it changes no ACL.
type Recovery = { ok: true; operations: string[]; removes: string[] } | { ok: false; reason: string };
const planRecovery = (original: string, final: string | undefined, user: string): Recovery => {
  if (original === '' || final === undefined) return { ok: false, reason: 'the original or the final SDDL could not be read, so what the probe added cannot be established' };
  if (user === 'S-1-5-18' || user === 'S-1-5-32-544') return { ok: false, reason: 'the current user is SYSTEM or Administrators, so its entries cannot be told apart from the two grants' };
  const blockers = restoreBlockers(original, user);
  if (blockers.length > 0) return { ok: false, reason: `the ORIGINAL ACL already had explicit entries for the current user, SYSTEM or Administrators (${blockers.join(' ')}); removing by SID would destroy them` };
  const lost = addedAces(aceList(original), aceList(final));
  if (lost.length > 0) return { ok: false, reason: `entries of the original ACL are missing from the final one (${lost.join(' ')}); removing entries cannot bring them back` };
  if (daclFlags(original).includes('P') !== daclFlags(final).includes('P')) return { ok: false, reason: 'the DACL protection flag differs from the original; removing entries cannot change it' };
  const added = addedAces(aceList(final), aceList(original));
  const userDeny = explicitAcesFor(final, [user], 'deny');
  const userAllow = explicitAcesFor(final, [user], 'allow');
  const system = explicitAcesFor(final, ['S-1-5-18'], 'allow');
  const admins = explicitAcesFor(final, ['S-1-5-32-544'], 'allow');
  const removable = [...userDeny, ...userAllow, ...system, ...admins];
  const unexplained = addedAces(added, removable);
  if (unexplained.length > 0) return { ok: false, reason: `the final ACL has added entries that are not a deny or allow entry of the current user or an allow entry of SYSTEM or Administrators (${unexplained.join(' ')})` };
  const notAdded = addedAces(removable, added);
  if (notAdded.length > 0) return { ok: false, reason: `explicit entries that would be removed are not among the added ones (${notAdded.join(' ')})` };
  const operations: string[] = [];
  if (userDeny.length > 0) operations.push('/remove:d', psq(`*${user}`));
  if (system.length > 0) operations.push('/remove:g', "'*S-1-5-18'");
  if (admins.length > 0) operations.push('/remove:g', "'*S-1-5-32-544'");
  if (userAllow.length > 0) operations.push('/remove:g', psq(`*${user}`));
  if (operations.length === 0) return { ok: false, reason: 'the final ACL has no added entry that icacls /remove could take out, so the difference is something else' };
  return { ok: true, operations, removes: removable };
};
try {
  show('user SID', sid);
  show('icacls deny rights used', DENIED_RIGHTS);
  fs.mkdirSync(dir);
  [originalSddl] = readSddls([dir]) as [string];
  show('ORIGINAL SDDL', originalSddl);
  show('original DACL flags', daclFlags(originalSddl));
  show('original inherited ACEs of the current user', inheritedAcesFor(originalSddl, [sid]));
  show('original explicit entries restore() would remove (must be none)', restoreBlockers(originalSddl, sid));
  show('context: the current user has an inherited entry (the GitHub Actions Administrator case, LA)', inheritedAcesFor(originalSddl, [sid]).length > 0);
  check('the original has no explicit entry that restore() would remove', restoreBlockers(originalSddl, sid).length === 0);

  // Question 1, asked directly: does /remove:g *<sid> touch inherited entries? Nothing was restricted yet, so the ACL must be the same afterwards.
  icacls(dir, '/remove:g', `*${sid}`);
  const [afterBareRemove] = readSddls([dir]) as [string];
  show('SDDL after a bare "/remove:g *<sid>" on the untouched directory', afterBareRemove);
  check('a bare /remove:g *<sid> leaves the inherited entries of the current user in place', inheritedAcesFor(afterBareRemove, [sid]).length === inheritedAcesFor(originalSddl, [sid]).length, `before ${JSON.stringify(inheritedAcesFor(originalSddl, [sid]))}, after ${JSON.stringify(inheritedAcesFor(afterBareRemove, [sid]))}`);
  check('a bare /remove:g *<sid> changes no entry of the DACL', restoreProblems(originalSddl, afterBareRemove).length === 0, restoreProblems(originalSddl, afterBareRemove).join('; '));

  // The restriction, and what icacls wrote for it.
  restrict(dir, sid);
  const [restrictedSddl] = readSddls([dir]) as [string];
  show('RESTRICTED SDDL', restrictedSddl);
  check('the restriction added a deny entry for the current user', addedDenyFor(originalSddl, restrictedSddl, sid).length > 0, JSON.stringify(addedDenyFor(originalSddl, restrictedSddl, sid)));
  show('explicit ALLOW entries of the current user after the restriction (the reduced copy icacls writes, if any)', explicitAcesFor(restrictedSddl, [sid], 'allow'));
  show('inherited entries of the current user after the restriction', inheritedAcesFor(restrictedSddl, [sid]));
  check('the inherited entries of the current user are still there after the restriction', inheritedAcesFor(restrictedSddl, [sid]).length === inheritedAcesFor(originalSddl, [sid]).length);

  // The restore, verified the way the tests verify it (restoreProblems against the original, read back from Windows).
  const failed = restoreAndVerify(dir, sid, originalSddl);
  const [restoredSddl] = readSddls([dir]) as [string];
  show('RESTORED SDDL', restoredSddl);
  show('restoreAndVerify result (null = verified)', String(failed));
  show('restoreProblems(original, restored)', restoreProblems(originalSddl, restoredSddl));
  show('restored DACL flags', daclFlags(restoredSddl));
  check('restoreAndVerify reports the restored ACL as verified', failed === null, String(failed));
  check('restoreProblems(original, restored) is empty (exact verification)', restoreProblems(originalSddl, restoredSddl).length === 0, restoreProblems(originalSddl, restoredSddl).join('; '));
  check('the inherited entries of the current user (LA on a runner) survived the restoration', inheritedAcesFor(restoredSddl, [sid]).length === inheritedAcesFor(originalSddl, [sid]).length, `original ${JSON.stringify(inheritedAcesFor(originalSddl, [sid]))}, restored ${JSON.stringify(inheritedAcesFor(restoredSddl, [sid]))}`);
  check('no explicit allow entry of the current user is left (the extra 0x1f01b8 entry is gone)', explicitAcesFor(restoredSddl, [sid], 'allow').length === 0, JSON.stringify(explicitAcesFor(restoredSddl, [sid], 'allow')));
  check('no explicit entry of any kind was added', aceList(restoredSddl).filter((a) => !aceList(originalSddl).includes(a)).length === 0, JSON.stringify(aceList(restoredSddl).filter((a) => !aceList(originalSddl).includes(a))));
} catch (err) {
  check('the probe ran to the end without an exception', false, err instanceof Error ? err.message : String(err));
} finally {
  // 1. Is the original ACL back? Decided by reading the DACL from Windows and comparing it with the original, never by a flag or an exit code. Nothing was read
  //    (originalSddl is empty) means nothing was changed. An ACL that already equals the original (for example when restrict() refused to start) is left alone.
  let verified = originalSddl === '';
  let finalSddl = originalSddl === '' ? '(never read: nothing was changed)' : '(not read)';
  let restoreError = '';
  if (!verified) {
    try {
      const [now] = readSddls([dir]) as [string];
      finalSddl = now;
      if (restoreProblems(originalSddl, now).length === 0) verified = true;
      else {
        const failed = restoreAndVerify(dir, sid, originalSddl);
        const [after] = readSddls([dir]) as [string];
        finalSddl = after;
        if (failed === null) verified = true;
        else restoreError = failed;
      }
    } catch (err) {
      restoreError = err instanceof Error ? err.message : String(err);
    }
  }
  // 2. Delete only a directory whose original ACL is verified; keep every other one, and say how to get it back.
  if (verified) {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch (err) {
      check('the temporary directory was removed', false, `${err instanceof Error ? err.message : String(err)}; it is still at ${base}`);
    }
  } else {
    preserved = { dir, base, finalSddl, error: restoreError || 'the restored ACL could not be read and verified' };
    check('the original ACL was restored and verified before cleanup (the directory was PRESERVED instead of deleted)', false, preserved.error);
  }
}

console.log('\n==== RESULT ====');
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok || c.detail === undefined ? '' : `\n      ${c.detail}`}`);
if (preserved) {
  const plan = planRecovery(originalSddl, preserved.finalSddl.startsWith('(') ? undefined : preserved.finalSddl, sid);
  console.log('\n==== DIRECTORY PRESERVED: ITS ORIGINAL ACL WAS NOT RESTORED AND VERIFIED ====');
  console.log(`path:           ${preserved.dir}`);
  console.log(`parent (temp):  ${preserved.base}`);
  console.log(`original SDDL:  ${originalSddl}`);
  console.log(`final SDDL:     ${preserved.finalSddl}`);
  console.log(`restore error:  ${preserved.error}`);
  if (plan.ok) {
    console.log('recovery, in an ELEVATED PowerShell. It removes ONLY the entries below, which are not in the original ACL and which the probe therefore added; no original entry, explicit or inherited, is touched:');
    for (const ace of plan.removes) console.log(`  ${ace}`);
    console.log(`  icacls.exe ${psq(preserved.dir)} ${plan.operations.join(' ')}`);
    console.log('then read the ACL back and compare it with the original SDDL above before deleting anything; only after they match, the temporary directory can be deleted:');
    console.log(`  Remove-Item -LiteralPath ${psq(preserved.base)} -Recurse -Force`);
    console.log(`if icacls reports access denied, take ownership first (this changes the owner, not the entries): takeown.exe /f ${psq(preserved.dir)} /r /d y`);
  } else {
    console.log('NO RECOVERY COMMAND IS GIVEN: a removal could destroy permissions that were in the original ACL, or could not undo what changed.');
    console.log(`reason: ${plan.reason}`);
    console.log('manual recovery: compare the original and final SDDL above (they are printed in full) and take out by hand ONLY the entries that appear in the final one and not in the original,');
    console.log('one entry at a time, in an elevated prompt, reading the ACL back after each step. Inherited entries (flag ID) are never to be removed. If an original entry is missing, it has to be');
    console.log('granted again from the original SDDL. The directory is a throwaway created by this probe; do not delete it until its ACL has been checked or you have decided it is not needed.');
  }
}
process.exitCode = preserved ? 3 : checks.every((c) => c.ok) ? 0 : 1;
