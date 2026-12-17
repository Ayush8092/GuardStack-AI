# GuardStack AI — Quality and Verification

This document summarizes the implementation scope, available verification evidence,
known limitations, and outstanding validation required for GuardStack AI.

It distinguishes tests actually executed against the migration workspace from
historical results and checks that have not yet been performed.

## 1. Verification scope

GuardStack AI is a privacy-first, local-first code intelligence and validation
tool. It provides a CLI and local MCP server to help AI coding assistants
understand existing code, reuse relevant implementation patterns, optimize
prompts, and validate code changes.

This report describes the migration workspace on branch
`migration/guardstack-ai-complete`, based on repository commit
`f3ef90e8e9bdbabdf077c1f2057e98d29835c098`.

Test results apply to the specific working-tree snapshots described in each
section. They must not be interpreted as proof that every platform, integration,
or production environment has been validated.

## 2. Implemented milestone scope

### M1 — Analysis accuracy and code-quality detection

Implemented capabilities include AST-based analysis, duplicate detection,
import and export analysis, structural and near-duplicate detection, and
additional code-quality and abstraction-bloat rules.

Accuracy evidence is documented separately in [ACCURACY.md](ACCURACY.md).

### M2 — Staged diff guard

Implemented capabilities include staged-change analysis, Git hook installation,
policy enforcement, partial-analysis handling, and validation of staged changes.

The default partial-analysis policy is fail-closed (`block`). See
[pre-commit-guard.md](pre-commit-guard.md).

### M3 — Context intelligence and prompt optimization

Implemented capabilities include reusable-code retrieval, codebase context
generation, ranking, context compression, token accounting, and prompt
refinement.

See [context-intelligence.md](context-intelligence.md).

### M4 — Workspace maturity intelligence

Implemented capabilities include workspace maturity classification,
configuration overrides, and architectural-drift analysis.

See [maturity.md](maturity.md).

### M5 — Architecture graph and visualization

Implemented capabilities include dependency graph generation, unresolved and
external dependency reporting, complexity information, no-importer leads,
and an HTML visualization.

The graph schema and its limitations are documented in
[graph-schema.md](graph-schema.md) and [architecture-graph.md](architecture-graph.md).

Known limitations include simplified runtime-load detection, incomplete import
metadata for some edge types, bounded graph output, and unmeasured behaviour
on large real-world repositories.

### M6 — AI client integrations

Implemented capabilities include integration setup and removal workflows,
client configuration management, managed instruction blocks, hooks, and MCP
configuration support.

See [integrations.md](integrations.md).

Implementation and automated regression tests do not establish compatibility
with every version or installation of an external AI client. The real-client
validation status is described in Section 8.

### M7 — Integration, reliability, security, and release hardening

Implemented work includes cross-feature regression coverage, packaging checks,
MCP lifecycle checks, filesystem and process-safety hardening, and security
regression tests.

The evidence below describes the checks actually executed. It does not imply
that every supported operating system, filesystem, AI client, or deployment
configuration has been tested.

## 3. Earlier migration-workspace verification (historical; current results: "Verification status as of 2026-12-16" in this section 3)

The following results were recorded from the migration workspace after
dependencies were installed successfully. **They are historical**: they predate the
2026-12-16 gate changes and are not the current figures.

| Check | Result |
|---|---|
| Full automated test suite | 2,099 tests |
| Passed | 2,034 |
| Failed | 0 |
| Skipped | 65 |
| TypeScript typecheck | Passed |
| Production build | Passed |
| Build manifest | 133 source files / 133 compiled files |
| Package smoke test | Passed |
| Dependency installation | `npm ci` completed |
| Dependency audit during installation | 0 vulnerabilities reported |

The test arithmetic is consistent:

`2,034 passed + 0 failed + 65 skipped = 2,099 tests`

Skipped tests are not counted as passes. They include platform-, environment-,
capability-, and optional-dependency-dependent cases. A complete per-test
reconciliation of all 65 skips has not been established in this report.

The package smoke test exercised package contents and exclusions, clean
installation from the tarball, Windows CLI launchers, installed CLI commands,
MCP stdio initialization and tool calls, shutdown, and process cleanup.

These results are evidence for the migration workspace run. They are not a
GitHub Actions result and do not independently establish cross-platform
compatibility.

### Whole-project audit run (2026-12-09, Linux x64, Node v22.23.5 only)

| Check | Result |
|---|---|
| TypeScript typecheck / production build / `verify:dist` | Passed (133 source / 133 compiled files) |
| Package smoke test (`node scripts/pack-smoke.mjs`) | Passed (clean install of the tarball, installed CLI, MCP stdio) |
| Full suite (`node scripts/test-by-file.mjs`, 183 files) | 2,281 tests: 2,241 passed, 1 failed, 39 skipped, 0 cancelled |

The one failure is `repo-hygiene.test.ts` (a gitignored `code-guardian-ai-0.3.1.tgz` is present in the working folder; it is not tracked and not packaged).
Skips (39): 13 `safe-file-windows-identity`, 12 `process-safety-windows`, 6 `cache-key-windows` (Windows only); 3 `graph-m5-browser` (Playwright not
installed); 1 `gitignore-problems`, 1 `hardening`, 1 `incomplete-audit` (the run was as root, so permissions cannot make a file unreadable or a workspace
read-only); 2 `audit-hardening` (one macOS only, one Windows only). **Nothing was run on Windows or macOS**, and no test result here is evidence for them.

### Windows security-audit fixes run (2026-12-10, Linux x64, Node v22.23.5 only)

Changes verified: lock-owner records and Git hooks read through `readRegularFileBounded` (symlink, hard link, FIFO, oversize, strict UTF-8), the Windows
evidence gate extended to the lock-owner tests, and the frozen identity seam. **Nothing here was run on Windows or macOS.**

| Check | Result |
|---|---|
| TypeScript typecheck / production build / `verify:dist` | Passed (133 source / 133 compiled files) |
| Focused: `lock-owner-bounded-read` (13), `hooks-inspect-safety` (13), `windows-evidence` (14), `ci-workflow` (6), `release-gate`, `m6-state-lock`, `m7-lock-pid-namespace`, `safe-file-remove-*` | Passed, 0 skipped |
| Full suite, run in four batches of the 184 test files | 2,307 tests: 2,224 passed, 44 failed, 39 skipped, 0 cancelled |
| Package smoke test (`node scripts/pack-smoke.mjs`) | Passed on linux-x64, Node v22.23.5 (clean install of the tarball, installed CLI, MCP stdio, global install) |
| Windows evidence gate | **Not run on Windows.** On Linux with `--allow-non-windows` it reports exactly the 18 Windows-only tests as skipped; the 2 lock-owner tests ran and passed |

The 44 failures are not caused by this change: the same 44 fail with the original three source files restored. 43 are tests that run a real `git commit`
through an installed hook or read repository-level git configuration (`hook*.test.ts`, `git-config-guard`, `guard-bypass-log-safety`); the git of the
verification sandbox ignores a repository's hooks and most of its settings, so they cannot run there. They are **not run, not passed**, and must be run on a
machine with ordinary git. One is `repo-hygiene.test.ts` (an untracked `code-guardian-ai-0.3.1.tgz` is in the working folder; resolved afterwards, see the 2026-12-12 section below). The 39 skips are the same
Windows-only, Playwright, root-user and macOS-only skips as in the previous run; they are not passes.

Mutation checks (not Windows evidence): with the old unbounded read restored, 7 of 13 hook tests fail; with the old open (no `O_NOFOLLOW`, no hard-link
or UTF-8 check) restored, 5 of 13 lock-owner tests fail.

Windows evidence the CI step now requires (20 tests, each exactly once, none skipped): the 18 process-tree and ACL tests listed in Section 4, plus the lock-owner
symlink and hard-link tests. The publish workflow is unchanged: `scripts/assert-ci-success.mjs` still requires a successful six-job CI run for the exact
commit and a successful step whose name starts with "Windows evidence". Until that step has run green on Windows for this change, the Windows claims about
lock-owner links are implemented and gated, not observed. Record, when it runs: Node version, architecture, file system type, exact counts, skips, failures.

### Windows local evidence for the lock-owner and hook fixes (owner-supplied, local run; Windows x64, Node v24.16.0)

This is a **local** run by the project owner. It is **not** a GitHub Actions run, and the date of the run is not recorded in the files supplied with this
change. The 2026-12-10 section above stays as it was written: it describes what was verified on Linux then. The Windows result is recorded here, next to it, not
merged into it.

| Check | Result (local, Windows x64, Node v24.16.0) |
|---|---|
| The 20 required Windows evidence tests (18 process-tree and ACL tests + the 2 lock-owner link tests) | **All 20 passed**, as reported by the owner |
| Lock-owner, hook-inspection and safe-file focused tests | Ran, with the platform-specific skips that run reported. The per-file totals and the skip list were not supplied, so they are **not** reproduced here |
| Complete Windows test suite | **Not claimed.** It still requires a successful rerun, including the two race-test files and `repo-hygiene.test.ts` as changed below |
| GitHub Actions for the final migration commit | **Not verified.** No Actions run for that commit is recorded here |

What this does not show: that the full suite passes on Windows; that the CI step named "Windows evidence ..." has gone green on a runner for the final commit
(`scripts/assert-ci-success.mjs` still requires it for the exact release commit); anything about macOS; real AI-client behaviour.

### Race tests, symlink classification and tarball hygiene (2026-12-12, Linux x64, Node v22.23.5 only)

Changes: the two filesystem race tests no longer rename over an open or existing name on Windows (`replaceFile()` in `test/helpers.ts`: temporary file, unlink of
the original, rename into the vacant path; plain rename-over on POSIX); the parent-directory swap test now moves the original file out in `afterInspect`,
swaps the directory and restores the original file, so only the directory identity check can refuse it; `readRegularFileBounded` reports a path that has become
a symbolic link as an `UnsafeFileError` ("is a symbolic link", not retried) instead of "changed while it was being read", and the tests show that no byte of the
target is read; `test/repo-hygiene.test.ts` allows exactly `code-guardian-ai-0.3.1.tgz` at the repository root with SHA-256
`eab8c5552c4746b5cfce9ffe8e845e11aa95bc8b97f279eedf72e6cee611f2d1` and still rejects every other tarball, a copy elsewhere and a file with other content.
**These test changes were written to be Windows-compatible but have not been run on Windows.** The Windows rerun above is what will show that.

| Check | Result |
|---|---|
| TypeScript typecheck / production build / `verify:dist` | Passed (133 source / 133 compiled files) |
| `config-read-race` + `integrations-state-read-limits` | 49 tests: 49 passed, 0 failed, 0 skipped |
| `repo-hygiene` | 5 tests: 5 passed, 0 failed, 0 skipped |
| `lock-owner-bounded-read` + `hooks-inspect-safety` + `hooks-staging-link` | 29 tests: 29 passed, 0 failed, 0 skipped |
| safe-file group (5 files) | 84 tests: 71 passed, 0 failed, 13 skipped (all `safe-file-windows-identity`: Windows only or `GUARDSTACK_WINDOWS_SLOW`/second-process tests) |
| Windows evidence gate on Linux (`--allow-non-windows`) | Fails by design: the 18 Windows-only tests are skipped (not evidence); the 2 lock-owner tests ran and passed. Without the flag it exits with "NOT RUN: this is linux" |
| Full suite, run file by file (`scripts/test-by-file.mjs`), 184 files | 2,311 tests: 2,229 passed, **43 failed**, 39 skipped, 0 cancelled |

The 43 failures are in `git-config-guard` (3), `guard-bypass-log-safety` (1), `hook-bypass-broken-config` (2), `hook-e2e-guard` (16), `hook-failclosed` (8),
`hook-worktree` (4) and `hook` (9). The cause is the environment: the git of the verification sandbox prints that it ignores a repository's hooks and most of its
settings, so a `git commit` through an installed hook is never blocked. They are **not run, not passed**, and must be run on a machine with ordinary git.
The 39 skips: 13 `safe-file-windows-identity`, 12 `process-safety-windows` and 6 `cache-key-windows` (Windows only); 3 `graph-m5-browser` (Playwright not installed);
1 `incomplete-audit` (needs a non-root POSIX user; this run was root); 1 `hardening` (read-only workspace test, skipped as root); 1 `gitignore-problems`
(permissions cannot make a file unreadable as root); 2 `audit-hardening` (one macOS only, one Windows only). A skip is not a pass.
Mutation check (not Windows evidence): with the symlink classification removed, the 2 new symlink tests of `config-read-race` fail.

### Windows security coverage audit, M7 (2026-12-12, Linux x64, Node v22.23.5 only)

Changes: tests, the Windows evidence gate, `ci.yml` and documentation only; no file of `src/` changed. New tests: `state-dir-junction` (6), `safe-file-remove-windows-native`
(10), `windows-acl-reparse` (3). Extended tests: `integrations-state-dir-link` (junction variant on Windows), `integrations-log-read-retry` and
`integrations-state-read-limits` (capability skips instead of platform skips). The gate (`scripts/assert-windows-evidence.mjs`) required 43 tests when first written (up from 20; 44 once the positive ACL test below was added, **45** with the SQLite cache ACL fallback test, **46** since 2026-12-16 with the ACL inheritance test): the 18
process-tree and ACL tests, the 2 lock-owner link tests, 20 link, junction, removal-race and tunneling tests, and 3 ACL and reparse-point tests.
**Status as of 2026-12-13 (historical):** the owner reported (local Windows x64, Node v24.16.0; not CI, not agent-run) that the earlier 44-test gate passed on Windows. The **45-test** gate was **not** run on Windows, and no GitHub Actions run had been observed; see "Verification status as of 2026-12-13" below. The gate is 46 tests since 2026-12-16; its status is in "Verification status as of 2026-12-16" below.

| Check | Result |
|---|---|
| TypeScript typecheck / `verify:dist` | Passed (`dist/` matches `src/`; no source change) |
| Full suite, run file by file (`scripts/test-by-file.mjs`), 187 files | 2,335 tests: 2,251 passed, **43 failed**, 41 skipped, 0 files that did not run |
| Evidence files on Linux (9 files, plus the integrations link file with `process.platform` set to win32) | 22 of the 43 required tests (of the gate as it was then) ran once and passed; the other 21 were skipped (Windows only) |
| Windows evidence gate on Linux (`--allow-non-windows`) | Fails by design with 21 "was skipped" problems: 18 process-tree and ACL, the 16 s tunneling test, and the 2 real-ACL tests of `windows-acl-reparse` |

The 43 failures are the same tests as in the 2026-12-12 run above: `git-config-guard` (3), `guard-bypass-log-safety` (1), `hook-bypass-broken-config` (2),
`hook-e2e-guard` (16), `hook-failclosed` (8), `hook-worktree` (4) and `hook` (9). They were reproduced on the unpatched project and on the patched project with the
identical set of failing names. The cause is the environment: the sandbox git is wrapped by a library that ignores repository hooks (a pre-commit hook that exits 1 still
lets `git commit` through, and git prints that it ignores hooks). They are **not run, not passed**, and must be run on a machine with ordinary git. The 41 skips are the
39 of the earlier run plus the 2 real-ACL tests of `windows-acl-reparse`. A skip is not a pass.

Added afterwards: `test/integration-audit.test.ts` has a Windows-only positive test, `real Windows: a private key directory next to the workspace is accepted and
the key is written there, not in the workspace`. It sets a private ACL with the real `icacls.exe` (current user, SYSTEM, Administrators; inheritance removed), reads the
SDDL back, requires the production `checkWindowsAcls()` (not stubbed) to accept it, and checks that `loadMachineKey()` writes a 32-byte `cache-key` beside the
workspace and none inside it. It fails with the tool's message if the ACL cannot be set or read. It is now **required by the Windows evidence gate** (`REQUIRED_WINDOWS_ACL_POSITIVE`; `test/integration-audit.test.ts` is run by the "Windows evidence" step, with
`GUARDSTACK_WINDOWS_SLOW=1` unchanged), which made the gate 44 tests (45 since the SQLite cache ACL fallback test); on Linux it is skipped, and a skip fails the gate. Linux check of the 44-test gate with the same
evidence files (`--allow-non-windows`): 22 of the 44 required tests ran and passed, the other 22 are skipped (Windows only), so it fails by design; fixtures with the new
test omitted, skipped, failed or duplicated each fail with exactly that problem. **Owner-run Windows verification, not CI** (project owner's Windows x64 machine;
the output itself is not stored in this repository): the new test passed; `test/integration-audit.test.ts` gave 7 passed, 1 expected POSIX-only skip, 0 failures;
`test/windows-acl-reparse.test.ts` gave 3 passed, 0 skipped, 0 failures; the SDDL showed a protected DACL granting access only to SYSTEM, Administrators and the current
user; the key was created outside the workspace. **Still not observed: the complete 45-test gate on Windows, and any GitHub Actions run.** To read the SDDL yourself, run
`node --import tsx --test --test-reporter=spec test/integration-audit.test.ts` and read the `ACL of the sibling state directory (SDDL)` line of its output.

Windows rerun required (PowerShell; `cmd /c` is used for the redirect because Windows PowerShell 5.1 writes redirected output as UTF-16, which the gate cannot parse):

```powershell
npm ci --ignore-scripts
npm run typecheck
npm run build
node --import tsx --test test/ci-workflow.test.ts test/windows-evidence.test.ts
$env:GUARDSTACK_WINDOWS_SLOW = "1"
$tap = "$env:TEMP\windows-evidence.tap"
cmd /c "node --import tsx --test --test-reporter=tap test/process-safety-windows.test.ts test/cache-key-windows.test.ts test/lock-owner-bounded-read.test.ts test/state-dir-junction.test.ts test/integrations-state-dir-link.test.ts test/integrations-log-read-retry.test.ts test/safe-file-remove-windows-native.test.ts test/safe-file-windows-identity.test.ts test/windows-acl-reparse.test.ts test/integration-audit.test.ts test/cache-state-dir-windows-acl.test.ts > %TEMP%\windows-evidence.tap 2>&1"
node scripts/assert-windows-evidence.mjs $tap
Remove-Item Env:GUARDSTACK_WINDOWS_SLOW
node scripts/test-by-file.mjs
npm run verify:dist
```

### Windows ACL fallback of the SQLite cache (2026-12-13; test only; the stricter form is **not run on Windows**)

`test/cache-state-dir-windows-acl.test.ts` (Windows only, skipped elsewhere; **required by the evidence gate since 2026-12-13**, which makes it 45 tests) pins the contract when Windows denies the current user access to `.guardian`
through an ACL: `openDb()` returns an in-memory database, no `cache.db`, `-wal`, `-shm` or `-journal` is created, nothing is written outside the workspace and the test's own key
directory, and after the ACL is restored the next `openDb()` is file-backed. Note for readers of `src/db/client.ts`: on Windows `prepareStateDir()` cannot see such a denial itself
(`fs.accessSync` checks the read-only attribute, not the ACL, and `tightenStateDir()` does nothing there); the fallback happens when the cache file cannot be created or opened. The
test asserts the observable result, not which step noticed. It reports the original, restricted and restored SDDL as test diagnostics. Run it with
`node --import tsx --test --test-reporter=spec test/cache-state-dir-windows-acl.test.ts`.

**Owner-run on Windows x64, Node 24.16.0 (not CI):** the test passed 1/1, zero failures or skips, in its earlier form (restored ACE list compared with the original, sorted).
Its output showed the original DACL as `D:` and the restored one as `D:AI`. Review: `AI` is SE_DACL_AUTO_INHERITED, a control flag that the Windows security APIs (and so `icacls`)
set on every DACL they write; a directory the kernel created from its parent's ACL usually does not have it. An access check evaluates the ACE list, not that flag, and the
protected flag `P` is absent before and after, so `.guardian` was not cut off from its parent. **Correction of 2026-12-14:** this earlier text went on to call the difference "an
intentional, harmless normalization". That is withdrawn. The absence of `P` shows that inheritance is not blocked; it does not show that a directory carrying `AI` still passes
later changes made on its parent on to children that already exist, or gives new children the same entries, and the owner-run did not look at children. The test checks
protection unchanged, no flag lost, `AI` the only flag that may be added, the order of the entries kept if the original had a deny entry, the restored directory equal to an untouched
sibling created beside it (entries and protection), a file created, read and deleted in it, and a `cache.db` created in it with the same entries and the same protection as the sibling's.
Propagation is observed by the new `test/windows-acl-inheritance.test.ts` (see the 2026-12-14 section below), which has **not been run on Windows**. Until it passes there the
normalization is **unproven** for propagation; no production code writes an ACL with `icacls`, so it concerns the test's own cleanup only.

**Correction of 2026-12-13 (restore assertions).** The test accepted an original DACL with a deny entry but then asserted unconditionally that no deny entry remained. Now the deny
entries after the restore must equal the original ones (a legitimate original deny entry is kept, none is introduced), and the check that the restriction took effect requires a
deny entry for the current user that the original did not have (the earlier check passed for any deny entry). Before changing anything the test stops if `.guardian` already has
entries of its own for SYSTEM or Administrators or a deny entry for the current user, because `restore()` would remove them. A failed restore reports the complete repair command
(`icacls "<dir>" /remove:d *<sid> /remove:g *S-1-5-18 /remove:g *S-1-5-32-544`) together with the test's own failure. The SDDL comparison rules live in `test/acl-sddl.ts` and are
unit-tested on every platform on synthetic SDDL strings (`test/acl-sddl.test.ts`: 10 tests when written, 19 since 2026-12-14); that shows how SDDL text is compared, **not** what Windows does to a directory.
**The stricter form has not been run on Windows**, and the SDDL restoration logic still requires Windows validation.

### Correction pass of 2026-12-14 (Phase A: focused Linux tests only; supersedes the "agent-run" row of the 2026-12-13 table below)

Changed: `src/core/security/safe-file.ts` (`movedFileHolds()`: descriptor looked at again after the read, second read; seam `afterContentRead`), `test/cache-state-dir-windows-acl.test.ts`
(restore marked complete only after the restored SDDL is read and verified; `finally` retries and verifies; complete repair command; child `cache.db` protection compared), `test/acl-sddl.ts`
(DACL ends at the SACL, also when the DACL is empty; balanced ACE parsing; new helpers), `test/ci-workflow.test.ts` (two source assertions follow the new structure and are stricter).
New: `test/windows-icacls.ts` (shared real-`icacls` helpers, not a test file), `test/windows-acl-inheritance.test.ts` (Windows only, not part of the gate), `test/safe-file-content-verify-race.test.ts`
(7 tests). `test/acl-sddl.test.ts` grew from 10 to 19 tests.

**Defects found by reading the code, with the evidence for each.** (1) `acl-sddl.ts`: `daclFlags` read up to the first `(` after `D:`, so for an empty DACL followed by a SACL it returned the SACL's flags;
the new unit tests pin the empty-DACL-plus-SACL cases. (2) `movedFileHolds()` trusted one read with no later look at the descriptor; with the new checks disabled, three of the seven new tests fail (a same-size rewrite
during the last check, during the check before a retried unlink, and a rewrite whose metadata looks unchanged). (3) the ACL test cleared its "restore needed" flag before reading the restored DACL; this is a logic
defect fixed by construction and pinned by a source assertion in `test/ci-workflow.test.ts` (the flag is cleared in exactly one place, after the comparison); the Windows behavior itself is not observed.

**Limits that remain.** The content check is still not an atomic content-conditional delete (Node has none). Timestamps have limited resolution, so a same-size write inside one tick that is undone before the second
read is not seen; a write after the last read is not seen at all. `D:` versus `D:AI` is unproven for propagation until `test/windows-acl-inheritance.test.ts` passes on Windows.

**Verification status after the 2026-12-14 pass (historical; superseded by "Verification status as of 2026-12-16" below).**

| Kind | Result |
|---|---|
| **Agent-run**, Linux x64, Node v22.23.5, dependencies installed with `npm ci --ignore-scripts` | `test/acl-sddl.test.ts` 19/19; `test/safe-file-content-verify-race.test.ts` 7/7; `test/cleanup-content-race.test.ts` 15/15; `test/windows-evidence.test.ts` 18/18; `test/ci-workflow.test.ts` 16/16; the two Windows-only ACL tests skipped (a skip is not evidence). 22 files that touch safe removal or config deletion: 406 tests, 392 passed, 0 failed, 14 skipped. `tsc --noEmit` on `src` clean; the changed test files type-checked with a temporary configuration (`npm run typecheck` covers `src` only). Gate arithmetic: `REQUIRED` has 45 distinct names, the SQLite cache ACL fallback test exactly once |
| **Not run in this pass** | Full test suite, `npm run build`, `verify:dist` (it fails until `npm run build` is run: `src/core/security/safe-file.ts` changed after `dist/` was built), `pack:smoke`, `npm audit` |
| **Owner-reported** (historical, unchanged) | Earlier 44-test Windows gate passed; full Windows suite after the cleanup-content recheck 2,361 tests, 2,273 passed, 0 failed, 88 skipped; the earlier form of the SQLite ACL fallback test passed 1/1 |
| **Windows, this overlay** | **Not verified**: the stricter ACL fallback test, `test/windows-acl-inheritance.test.ts`, the 45-test gate, the full suite |
| **CI** | **No GitHub Actions run of the exact latest snapshot has been observed** |

Production readiness is **not** established by this table.

### Verification status as of 2026-12-16 (agent-run, owner-reported and CI kept apart)

This is the current status. The sections above and below it, and the figures in section 3 and section 7, are historical records and are not repeated here.

| Kind | Result |
|---|---|
| **Environment** | Linux x64 (kernel 6.18.44, container), Node v22.23.5, npm 10.9.9, dependencies installed with `npm ci --ignore-scripts` |
| **Agent-run, static and build** | `npm run typecheck` exit 0; `npm run build` exit 0 (133 source files, 133 compiled files); `npm run verify:dist` "dist/ matches src/"; `npm run pack:smoke` passed |
| **Agent-run, focused tests** | `test/release-gate.test.ts`, `test/ci-workflow.test.ts`, `test/windows-evidence.test.ts` and `test/windows-evidence-encoding.test.ts` together: 175 tests, 175 passed, 0 failed, 0 skipped (after the final code, test and doc edits) |
| **Agent-run, full suite** | `npm test` on the tree before the README, audit and quality-doc edits (same code and tests as now): **2,510 tests, 2,419 passed, 47 failed, 44 skipped, 0 cancelled**, 712.8 s. The 47: 2 documentation-pinning assertions that failed only because those docs were not yet updated (they pass in the focused run above), and **45 in seven hook and git-config files** (`git-config-guard`, `guard-bypass-log-safety`, `hook-bypass-broken-config`, `hook-e2e-guard`, `hook-failclosed`, `hook-worktree`, `hook`). Those seven files fail identically, 45 of their 76 tests, on the unmodified uploaded snapshot here: the sandbox's `git` reports "this sandbox ignores a repository's hooks and most of its settings" and ignores repository config such as `filter.*`. They are **not verified**, so **a fully green full suite is not established**. A second full run on the final tree did not complete and is not evidence |
| **Agent-run, Windows evidence command on Linux (dry run)** | 12 files, 104 tests, 68 passed, 0 failed, 36 skipped. The gate exited 3 (not Windows); with `--allow-non-windows` it listed 33 problems (24 skipped, 9 did not run), among them the ACL inheritance test as "was skipped". The test is found by name; this is **not** evidence that it passes |
| **Owner-reported** | Nothing new. Historical: the earlier 44-test gate passed on Windows (local, Windows x64, Node v24.16.0; not CI, not agent-run); the full Windows suite after the cleanup-content recheck 2,361 tests, 2,273 passed, 0 failed, 88 skipped |
| **Windows** | **Not verified:** the 46-test gate, and `test/windows-acl-inheritance.test.ts`, which is new and has never been run on Windows. A skip is not evidence, and the claim about `D:` versus `D:AI` stays withdrawn until it passes there |
| **CI** | **No GitHub Actions run of this exact snapshot has been observed** |
| **Release gate against the real GitHub API** | **Not run.** `scripts/assert-ci-success.mjs` has been exercised only against mocked responses |
| **Not performed** | Windows or macOS full suite; `npm audit`; the six-job matrix; the 45 environment-blocked tests in a working environment |

What changed in the gates this pass (details: `CHANGELOG.md`, 2026-12-16): every page of the run and job lists, a single page included, is read twice and compared; the run fingerprint adds `head_sha`, `path` and `event`; a malformed Windows `steps` list or entry is refused; and the Windows evidence gate requires 46 tests, the ACL inheritance test being the last.

**Git state of the working copy (a report, not an action).** The three release-gate files (`scripts/assert-ci-success.mjs`, `test/release-gate.test.ts`, `test/ci-workflow.test.ts`) are staged only in an older, partial form; the working-tree versions are newer, so staging by explicit path is needed before a commit (`assert-windows-evidence.mjs` is also staged and modified, `ci.yml` is modified and unstaged). `git status` lists many files that differ only in cached stat data; the real working-tree-versus-index differences are 28 files. The index is LF throughout, but `CHANGELOG.md`, `docs/QUALITY-AND-VERIFICATION.md` and `.github/dependabot.yml` are CRLF in the working tree and `.gitleaksignore` has mixed endings: they were not normalized, and staging them as they are rewrites every line. `git diff --cached --check` is clean; `git diff --check` flags the CR of those files, and the only real trailing whitespace is one line in `src/core/ast/indexer.ts`. Must not enter the release commit: `full-before.tap`, `full-skips.tap`, `m7-full-suite-skips.tap` and `windows-w1-diagnostic.ts` (untracked and not ignored), and the ignored `dist/`, `code-guardian-ai-*.tgz`, `diagnose-m6-report.json`, `gitleaks-review*.json`, `npm-pack-audit*` and `windows-fs-probe.mjs`; `scripts/diagnose-m6-concurrency.mjs` is staged and should be reviewed. Files needed by CI that are still untracked, such as `test/windows-acl-inheritance.test.ts` and `test/windows-icacls.ts`, must be added by explicit path.

Production readiness is **not** established by this table.

### Verification status as of 2026-12-13 (owner-reported, agent-run and CI kept apart)

| Kind | Result |
|---|---|
| **Owner-reported**, local Windows x64, Node v24.16.0 (not CI, not agent-run; output not stored in this repository; dates not recorded) | The earlier **44-test** Windows evidence gate passed. The full Windows suite after the cleanup-content recheck patch: 2,361 tests, 2,273 passed, 0 failed, 88 skipped. The earlier version of the SQLite ACL fallback test passed 1/1 |
| **Agent-run**, Linux x64, Node v22.23.5 (no network: dependencies could not be installed, so `typecheck` and `build` did not run) | `verify:dist` passed (`dist/ matches src/`; no file of `src/` or `dist/` changed). `test/windows-evidence.test.ts` 18/18, `test/ci-workflow.test.ts` 16/16, `test/acl-sddl.test.ts` 10/10. Gate fixtures: all 45 present pass; the new test missing, skipped, failed or duplicated each fails with exactly that problem. File-by-file run of 190 test files: 679 tests, 521 passed, 155 failed, 3 skipped; the failing files and counts are identical to the unmodified snapshot (151 of the 152 failing files stop at a missing package; `git-config-guard` fails identically in the unmodified snapshot). The Windows-only tests were skipped or could not load |
| **CI** (GitHub Actions) | **No run of the exact latest snapshot has been observed** |
| **Not verified** | The stricter ACL fallback test on Windows; the **45-test gate on Windows**; the complete suite of this snapshot on Windows; the six-job matrix |

The earlier results do not establish release readiness for this snapshot.

### Content-verified cleanup, second content check (2026-12-13, Linux x64, Node v22.23.5 only)

Changed: `src/core/security/safe-file.ts` (second content check right before the unlink and before each retried unlink; seams `afterConfirm`, `beforeUnlink`),
`src/integrations/config-files.ts` (backup withdrawal reports a retained backup; rollback message for a retained file). New: `test/cleanup-content-race.test.ts`.

**Race reproduced before the fix** (unmodified code, existing `unlink` hook rewrites the file in place, same inode, then unlinks): `{"status":"removed"}`, the directory
empty, the later bytes lost. After the fix the same change is seen and the file is kept (`content-changed`).

| Check | Result |
|---|---|
| `test/cleanup-content-race.test.ts` | 15 tests, 15 passed. Against the unmodified source 11 of the 15 fail (several because the seam does not exist there; the backup-withdrawal and engine-rollback tests use no new seam) |
| Focused cleanup, rollback, identity and gate files (16 files) | 215 tests: 202 passed, 0 failed, 13 skipped (Windows-only) |
| TypeScript typecheck, `npm run build`, `verify:dist` | Passed; `dist/ matches src/` after the rebuild (`dist/` is not part of the delivered files: run `npm run build`) |
| Full suite, file by file, 188 files | 2,352 tests: 2,267 passed, **43 failed**, 42 skipped, 0 files that did not run |

The 43 failures are the known sandbox-git ones (same files and counts as in the M7 entry above). **Not run on Windows**: the new tests and the changed removal path have not
been executed there; `safe-file-remove-windows-native.test.ts` (required by the evidence gate) exercises the changed code and must be rerun. A **remaining limitation** is
documented, not fixed: a writer that holds the file open can still write between the last check and `unlink(2)` (not an atomic content-conditional delete; Node has no such call).

## 4. Separate Windows verification evidence

A separate owner-supplied verification run dated 2026-12-05 used Windows x64
and Node.js v24.16.0.

| Check | Result |
|---|---|
| Full test suite | 2,038 tests |
| Passed | 1,976 |
| Failed | 0 |
| Skipped | 62 |
| Typecheck | Passed |
| Build | Passed; 133 source / 133 compiled files |
| Package smoke test | Passed |
| Required Windows evidence tests | 18 passed |
| Production dependency audit | 0 vulnerabilities reported |

The 18 required Windows evidence tests covered process-tree termination,
Windows state-directory and ACL behaviour, and shutdown after the client closes
the MCP pipe.

This is a separate run and must not be added to, substituted for, or presented
as the same run as the migration-workspace result in Section 3.

The dependency audit covered the production dependency tree at the time of
that run. It does not establish that the project or all development dependencies
are free of vulnerabilities.

## 5. Detector accuracy evidence

The recorded accuracy evaluation includes held-out labelled fixtures,
per-tier scoring, and a separate duplicate-family fixture set.

The latest recorded fixture results include:

- Held-out fixtures: 25 cases, with all eight evaluated detectors reporting
  non-zero true positives and no recorded false positives or false negatives.
- Duplicate-family fixtures: exact, structural, near-duplicate, and wrapper
  fixture groups were evaluated separately.
- Existing benchmark harness: 32 true positives, 0 false positives, and
  2 documented false negatives.

These are fixture and harness results, not a guarantee of equivalent accuracy
on every real codebase.

Threshold calibration against a broad representative set of real repositories
remains incomplete. The evaluation methodology and known false negatives are
documented in [ACCURACY.md](ACCURACY.md) and [evaluation.md](evaluation.md).

## 6. Security and privacy verification scope

The project is designed to operate locally by default. External LLM use is
opt-in and subject to explicit configuration and provider credentials.

Security work includes input and secret redaction, outbound-data controls,
filesystem safety checks, signed local cache results, configuration downgrade
checks, staged-change validation, and process-lifecycle protections.

Security tests provide evidence for the tested cases. They do not prove the
absence of all vulnerabilities.

Important limitations include:

- Structural prompt-injection protections reduce risk but cannot eliminate
  semantic influence from untrusted text.
- Filesystem identity checks are subject to documented platform and
  path-operation race windows.
- Some filesystem operations cannot be made fully atomic through Node.js
  path-based APIs.
- Windows hard-link publication behaviour has been tested on a specific
  Windows environment; this does not establish support on every filesystem.
- Network filesystems and unusual filesystem configurations are not covered
  comprehensively.
- The Windows identity audit contains additional native-Windows test
  requirements; its individual test results must not be inferred from the
  separate Windows evidence gate (18 tests at that run, 46 required as of 2026-12-16: the M7 additions, the positive ACL test, the SQLite cache ACL fallback test and the ACL inheritance test).

See [SECURITY.md](../SECURITY.md), [release-verification.md](release-verification.md),
and [WINDOWS-IDENTITY-AUDIT.md](WINDOWS-IDENTITY-AUDIT.md).

## 7. Platform and environment coverage

Evidence must be interpreted by the exact environment in which it was produced.

| Environment or check | Current evidence status |
|---|---|
| Migration-workspace full test run (historical; the latest agent-run figures are in "Verification status as of 2026-12-16") | 2,099 tests; 2,034 passed, 0 failed, 65 skipped |
| Windows x64 / Node.js v24.16.0 | Separate owner-supplied 2,038-test run |
| Windows required process and ACL evidence | 18 required tests passed in the separate Windows run |
| Windows x64 / Node.js v24.16.0, local run for the lock-owner and hook fixes | All 20 required Windows evidence tests passed locally; focused lock-owner, hook-inspection and safe-file tests ran with their reported platform-specific skips (Section 3). Local, not CI |
| Complete Windows suite, most recent owner report (after the cleanup-content recheck patch) | Owner-reported, local Windows x64 / Node.js v24.16.0, not CI, date not recorded: 2,361 tests, 2,273 passed, 0 failed, 88 skipped. It predates the 2026-12-13 ACL fallback test corrections and the new SDDL helper tests and does not verify them. The earlier 2,311-test run (2,210 passed, 0 failed, 101 skipped; NTFS tunneling test 184/184) predates the M7 changes |
| Windows evidence gate, 44 tests | Owner-reported passed on Windows x64 / Node.js v24.16.0 (local, not CI) |
| Windows 46-test evidence gate (latest) | **Not verified on Windows.** It adds the ACL inheritance test (`test/windows-acl-inheritance.test.ts`, new, never run on Windows) to the 45-test gate. On Linux it is found by name and skipped (a skip fails the gate). No GitHub Actions run observed |
| Windows 45-test evidence gate (previous; superseded by the 46-test gate) | **Not verified on Windows.** It added the SQLite cache ACL fallback test, whose earlier form passed 1/1 on Windows; the stricter form has not been run there |
| Linux and Node.js 22 historical runs | Earlier snapshots only; not proof for the current migration snapshot |
| macOS current-snapshot full suite | Not established |
| Current-snapshot six-job GitHub Actions matrix | Not established |
| Real AI client validation | Not established |

A test passing on one operating system does not establish that the corresponding
platform-specific behaviour works on another.

## 8. Outstanding production validation

The following checks remain necessary before claiming complete production
validation:

1. Obtain successful GitHub Actions results for the current migration snapshot
   on the supported operating-system and Node.js matrix, including the step
   named "Windows evidence" for the exact final commit.
   1a. Run the complete test suite and the **46-test** Windows evidence gate on Windows for the current snapshot with the commands in Section 3 (M7 entry); the owner-reported
   results cover the earlier 44-test gate and an earlier suite run (2,361 tests) only, and the stricter SQLite cache ACL fallback test has not run on Windows.
2. Run and record the current snapshot on Linux, macOS, and the supported
   Windows environment.
3. Reconcile the skipped tests individually and identify any important
   coverage gaps.
4. Independently validate the supported AI-client workflows against real
   installations and versions of Claude Code, Codex, Cursor, and GitHub Copilot.
5. Verify Windows client command quoting and path handling in the actual
   client execution environments.
6. Complete the outstanding native-Windows identity-audit checks, including
   applicable NTFS-specific cases.
7. Run the release gate against the actual GitHub repository and verify the
   intended release commit and package contents.
8. Re-run the release checks against the exact commit intended for release.

These items are not represented as completed merely because implementation
code or automated tests exist.

## 9. Reproducing verification

From a clean checkout, use the following commands in an environment with the
required native build tools and dependencies:

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run pack:smoke