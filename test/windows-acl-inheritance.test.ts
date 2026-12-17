import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { currentUserSid, readSddls } from '../src/db/windows-acl.js';
import { daclFlags, explicitAcesFor, inheritanceProblems, inheritedAcesFor, restoreFailureReport } from './acl-sddl.js';
import { cleanup, workspace } from './helpers.js';
import { icacls, restoreAndVerify, restrict } from './windows-icacls.js';

// Is the "D:" -> "D:AI" change that a restrict-then-restore with icacls.exe makes to a directory harmless for INHERITANCE? Absence of the protected flag (P) does not
// prove it: AI (SE_DACL_AUTO_INHERITED) is the marker the Windows security APIs use for a DACL that took part in automatic inheritance, and the question is whether
// a directory carrying it still passes later changes on to the children that already exist, and gives new children the same entries as an untouched one.
// This test does not assume the answer. It builds two identical trees under one parent, normalizes one of them (the same restrict() and restore() as
// test/cache-state-dir-windows-acl.test.ts), and compares it with the untouched one:
//   1. EXISTING children (a file, a subdirectory and a file inside it, all created before the change): the same entries and the same DACL protection as before and
//      as their untouched counterparts;
//   2. NEW children (created afterwards): the same entries and protection as the new children of the untouched tree;
//   3. a later change on the PARENT (an inheritable grant to S-1-5-4) must reach every object of BOTH trees, existing and new, and removing it must remove it
//      everywhere. If it reaches the untouched tree but not the normalized one, the normalization changed propagation and this test fails;
//      if it reaches neither, the environment cannot show the property and the test fails as invalid rather than pass.
// It does NOT cover tools that edit security descriptors without automatic inheritance (SetFileSecurity and the like), which treat AI and AR differently.
// Real icacls.exe, Windows only (skipped elsewhere; a skip is not evidence). REQUIRED by the Windows evidence gate (REQUIRED_WINDOWS_ACL_INHERITANCE in scripts/assert-windows-evidence.mjs, 1 of the 46 tests): a skipped, missing, duplicated or failed run fails the gate. Keep backslashes and '#' out of its name: the TAP reporter escapes both. It has not been run on Windows by the agent that prepared this snapshot: run it with
//   node --import tsx --test --test-reporter=spec test/windows-acl-inheritance.test.ts
// If it fails on Windows, the documentation claim about AI must be withdrawn and the original descriptor flags preserved instead (see docs/QUALITY-AND-VERIFICATION.md).

const real = process.platform === 'win32' ? false : 'these tests use the Windows ACL tools';
const MARKER = 'S-1-5-4'; // INTERACTIVE: read access is harmless, it is on a temporary directory only, and SDDL writes it as IU

after(cleanup);

type Tree = { dir: string; file: string; sub: string; deep: string };
const build = (parent: string, name: string): Tree => {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'existing.txt');
  fs.writeFileSync(file, 'x');
  const sub = path.join(dir, 'existing-sub');
  fs.mkdirSync(sub);
  const deep = path.join(sub, 'deep.txt');
  fs.writeFileSync(deep, 'x');
  return { dir, file, sub, deep };
};
const paths = (t: Tree): string[] => [t.dir, t.file, t.sub, t.deep];
const LABELS = ['directory', 'existing file', 'existing subdirectory', 'file in the existing subdirectory'];

test('real Windows: the D: -> D:AI normalization of a restored directory changes neither the ACLs of its existing and new children nor the propagation of a later change on the parent', { skip: real }, (t) => {
  const base = workspace({}, 'guardian-acl-inherit-');
  const parent = path.join(base, 'parent');
  const sid = currentUserSid();
  let restricted = false;
  let originalSddl = '';
  let touched: Tree | undefined;
  let failure: unknown;
  try {
    fs.mkdirSync(parent);
    touched = build(parent, 'touched');
    const control = build(parent, 'control');
    const beforeTouched = readSddls(paths(touched));
    const beforeControl = readSddls(paths(control));
    originalSddl = beforeTouched[0] as string;
    t.diagnostic(`original ACL of the directory (SDDL): ${originalSddl}`);
    const direct = [...explicitAcesFor(originalSddl, [sid], 'deny'), ...explicitAcesFor(originalSddl, ['S-1-5-18', 'S-1-5-32-544'])];
    assert.deepEqual(direct, [], `the test cannot restore this directory exactly: it already has entries of its own that restore() would remove. SDDL: ${originalSddl}`);

    // The normalization under test: exactly the restrict-then-restore of the cache fallback test, verified by reading the restored DACL back.
    restricted = true;
    restrict(touched.dir, sid);
    const failed = restoreAndVerify(touched.dir, sid, originalSddl);
    assert.equal(failed, null, `the ACL could not be restored and verified: ${failed}`);
    restricted = false;

    const afterTouched = readSddls(paths(touched));
    t.diagnostic(`restored ACL of the directory (SDDL): ${afterTouched[0]}`);
    t.diagnostic(`DACL flags of the directory: before [${daclFlags(originalSddl).join(',')}], after [${daclFlags(afterTouched[0] as string).join(',')}]; untouched sibling [${daclFlags(beforeControl[0] as string).join(',')}]`);
    assert.equal(daclFlags(afterTouched[0] as string).includes('P'), false, 'the normalized directory must not have become protected');

    // 1. existing children: unchanged by the normalization, and equal to their untouched counterparts
    const afterControl = readSddls(paths(control));
    LABELS.forEach((label, i) => {
      assert.deepEqual(inheritanceProblems(beforeTouched[i] as string, afterTouched[i] as string), [], `${label}: its ACL changed through the restrict and restore\n before: ${beforeTouched[i]}\n after:  ${afterTouched[i]}`);
      assert.deepEqual(inheritanceProblems(afterControl[i] as string, afterTouched[i] as string), [], `${label}: differs from the untouched sibling\n untouched: ${afterControl[i]}\n touched:   ${afterTouched[i]}`);
    });

    // 2. new children, created after the normalization (the control tree gets the same ones)
    const fresh = (tree: Tree): { file: string; dir: string; inner: string } => {
      const file = path.join(tree.dir, 'new.txt');
      fs.writeFileSync(file, 'x');
      const dir = path.join(tree.dir, 'new-sub');
      fs.mkdirSync(dir);
      const inner = path.join(dir, 'inner.txt');
      fs.writeFileSync(inner, 'x');
      return { file, dir, inner };
    };
    const newTouched = fresh(touched);
    const newControl = fresh(control);
    const freshPaths = (n: { file: string; dir: string; inner: string }): string[] => [n.file, n.dir, n.inner];
    const freshLabels = ['new file', 'new subdirectory', 'file in the new subdirectory'];
    const freshTouched = readSddls(freshPaths(newTouched));
    const freshControl = readSddls(freshPaths(newControl));
    freshLabels.forEach((label, i) => {
      assert.deepEqual(inheritanceProblems(freshControl[i] as string, freshTouched[i] as string), [], `${label} created in the normalized directory differs from the one in the untouched sibling\n untouched: ${freshControl[i]}\n touched:   ${freshTouched[i]}`);
    });

    // 3. a later change on the PARENT must propagate to existing and new objects of both trees, and its removal too
    const everything = [...paths(touched), ...freshPaths(newTouched), ...paths(control), ...freshPaths(newControl)];
    const names = [...LABELS.map((l) => `touched ${l}`), ...freshLabels.map((l) => `touched ${l}`), ...LABELS.map((l) => `untouched ${l}`), ...freshLabels.map((l) => `untouched ${l}`)];
    icacls(parent, '/grant', `*${MARKER}:(OI)(CI)R`);
    let reached = readSddls(everything);
    const controlStart = LABELS.length + freshLabels.length;
    const controlMissed = names.slice(controlStart).filter((_, i) => inheritedAcesFor(reached[controlStart + i] as string, [MARKER]).length === 0);
    assert.deepEqual(controlMissed, [], `INVALID TEST: the change on the parent did not reach the UNTOUCHED tree either (${controlMissed.join(', ')}), so this environment cannot show whether the normalization matters`);
    const missed = names.slice(0, controlStart).filter((_, i) => inheritedAcesFor(reached[i] as string, [MARKER]).length === 0);
    assert.deepEqual(missed, [], `the change on the parent reached the untouched tree but NOT these objects of the normalized one: ${missed.join(', ')}. The D:AI normalization changed inheritance propagation`);
    for (let i = 0; i < controlStart; i++) {
      assert.deepEqual(inheritanceProblems(reached[controlStart + i] as string, reached[i] as string), [], `${names[i]}: differs from its untouched counterpart after the parent changed`);
    }
    icacls(parent, '/remove:g', `*${MARKER}`);
    reached = readSddls(everything);
    const lingering = names.filter((_, i) => inheritedAcesFor(reached[i] as string, [MARKER]).length > 0);
    assert.deepEqual(lingering, [], `removing the entry from the parent did not remove it from: ${lingering.join(', ')}`);
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    let problem = '';
    if (restricted && touched) {
      const failed = restoreAndVerify(touched.dir, sid, originalSddl);
      if (failed !== null) problem = restoreFailureReport(touched.dir, sid, failed);
    }
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch (err) {
      problem ||= `could not remove the temporary directory ${base}: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (problem) throw new Error(failure === undefined ? problem : `${problem}; the test had already failed with: ${failure instanceof Error ? failure.message : String(failure)}`);
  }
});
