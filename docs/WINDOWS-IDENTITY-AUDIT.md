# Windows file identity and staged-file replacement: audit of `safe-file.ts`

Status: **analysis plus tests. Not verified on Windows.** (Addendum 2026-12-09: one correction to `removeRegularFileIfContent` in `src/`. Addendum 2026-12-12 (section 9): local Windows evidence for the 20 gate tests, and the symlink classification. Addendum 2026-12-12 (section 10): Windows-native junction, removal-race, ACL and reparse-point tests and the 43-test gate, **not yet run on Windows**.) The author had Linux (Node 22) only. Every statement about NTFS below is
labelled **[source]** (read in this repository), **[known]** (documented or widely observed platform behaviour, not re-verified here) or **[measure]**
(a question the new tests answer on a real Windows machine). `posixOnly` in `safe-file-retry-hardening.test.ts` is unchanged.

## 1. What `dev`, `ino` and `birthtimeNs` are (Node on NTFS) [known; confirmed by test "what dev, ino and birthtimeNs are"]
- `dev`: the 32-bit volume serial number. Two volumes can in principle share one; a file is identified by the pair.
- `ino`: the NTFS file reference: 48-bit MFT record index in the low bits, 16-bit sequence number in the high bits. The sequence number is bumped when
  a record is reused. It exceeds 2^53 as soon as the sequence number is 32 or more, so **only `{ bigint: true }` stats are safe** (the unit test shows
  a `Number` collapsing two adjacent references). `safe-file.ts` uses BigInt wherever it reads `dev`/`ino`; the two non-BigInt `stat` calls there only
  read `isFile()`/`isDirectory()`. ReFS has 128-bit ids; how Node reduces them to 64 bits is **[measure]** (the header comment says "truncated"; unverified).
- `birthtimeNs`: the NTFS CreationTime, 100 ns resolution. Hard links share `dev`, `ino` and creation time; rename keeps all three.

## 2. Reuse, sequence numbers, tunneling
- Delete and recreate usually lands on the same MFT index with sequence + 1, so `ino` differs [known; **measure**: the 300-cycle test records the
  histogram of sequence steps and asserts `sameFile` never says "same" on NTFS]. Wrap-around needs 65,536 reuses of one record.
- Tunneling (default 15 s, up to 1024 entries; registry `MaximumTunnelEntryAgeInSeconds`) gives a file re-created under the same name in the same
  directory the OLD creation time and short name. It does not touch the file reference [known]. **Consequence: for the "same pathname, rapid recreation"
  attack the creation time protects nothing; the sequence number alone does.** The header comment's "additional guard" is accurate; it is not a second
  independent guard in the one scenario that matters.
- `fs.stat`/`lstat` expose no sequence number separately, no 128-bit FileId, no delete-pending state and no tunneling flag: only the packed `ino`.

## 3. Can `sameFile()` tell a deleted-and-recreated file from the original on Windows?
On NTFS, **very probably yes, because of the sequence number, but this is an implementation property, not a documented contract**, and it has never been
run here. It cannot be claimed on FAT/exFAT (synthesized ids, tunneling applies) or on volumes reporting ino 0 or no creation time; those get no
recycled-id protection (already stated in the header). FAT-family volumes never reach the identity checks for files, because staging needs hard links
and fails closed. ReFS and SMB are **[measure]**. The old claim "has NOT been run on Windows" stays true until the new tests pass there.

Note on the code path: in `createFileByHardLink` the staged file's creating descriptor (`stage.fd`) is open during the link retries, so the staged file
there is pinned by that handle on Windows too (if Windows keeps a deleted record allocated while a handle is open: **[measure]**, W2). The unpinned
window is `replaceRegularFile`: its staged output file has no open handle during the rename retries (`pin()` returns null on win32). W1 and W4 target it.

## 4. Can a handle pin identity without blocking rename, cleanup or staging-directory removal?
Not assumed. [known, to be confirmed] libuv opens with read, write and delete sharing, so a Node descriptor should not block another rename or unlink,
and a Windows directory that holds an open file cannot itself be renamed (EPERM). Legacy (non-POSIX) delete semantics, used by other programs, would
leave a delete-pending name that blocks reuse of the name and `rmdir`. The test "handle semantics of a pin candidate" records, with a Node descriptor
open: rename away, rename over, link, unlink then recreate (and asserts the recreated file gets a different identity), rename of the containing
directory, unlink plus `rmdir`. It prints `pinAdoptableOnThisSystem`. A native addon or PowerShell/`fsutil` call would give the 128-bit FileId or a
no-share-delete handle, but needs dependencies or a process per check and adds its own race; neither is proposed.

**Proposal, only if that table shows every pin-relevant operation `ok` on NTFS, Node 22 and 24:** enable `pin()` on win32 behind a one-time self-test in a
fresh temp directory (open, unlink, recreate, `rmdir`); if the self-test fails for any reason, keep today's no-pin behaviour. Not implemented: it would be
code that was never run on the platform it targets.

## 5. Why `sameFile()` and the ino 0 rule were not changed
Requirement 8 (fail closed when identity cannot be established) argues for refusing `ino === 0n` in strict mode. `sameFile` is also used by
`src/integrations/lock.ts`, so that change would alter locking on Windows, which is out of scope. Suggested follow-up, to be approved separately: a
dedicated check at the identity capture points in `safe-file.ts` rather than in `sameFile`.

## 6. Tests (`test/safe-file-windows-identity.test.ts`, 16 tests)
Run everywhere: 3 (tunneled and recycled identities, BigInt necessity). Windows only: facts and fsutil cross-check; lstat/fstat/hard-link agreement;
300-cycle rapid recreation (asserted on NTFS only); tunneling observation; optional 16 s tunneling expiry (`GUARDSTACK_WINDOWS_SLOW=1`); handle
semantics; **W1** staged output deleted and recreated after a transient rename error; **W2** same after a transient link error; **W3** destination
recreated before discard; **W4** recreation before every retry; **E1/E2** a real second process holding the destination without delete sharing
(bounded retry and fail closed; retry through a 300 ms hold); creation over an existing file or dangling symlink.
When the attack cannot be staged (the delete or recreate itself fails), the test calls `skip`, so it can never count as a pass.

Linux results (Node 22.23.5): existing retry-hardening file 35/35 pass; new file 3 pass, 13 skipped. With `GUARDSTACK_WINDOWS_IDENTITY_FORCE=1`
(mechanics only, not evidence) 12 pass, 4 skipped, 0 fail; `tsc --noEmit` with the project's strict flags is clean.

## 7. To do on native Windows (Node 24, NTFS; then also ReFS/Dev Drive if available)
`node --import tsx --test --test-reporter=tap test/safe-file-windows-identity.test.ts test/safe-file-retry-hardening.test.ts`
Require: no test in the "win32" group skipped, W1 to W4 and E1/E2 passing, and keep the diagnostics (volume, sequence histogram, `pinAdoptable...`).
Only then consider narrowing `posixOnly`, and only for the tests W1 to W3 replay. Adding the new names to `scripts/assert-windows-evidence.mjs`
(and the count in `test/windows-evidence.test.ts`) is recommended after the first green run; it was not done here.

## 7. Addendum (2026-12-09): `removeRegularFileIfContent` dropped the creation time

`sameFile()` compares the creation time only when the identity it is given carries `birth` (or `birthtimeNs`), and only in strict mode (the default on
win32). `removeRegularFileIfContent()` built its identity as `{ dev, ino }`, so on Windows the pin, the look before and after the move and the check on
the moved file compared (dev, ino) only. The identity is now `{ dev, ino, birth: inspected.birthtimeNs }`. Tests: `test/safe-file-remove-birth-identity.test.ts`
(4 tests; they fail without the fix). They force strict mode on Linux by overriding `process.platform` for one call, which exercises the code path
only. **This is not Windows evidence and not complete Windows race protection**: tunneling still gives a recreated file the old creation time, and
Windows keeps no pin. `regularFileIdentity()` still returns (dev, ino) only; its callers (cache key, database client, guard log, state) use it for
existence and link checks, so it was left unchanged.

## 8. Addendum (2026-12-10): lock-owner records and Git hooks were read without `O_NOFOLLOW`

**Finding (reproduced on Windows by the project owner):** `readLockOwner()` opened `owner.json` with `O_NOFOLLOW`, a constant Windows does not define, so a
symbolic link there was followed and a valid owner record in an outside file was returned. Hard-linked records were accepted on every platform.
`inspectHook()` read the hook with an unbounded `readFileSync` before looking at what the path was.

**Change:** both now go through `readRegularFileBounded()` after an `lstat` (see `docs/integrations.md`). On Windows a link is refused by the `lstat` and by the
dev/ino plus creation-time comparison of the opened file with the inspected one, not by a no-follow open; no new dependency, no native code.
`removeRegularFileIfContent()` now hands its `identity` test seam a frozen copy, so a test callback cannot alter the identity the removal later checks.

**Tests:** `test/lock-owner-bounded-read.test.ts` (real file symlink, real hard link, junction or directory link, FIFO where supported, oversized, strict UTF-8)
and `test/hooks-inspect-safety.test.ts`. They were checked against the old behaviour by temporarily restoring it (on Linux with `O_NOFOLLOW` removed to
imitate Windows): the symlink, hard-link, FIFO and UTF-8 lock tests and 7 of 13 hook tests failed, and pass with the fix.

**Evidence status:** on Linux x64 only. **Not run on Windows by the author of this change.** The Windows CI step now runs the lock-owner file and requires two
tests, exactly once each and not skipped: `a symbolic link as owner.json is not followed, on every platform including Windows` and
`a hard-linked owner record in a lock directory is "owner unknown"`. If the Windows account cannot create a file symlink those tests skip and the gate fails:
that is an environment limitation to fix on the runner, never a pass. The Linux runs prove the logic and the mutation checks, and say nothing about NTFS
behaviour. Forcing `process.platform` to `win32` on Linux (used elsewhere in this audit to exercise code paths) was deliberately not used for these tests.

**Remaining Windows limits:** a junction is only seen as a link because Node reports it as one (`lstat`); other reparse points (cloud files, mount points of
other kinds) are classified by what Node reports for them. Hard-link detection needs NTFS or ReFS to report the real link count; FAT-family volumes cannot hold
hard links, so the check cannot fire there and nothing is claimed for them. The checks are not atomic (see `safe-file.ts`).

## 9. Addendum (2026-12-12): local Windows evidence, symlink classification, Windows-compatible race tests

**Local Windows evidence (owner-supplied; Windows x64, Node v24.16.0; a local run, not GitHub Actions; the date was not recorded).** All 20 tests the Windows
evidence gate requires passed: the 18 process-tree and ACL tests and the 2 lock-owner link tests of section 8 (`a symbolic link as owner.json is not followed, on
every platform including Windows`, `a hard-linked owner record in a lock directory is "owner unknown"`). The lock-owner, hook-inspection and safe-file focused
tests ran with the platform-specific skips that run reported (the totals and the skip list were not supplied and are not reproduced here). This **replaces**
"not run on Windows" in section 8 for those two lock-owner tests only; section 8 is kept as the record of what was known when it was written.
It does **not** establish: the complete Windows suite passing (a rerun is still required); the Windows-only tests of `safe-file-windows-identity.test.ts`
(W1 to W4, E1/E2, handle semantics), which section 7 still asks for on native Windows and which are not part of the gate; ReFS, SMB or Dev Drive; or a green
GitHub Actions run for the final migration commit.

**Symlink classification in `readRegularFileBounded` (`src/core/security/safe-file.ts`).** Where the open follows links (Windows has no `O_NOFOLLOW`) and the opened
file is not the one inspected, the path is now looked at once with `lstat` (never followed, never opened, never read): a confirmed symbolic link is reported as an
`UnsafeFileError` ("is a symbolic link", not retried); anything else, including a name that cannot be looked at, stays `FileChangedWhileReadingError`. The same
applies when the path turns into a link after the open (`verifyHeld`, read path only; the write paths are unchanged). The refusal was already decided by the
identity comparison, so the `lstat` only chooses the error class; the read still fails closed before any byte is read, from the descriptor or from the target.
`test/config-read-race.test.ts` proves it with a counter on `fs.readSync` (0 calls) and by checking that the target content never appears in the error.
Checked on Linux by simulating the following open with an `open` seam; **not run on Windows**.

**Race tests.** `test/config-read-race.test.ts` and `test/integrations-state-read-limits.test.ts` replaced files with rename-over, which Windows does not reliably
allow while a handle is open. They now use `replaceFile()` (`test/helpers.ts`): a temporary file, an unlink of the original and a rename into the vacant path on
Windows, a plain rename-over elsewhere. The swap callbacks are asserted to have completed, and a refusal counts only if it is the intended `UnsafeFileError`, not an
incidental `EPERM`/`EACCES`/`EBUSY`. The directory-swap test moves the original file out in `afterInspect`, swaps the directory, and restores the same file into the
new directory, so the file identity matches and only the directory identity check can refuse it (no directory holding an open file is renamed). These changes ran on
Linux (Node 22.23.5) only and **have not been run on Windows**.

## 10. Addendum (2026-12-12, M7): Windows-native link, junction, removal-race, ACL and reparse-point tests

**Status when written: Linux only. Not run on Windows** (section 12 records the owner-reported Windows results reported since). On Linux the Windows-only tests are skipped (a skip is not evidence), the junction tests run with an ordinary
symbolic link as the stand-in, and the removal-race tests run with the platform-neutral seams. The owner's earlier Windows runs (section 9, and the 2,311-test run reported
before this change) do not cover any test listed here.

What the new tests cover, and what they replace or add:

| Test file | Windows fact it covers | Replaces / adds |
|---|---|---|
| `test/state-dir-junction.test.ts` | `.guardian` as an explicit **junction** (no privilege needed, so a hostile repository can plant one on any account): planted, swapped in after verification, swapped in after `cache.db` was created, swapped in before corruption recovery; nothing outside is written or deleted | Windows counterpart of the POSIX-only `state-dir-permissions` and `state-dir-fail-closed` tests (fchmod, descriptors, 0700). `cache-state-dir.test.ts` meets a junction only on an account without the symlink privilege |
| `test/integrations-state-dir-link.test.ts` | The integrations record and log behind a linked `.guardian`, run once with `createDirectoryLink()` and, on Windows, once more with an explicit junction (names are prefixed `directory link:` and `junction:`) | Was skipped on Windows ("not run on Windows") |
| `test/integrations-log-read-retry.test.ts`, `test/integrations-state-read-limits.test.ts` | A symlinked log or record is refused at once and never retried | The platform skip was replaced by a capability skip (`fileSymlinksWork`, `hardLinksWork`) |
| `test/safe-file-remove-windows-native.test.ts` | Removal races that Windows survives **without a pin descriptor**: a symlink or a second hard link taking the name after the inspection or just before the move; nothing foreign is deleted, both names of a hard-linked file keep their content, no `.guardian-rm-*` name is left | Windows-native counterpart of `safe-file-remove-pin.test.ts` (POSIX only; the pin tests cannot simply be un-skipped, because the outcome differs: POSIX throws at the pin, Windows answers `foreign` or `content-changed` after moving the file aside and back) |
| `test/windows-acl-reparse.test.ts` | A key directory that is a junction into the workspace is refused; a directory that the local Users group (S-1-5-32-545) can read is refused, not only Everyone; an ACL that cannot be read is "not verified", never "private" | Gaps left by `cache-key-windows.test.ts`, which tests the ACL decision with SDDL strings and Everyone only |

The Windows evidence gate now requires 46 tests (18 process-tree and ACL, 2 lock-owner links, 20 links, junctions, removal races and the 16 s tunneling test, 3 ACL and
reparse-point tests, 1 positive ACL test in `test/integration-audit.test.ts`, 1 SQLite cache ACL fallback test in `test/cache-state-dir-windows-acl.test.ts`, 1 ACL inheritance test in `test/windows-acl-inheritance.test.ts`; the gate had 45 tests until the inheritance test joined it on 2026-12-16); see sections 12 to 14 for what has and has not been run on Windows. The tunneling test needs `GUARDSTACK_WINDOWS_SLOW=1`, which the CI step sets; run alone it is skipped and a skip fails the gate. The owner's separate
pass of the tunneling test (184/184) predates this change and is not part of the gate's evidence for it.

Still not covered, and not claimed: other reparse points (cloud files, mount points, an NTFS junction whose target is on another volume), ReFS, SMB and Dev Drive; the
Windows-only tests of `safe-file-windows-identity.test.ts` other than the tunneling test (W1 to W4, E1/E2, handle semantics), which stay outside the gate and need a
native Windows run; and the race windows that remain because Node has no handle-relative open. `integrations-state-log-safety.test.ts` and `config-delete-race.test.ts`
run on Windows without being part of the gate; only the FIFO test of the first is POSIX-only. `readLockOwner` and the other readers are unchanged: this addendum adds
tests and documentation, not product code.

## 11. Addendum (2026-12-13): the content is checked twice; Windows has no pin and no handle-based delete

`removeRegularFileIfContent()` now verifies the moved file's bytes a second time, immediately before the unlink and before each retried unlink (see
`docs/integrations.md`, "Identity-aware deletion"). On Windows this matters more than on POSIX, because there is no pin descriptor and a retry after a sharing violation can be
tens of milliseconds later. Identity (file id, creation time) says which file it is, not what it holds: a process with the file open can change it in place. The second check
sees such a change and keeps the file. It does **not** make the deletion atomic: a writer that holds the file open can still write between the last check and the unlink.
Closing that instant on Windows would need a handle-based delete (open with delete access, verify through the handle, dispose through the same handle), which Node does not
expose; it would be a native addition with its own build and platform cost, and was not made. **Status: Linux only; not run on Windows.** `test/safe-file-remove-windows-native.test.ts`
runs the changed code path and is required by the evidence gate.

## 12. Addendum (2026-12-13): Windows verification status of the 45-test gate

Three kinds of evidence are kept apart here. None of them is a GitHub Actions run.

**Owner-reported, local Windows x64, Node v24.16.0 (not CI; not run by the agent that prepared this snapshot; output not stored in this repository; dates not recorded):**

- the earlier **44-test** Windows evidence gate passed;
- the full Windows test suite after the cleanup-content recheck patch reported 2,361 tests: 2,273 passed, 0 failed, 88 skipped;
- the earlier version of the SQLite cache ACL fallback test (restored ACE list compared only) passed 1/1.

**Current status:**

- the gate at that date required **45** tests (the 44 above plus the SQLite cache ACL fallback test as a mandatory test), and the 45-test gate was **not verified on Windows** (it has since become the 46-test gate, section 14);
- the stricter version of the fallback test (original deny entries preserved and none added, control flags, comparison with an untouched sibling, create/read/delete of a file in the restored directory, inheritance of a new `cache.db`, and its refusal to run on a directory whose entries `restore()` would remove) has **not been verified on Windows**; the SDDL comparison rules it uses are unit-tested on every platform on synthetic strings (`test/acl-sddl.test.ts`), which says nothing about what `icacls.exe` does to a real directory;
- no GitHub Actions run of the exact latest snapshot has been observed;
- the earlier results do not establish release readiness for this snapshot.

**Agent-run, Linux only:** the gate script and its tests, the CI-workflow structure tests and the SDDL unit tests passed; the Windows-only tests were skipped or could not load. See `docs/QUALITY-AND-VERIFICATION.md` for the counts.

## 13. Addendum (2026-12-14): D: versus D:AI, the restore of the ACL test, and the content check of safe removal

Nothing in this addendum was run on Windows. Linux results are in `docs/QUALITY-AND-VERIFICATION.md`.

- **D: versus D:AI.** Section 12 and the owner-run showed the DACL of `.guardian` as `D:` before and `D:AI` after the restore. `AI` (SE_DACL_AUTO_INHERITED) marks a DACL written by the Windows security APIs; `P` (protected) is what blocks inheritance. The earlier statement that the change is "harmless" rested on the absence of `P` and is withdrawn: it was not observed for children that already exist or for a later change on the parent. `test/windows-acl-inheritance.test.ts` (Windows only; not part of the 45-test gate at that date, **required by the 46-test gate since 2026-12-16**, section 14; not run on Windows) builds two identical trees, normalizes one with the same restrict-and-restore, and compares existing children, new children, and the propagation of an inheritable grant made on the parent and of its removal. It does not cover tools that edit descriptors without automatic inheritance. If it fails on Windows, the original descriptor flags must be preserved instead; no production code is involved (the product never calls `icacls`).
- **Restore of the fallback test.** The restore is complete only when the restored SDDL has been read and compared with the original; the `finally` block restores again (3 attempts) and verifies; a failure prints the complete repair command (`/remove:d` and both `/remove:g`) with the original failure. The child `cache.db` is compared by entries and by DACL protection. Not run on Windows.
- **Content check of safe removal.** `movedFileHolds()` now looks at the descriptor again after reading (type, identity, link count, size, modification and change time) and reads a second time. On Windows `ctimeNs` is the NTFS change time; whether it and the other fields behave as assumed on NTFS was not observed. `test/safe-file-remove-windows-native.test.ts` (required by the gate) exercises the changed code and must be rerun on Windows. A failed check means the file is put back and kept, so a false alarm costs a kept file, never a deleted one. Still not atomic: a write after the last read is not seen.
- **Status.** The 45-test gate, the stricter fallback test and the new inheritance test are **not verified on Windows**; no GitHub Actions run of the exact latest snapshot has been observed.

## 14. Addendum (2026-12-16): the ACL inheritance test joins the gate (46 tests)

Nothing in this addendum was run on Windows.

- **Gate.** `scripts/assert-windows-evidence.mjs` exports `REQUIRED_WINDOWS_ACL_INHERITANCE` (1 test) and requires **46** named tests, each exactly once. `test/windows-acl-inheritance.test.ts` is the last file of the command of the "Windows evidence" step in `.github/workflows/ci.yml`, which runs with `GUARDSTACK_WINDOWS_SLOW=1`. A missing, skipped, TODO, failed or duplicated result fails the gate; the test is skipped off Windows, and a skip is not evidence.
- **What a pass would show, and what it would not.** It would show that, with real `icacls.exe`, the `D:` to `D:AI` normalization of a restored directory leaves the ACLs of existing and new children, and the propagation of an inheritable grant on the parent and of its removal, the same as in an untouched sibling tree. It would not cover tools that edit security descriptors without automatic inheritance. If it fails on Windows, the earlier claim about `AI` stays withdrawn and the original descriptor flags must be preserved instead.
- **Status.** The 46-test gate, and the inheritance test in particular, are **not verified on Windows**. On Linux the evidence command was run as a dry run: the gate found the inheritance test by name and reported it as skipped (see `CHANGELOG.md`, 2026-12-16). No GitHub Actions run of the exact latest snapshot has been observed.
