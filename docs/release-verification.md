
# GuardStack AI — Release Verification

This document defines the repeatable verification process required before releasing GuardStack AI.

It is a **procedure, not a record of completed checks**. A command listed here must not be described as passing until it has actually been executed against the exact release candidate and its result has been observed.

For recorded test results, platform coverage, known limitations, and outstanding verification work, see [Quality and Verification](QUALITY-AND-VERIFICATION.md).

## 1. Release verification principles

A release candidate must satisfy all of the following:

- The source tree is the intended release candidate.
- The package version, lockfile, and release tag agree.
- TypeScript typechecking and production build succeed.
- The full test suite completes without failures.
- Packaging and installed-package smoke tests succeed.
- Security and dependency checks have been reviewed.
- Required GitHub Actions checks pass for the exact release commit.
- The published package can be installed and its primary commands verified.

A successful local test run does not establish cross-platform compatibility. A successful CI run does not replace local package-installation and CLI smoke tests.

Skipped tests must be reported separately from passed tests. Do not count skipped tests as passes.

## 2. Pre-release repository checks

Run these commands from the repository root in PowerShell.

```powershell
git status --short
git branch --show-current
git log -1 --oneline
git diff --check
```

Review the output before proceeding.

Confirm that:

- The current branch is the intended release branch.
- The working tree contains only understood changes.
- No unintended files, credentials, local configuration, caches, or generated artifacts are included.
- No unexpected tracked files have been deleted.
- The latest commit is the intended release candidate.

Do not stage the entire repository blindly. Review changed and untracked files individually.

Check the package metadata:

```powershell
node -p "require('./package.json').version"
node -p "require('./package.json').name"
```

Confirm that the package name and version are intentional.

Inspect the lockfile and package metadata together:

```powershell
npm.cmd pkg get name version
```

Do not change the version or create a release tag merely to make a check pass.

## 3. Clean dependency installation

Use the committed lockfile:

```powershell
npm.cmd ci
```

A successful installation should complete without dependency-resolution errors.

Review the audit summary. Installation success alone does not establish that every dependency is free of vulnerabilities.

For a separate production-dependency audit:

```powershell
npm.cmd audit --omit=dev
```

Review any reported vulnerabilities, their severity, affected dependency paths, and available fixes.

Do not automatically apply dependency upgrades during release verification. Evaluate their compatibility and test impact first.

## 4. Local build and test verification

Run the following commands individually:

```powershell
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
```

Record the actual result of every command.

For the full test suite, record:

- Total tests
- Passed tests
- Failed tests
- Skipped tests
- Cancelled tests, if any
- Test duration
- Operating system and architecture
- Node.js and npm versions

Obtain the runtime versions with:

```powershell
node --version
npm.cmd --version
```

A release candidate must have zero unexplained test failures.

Investigate skipped tests separately. Record whether each skip is intentional, platform-specific, capability-dependent, or still unresolved.

Do not describe a test suite as fully passing if required tests were skipped or could not execute.

## 5. Distribution and package verification

Run the repository's distribution checks:

```powershell
npm.cmd run verify:dist
npm.cmd run pack:smoke
```

Confirm that the package contains the intended production files and excludes development-only or private material.

The package smoke test should verify, where supported by the project:

- Tarball contents and exclusions
- Installation from the generated tarball in a clean temporary project
- Windows CLI launchers
- Installed CLI startup
- `guardian doctor`
- A representative `guardian scan`
- A representative reusable-code lookup
- MCP stdio initialization and tool discovery
- MCP tool invocation and clean shutdown
- Protocol output remains on stdout without diagnostic log contamination
- Diagnostic messages use stderr
- Temporary processes and directories are cleaned up

A successful build does not replace verification of the packed and installed package.

## 6. Security and privacy review

Review the release candidate for:

- Accidentally included secrets or credentials
- Unsafe defaults that could transmit source code externally
- Unexpected network requests
- Dependency vulnerabilities
- Unsafe filesystem access or path handling
- Temporary-file and process cleanup issues
- Insecure permissions or state-directory handling
- Logging of secrets, source content, or sensitive environment values
- Unexpected changes to privacy and outbound-LLM controls

Verify that local-only behavior remains the default and that external LLM use requires the documented explicit configuration and provider credentials.

Review the security documentation and applicable security tests.

A clean dependency audit does not prove the application has no security vulnerabilities. Security review and test evidence must be reported within their actual scope.

## 7. Cross-platform and Node.js compatibility

Verify the exact release commit through the configured GitHub Actions matrix.

The expected project matrix covers:

- Ubuntu
- macOS
- Windows
- Node.js 22
- Node.js 24

Confirm that every required matrix job has completed successfully for the exact release candidate commit.

Do not use a successful run from an earlier commit as evidence for a later release candidate.

Where a platform or Node.js combination has not been tested, state that explicitly. Do not infer macOS or Linux compatibility from a Windows-only run.

## 8. GitHub Actions verification

Before creating or publishing a release, inspect the workflow runs for the intended commit.

Confirm:

- All required CI jobs completed.
- All required operating-system and Node.js matrix jobs passed.
- CodeQL completed successfully, where required.
- Secret scanning completed successfully, where configured.
- No required job was skipped unexpectedly.
- The workflow tested the intended commit rather than a different branch or earlier revision.

If the release workflow uses a separate verification job, confirm that it validates the exact tag commit and requires the intended CI checks before publishing.

The release gate must not be treated as passed merely because the workflow file exists.

### 8.1 Automated gate (`scripts/assert-ci-success.mjs`): scope and limitations

The publish workflow runs `scripts/assert-ci-success.mjs`, which asks the GitHub API for the runs of `.github/workflows/ci.yml` whose `head_sha` is the exact tagged commit. It refuses publication unless the **newest** eligible run (a `push` or `workflow_dispatch` run of that workflow file) completed with conclusion `success`, its latest attempt contains **exactly** the six expected matrix jobs (ubuntu, macOS, Windows × Node 22, 24), each concluded `success`, and every `Windows evidence` step on both Windows jobs concluded `success`. An API error, a malformed response, or an unexpected, duplicate, missing, failed, cancelled or unfinished job is a refusal.

**Strict `steps` validation.** The `steps` value of each Windows job must be a list in which every entry is an object with a string `name` and a `conclusion` that is a string or `null`. A `steps` value that is not a list, or a list with any malformed entry (`null`, a string, a number, an array, a missing or non-string `name`, a missing or non-string-or-null `conclusion`), is a refusal for that job, even when a valid, successful evidence step sits beside the bad entry: a malformed entry is never skipped or filtered out. A job with no `steps` value at all is reported as a missing evidence step. Jobs that are not Windows jobs are not held to this rule. The refusal message names the job and the kind of defect, never the value.

**Pagination.** Both list endpoints are read to the end at 100 results per page (at most 50 pages). Every page of one read must report the same, well-formed `total_count`; with the live GitHub client a `total_count` must be present. The number of results read must reach that total, so a truncated list (including GitHub's 1,000-result cap on a `head_sha`-filtered run search) is refused rather than judged.

**Consistency check.** Page-number pagination is not a snapshot: a run that lands while the pages are read shifts later results. The gate therefore reads **every page again, in order**, and compares it with the first read; a list that fits on one page is read twice as well. The comparison uses ordered fingerprints, not sorted ones, plus each page's `total_count`: for runs the `id`, `run_attempt`, `status`, `conclusion`, `head_sha`, `path` and `event`; for jobs the `id`, `name`, `status`, `conclusion` and the name and conclusion of the Windows evidence step (a malformed `steps` value has a fingerprint of its own, so a job whose steps turn malformed, or well-formed again, while the pages are read counts as a change). Any difference refuses publication with a message asking for a re-run. The gate never retries by itself; re-running the publish workflow verifies again from scratch.

**Limitations. Do not read more into the gate than this:**

- **Single-page responses are re-read too.** A list that fits on one page (fewer than 100 results, an empty list included) is fetched twice and the two answers must match. Even so, the result is **not guaranteed to be an atomic snapshot** of the API, however many pages it has.
- **The re-read narrows the window; it does not close it.** The GitHub API offers no snapshot. A change that happens and is reversed between the two passes, or that lands after the second pass, is not seen.
- **Point-in-time result.** The jobs are fetched after the runs, so a run created in between is not seen, and nothing that changes after the gate returns can affect it, including between the gate and `npm publish`.
- **No request timeout.** A stalled connection ends with the CI job's own timeout; nothing is published.
- **Matrix coupling.** The expected job names are GitHub's defaults, `test (<os>, <node>)`. Changing the CI matrix requires updating the gate; an unexpected extra job is a refusal by design.
- **Verification status.** The gate has been exercised only by unit tests against mocked API responses (`test/release-gate.test.ts`). It has **not** been run against the real GitHub API. Record that as `NOT RUN` in the verification record until a real publish run has been observed, and do not describe the gate as production-verified on the strength of those tests.

## 9. Release tag and package consistency

Before publishing, verify that:

- The release tag points to the intended commit.
- The tagged commit is included in the intended release branch.
- The package version matches the intended release tag.
- The lockfile agrees with the package metadata.
- The release workflow is configured for the intended package and registry.
- npm trusted publishing and provenance configuration are correct.

For a tag such as `v0.3.1`, the package version should be `0.3.1`.

Do not reuse an existing published version. npm package versions are immutable for normal release purposes; prepare a new version when a correction is required.

## 10. Publication approval

Publishing is a separate, deliberate action. Do not publish automatically as a side effect of local verification.

Before publication, obtain explicit release approval and confirm:

- The release candidate has passed the required local checks.
- Required GitHub Actions checks passed for the exact tag commit.
- The release notes accurately describe the changes.
- No unresolved blocker remains.
- The npm package name and version are correct.
- The publication workflow is using the intended trusted-publishing configuration.

Do not bypass failed verification jobs or publish from an unverified local working tree.

## 11. Post-publication verification

After an authorized publication, verify the registry state:

```powershell
npm.cmd view code-guardian-ai version
npm.cmd view code-guardian-ai dist-tags
npm.cmd audit signatures
```

Confirm that the expected version and distribution tag are visible and that package signatures and provenance verification report the expected results.

Install the published version into a clean temporary directory and verify the installed CLI:

```powershell
npm.cmd install --global code-guardian-ai@<version>
guardian --version
guardian doctor
```

Replace `<version>` with the actual published version.

If a global installation is not appropriate for the verification environment, use a clean temporary project and install the exact package version there instead.

Record the registry results, installation outcome, and any discrepancies.

## 12. Verification record template

For each release candidate, record the following information in the quality report or release record:

| Field | Recorded value |
| --- | --- |
| Package version | |
| Git commit | |
| Git tag | |
| Branch | |
| Operating system and architecture | |
| Node.js version | |
| npm version | |
| Dependency installation | |
| Typecheck | |
| Build | |
| Full test suite | |
| Passed / failed / skipped | |
| Distribution verification | |
| Package smoke test | |
| Dependency audit | |
| GitHub Actions matrix | |
| CodeQL / secret scanning | |
| npm signatures / provenance | |
| Published package installation | |
| Outstanding limitations | |

Every result must identify the commit and environment against which it was obtained.

Use `NOT RUN`, `BLOCKED`, or `NOT APPLICABLE` where appropriate. Do not use `PASS` when evidence is unavailable.

## 13. Release decision

A release is ready only when all required checks have been completed and reviewed for the exact release candidate.

The final decision should distinguish:

- **Verified:** required checks passed with recorded evidence.
- **Blocked:** a required check failed or remains unresolved.
- **Not verified:** a check has not been executed or its evidence is unavailable.
- **Limited:** verification passed only within a stated platform, environment, or test scope.

A release should not be described as production-verified solely because its local test suite, typecheck, build, and packaging checks pass.

For the current implementation's measured results and outstanding work, consult [Quality and Verification](QUALITY-AND-VERIFICATION.md).
