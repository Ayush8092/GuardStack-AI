import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { readSddls } from '../src/db/windows-acl.js';
import { explicitAcesFor, restoreBlockers, restoreProblems } from './acl-sddl.js';

// Real icacls.exe helpers shared by the Windows-only ACL tests (test/cache-state-dir-windows-acl.test.ts, test/windows-acl-inheritance.test.ts). Nothing here
// runs off Windows: the tests that import it skip themselves first. The SDDL comparison rules live in test/acl-sddl.ts and are unit-tested on every platform.

// The deny entry covers read-data, write-data, append-data and delete-child only. It leaves READ_CONTROL and WRITE_DAC alone, so the owner can always put the ACL
// back; SYSTEM and Administrators are also granted full control explicitly as a recovery path that does not depend on the current user.
export const DENIED_RIGHTS = '(OI)(CI)(RD,WD,AD,DC)';

export const icacls = (...args: string[]): void => {
  try {
    execFileSync('icacls.exe', args, { stdio: 'pipe', windowsHide: true });
  } catch (err) {
    const e = err as { message?: string; stdout?: Buffer; stderr?: Buffer };
    const output = `${e.stdout?.toString('utf8') ?? ''} ${e.stderr?.toString('utf8') ?? ''}`.trim().replace(/\s+/g, ' ').slice(0, 500);
    assert.fail(`icacls.exe ${args.slice(1).join(' ')} failed on the test directory: ${e.message?.split('\n')[0] ?? err}${output ? `; output: ${output}` : ''}`);
  }
};
export const privateDir = (dir: string, sid: string): void => {
  fs.mkdirSync(dir, { recursive: true });
  icacls(dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F');
};
// Leaves the directory readable only to SYSTEM and Administrators (explicit full control) and denies the current user data access to it.
// It refuses to touch a directory whose ORIGINAL DACL already has entries of its own for these trustees (restoreBlockers): restore() removes every such entry by SID,
// so it could not put those back. Nothing has been changed when it refuses.
export const restrict = (dir: string, sid: string): void => {
  const [original] = readSddls([dir]);
  assert.deepEqual(restoreBlockers(original as string, sid), [], `restrict() refuses ${dir}: it already has entries of its own that restore() would remove. SDDL: ${original}`);
  icacls(dir, '/grant', '*S-1-5-18:(OI)(CI)F', '/grant', '*S-1-5-32-544:(OI)(CI)F', '/deny', `*${sid}:${DENIED_RIGHTS}`);
};
// Undoes what restrict() added, and nothing else: the original entries, inherited or explicit, are never touched. That takes more than the deny entry and the two
// grants. When the current user already holds an INHERITED allow entry (the built-in Administrator account, SDDL alias LA, has an inherited full-control entry on a
// GitHub Actions runner), icacls writes an EXPLICIT copy of that entry with the denied rights taken out, e.g. (A;OICI;0x1f01b8;;;LA), when it applies the deny, and
// /remove:d does not remove it. Left in place it is an extra entry and the restored ACL is not the original. It is removed with /remove:g, only when it is there, and
// only because restrict() has established that the original DACL had no explicit entry of the current user (so this one cannot be an original). Inherited entries
// are never removed by icacls /remove, which is why the original inherited allow entry survives.
export const restore = (dir: string, sid: string): void => {
  const [current] = readSddls([dir]);
  const args = ['/remove:d', `*${sid}`, '/remove:g', '*S-1-5-18', '/remove:g', '*S-1-5-32-544'];
  if (explicitAcesFor(current as string, [sid], 'allow').length > 0) args.push('/remove:g', `*${sid}`);
  icacls(dir, ...args);
};

const wait = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Restores the ACL and VERIFIES it: the DACL is read back and must satisfy restoreProblems() against the one read before the restriction. A restore is never
// reported as done because icacls exited with 0. Retried (a transient sharing error, an antivirus scan holding the directory); returns null when the restored ACL
// was read and verified, otherwise what was wrong with the last attempt.
export const restoreAndVerify = (dir: string, sid: string, originalSddl: string, attempts = 3): string | null => {
  let last = 'no attempt was made';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      restore(dir, sid);
      const [restored] = readSddls([dir]);
      const problems = restoreProblems(originalSddl, restored as string);
      if (problems.length === 0) return null;
      last = `attempt ${attempt}: the restored ACL differs from the original: ${problems.join('; ')} [original ${originalSddl}] [now ${restored}]`;
    } catch (err) {
      last = `attempt ${attempt}: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (attempt < attempts) wait(200 * attempt);
  }
  return last;
};
