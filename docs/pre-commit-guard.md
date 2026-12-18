# Pre-commit diff guard

`guardian guard` judges the changes you are about to commit and blocks the ones that introduce problems. The same command, with
the same policy, runs in a Git hook and in CI.

```text
guardian guard --staged        # the index against HEAD: what `git commit` would commit (default)
guardian guard --base <ref>    # the working tree against the merge base with <ref>: pull-request validation
guardian check --staged        # the same analysis as a report, without a policy decision
guardian hook install | status | uninstall
```

Exit codes: `0` allowed (warnings may be printed), `1` blocked, `2` the check could not run (git missing, not a repository,
unreadable index, invalid configuration).

## What "staged" means

`--staged` analyses the Git index, never the working tree:

- the index is read with `git ls-files -s -z` and the blobs with `git cat-file --batch`: raw content, no smudge filters, no
  end-of-line conversion, NUL-separated output, so names with spaces, parentheses, quotes or non-ASCII characters are exact;
- the staged content is written to a private temporary directory and analysed with the normal indexer; the base is `HEAD`
  (a repository without commits is compared with nothing, so everything staged is new);
- unstaged edits and untracked files cannot influence the result, and `.guardianrc`, `.gitignore`, tsconfig and package.json are
  read as staged too;
- partial staging works as expected: the staged version of a file is judged, whatever the working tree holds;
- staged additions, modifications, deletions and renames are all handled (a renamed file keeps its identity, so an existing
  finding in it does not become new);
- binary and unsupported files are skipped; symbolic links and submodules are left out;
- `git commit -a` and `git commit <path>` run the hook against a temporary index. The guard follows `GIT_INDEX_FILE`, so it judges
  that content and not the default index;
- unresolved merge conflicts in the index stop the check with exit `2`.

The repository is only read. Nothing is written to it, except the bypass log (below).

## Policy: why was my commit blocked?

Only findings **introduced by the change** are judged. A finding that was already there is counted as existing, and a finding the
change removes is counted as fixed, never as new. Each new finding is placed in a tier from its **severity** and **confidence**:

| Tier | Effect | Default |
| --- | --- | --- |
| block | exit 1, commit stopped | severity `high` and confidence at least `medium` |
| warn | printed, commit allowed | severity at least `medium` and confidence at least `medium` |
| ignore | not printed (listed with `--verbose`) | everything else, including every low-confidence finding |

Configure it in the `guard` section of `.guardianrc`:

```json
{
  "guard": {
    "block": { "severity": "high", "confidence": "medium" },
    "warn": { "severity": "medium", "confidence": "medium" },
    "rules": { "duplicate-body": "block", "orphan-file": "warn", "near-duplicate": "ignore" },
    "partial": "block",
    "configWeakening": "block"
  }
}
```

| Key | Values | Meaning |
| --- | --- | --- |
| `block.severity`, `warn.severity` | `high`, `medium`, `low`, `never` | minimum severity for the tier; `never` switches the tier off |
| `block.confidence`, `warn.confidence` | `high`, `medium`, `low` | minimum confidence for the tier |
| `rules` | rule name to `block`, `warn` or `ignore` | pins a rule to a tier whatever its severity and confidence |
| `partial` | `ignore`, `warn`, `block` (default `block`) | what to do when the comparison was incomplete (a file could not be read at the base, a limit stopped the scan, a staged file is larger than `maxFileKb`). The default fails closed: a partial analysis blocks the commit and the reason is printed. `warn` (a visible, provisional notice) and `ignore` are explicit opt-outs |
| `configWeakening` | `warn`, `block` (default `block`) | what to do when the change weakens the validation itself |

Rules are switched off for the whole tool with `"rules": { "<rule>": "off" }` and paths are excepted with `"exceptions"`, as for
`guardian scan`. "Critical" in the sense of the severities above is `high`.

Every blocked finding is printed with its rule, severity, confidence, `file:line`, why it was detected (the message and its
evidence), whether it is new, the policy sentence that blocked it (for example "severity high meets guard.block.severity (high)
and confidence high meets guard.block.confidence (medium)") and a suggested fix. The reasons for the exit code are listed first.

### The policy that existed before the change decides

The guard reads the `guard` section from `.guardianrc` **at the base commit** (`HEAD` for `--staged`, the merge base for
`--base`), or the built-in defaults when there is none. A commit that edits `.guardianrc` is therefore judged by the policy it
found, so it cannot loosen the gate it passes through; a stricter policy applies from the next commit.

## Weakened validation

Besides findings, the guard reports changes that make the analysis blind or lenient, found by comparing the configuration at
the base with the staged one: rules turned off or lowered, new `ignore` patterns or `exceptions`, narrower or different
`entryPoints`, files that are no longer analysed, a raised `nearDuplicateThreshold`, and a looser `guard` section (higher
thresholds, `partial` or `configWeakening` relaxed, a rule pinned to a lower tier). With `configWeakening: "block"` (the default)
such a commit is stopped; findings that disappear only because of a weakening are not reported as fixed.

## The hook

```text
guardian hook install      # install .git/hooks/pre-commit (or the hooks directory core.hooksPath names)
guardian hook status       # where it is, whether it is installed, chained, edited, executable; recorded bypasses
guardian hook uninstall    # remove it and restore the hook it replaced
```

- Works on Linux, macOS and Windows. The hook is a small POSIX `sh` script with LF line endings; Git runs hooks through `sh` on
  every platform (Git for Windows ships one). Paths are quoted and Windows backslashes are written as forward slashes.
- The repository root and hooks directory come from `git rev-parse`, so linked worktrees and `core.hooksPath` (relative or
  absolute) are honoured. A `core.hooksPath` set in the **global or system** git configuration points at a directory shared by every
  repository, so installing there is refused unless you pass `--shared`.
- **An existing hook is never overwritten.** It is renamed to `pre-commit.guardian-original`, the new hook runs it first (with the
  original arguments, so a formatter that re-stages files runs before the guard looks at the index), and then runs the guard.
  If the original fails, the commit stops there. If `pre-commit.guardian-original` is already taken, the install stops and changes
  nothing.
- Installing again changes nothing (`unchanged`); if Node or Guardian moved, it refreshes the script and keeps the chain.
- `uninstall` puts the original hook back. It leaves alone a `pre-commit` that is not Guardian's, and a Guardian hook that was edited
  by hand (a checksum in the file detects that) unless you pass `--force`. No other hook is touched.
- Not a repository, a bare repository, or git not installed: the commands exit `2` with the reason.
- If the Guardian command has been removed since the install, the hook prints that the staged changes were **not** checked and lets
  the commit through; set `GUARDIAN_HOOK_REQUIRED=1` to make that fatal.
- If the guard cannot complete (invalid staged `.guardianrc`, damaged index), the commit is stopped with the reason, because an
  unchecked commit would defeat the guard. The bypass below is the way out.

## Bypass

```text
GUARDIAN_BYPASS="hotfix, reviewed by hand" git commit ...
```

- It needs a reason. An empty value, `0`, `false`, `no` and `off` are not a bypass.
- It applies to that one command. The hook stays installed and the next commit is checked normally.
- It is recorded, with time, HEAD and reason, in `.git/guardian-bypass.log` (local, never committed), and `guardian hook status`
  shows the count.
- It is honoured only by the hook (`--hook`). `guardian guard --base ...` in CI ignores it, so CI cannot be skipped from its
  environment.
- `git commit --no-verify` skips every hook and records nothing; the variable above is the recorded alternative.

## CI and local use

Examples in [`docs/ci`](ci):

- [`github-actions.yml`](ci/github-actions.yml): pull-request validation with `guardian guard --base`, no local hook, no paid service;
- [`pre-commit-framework.yaml`](ci/pre-commit-framework.yaml): local use through the pre-commit.com framework instead of `guardian hook`;
- [`gitlab-ci.yml`](ci/gitlab-ci.yml): the same for GitLab merge requests;
- [`run-guard.sh`](ci/run-guard.sh): a plain script for any CI system or for a manual check.

`--staged` and `--base` apply the same policy, the same tiers and the same weakening rules, so a change blocked in CI is a change
the hook would have blocked, and the other way round. In CI use `fetch-depth: 0` (or fetch the base branch): the comparison needs the
merge base.

## Limits

- The first commit of a repository is compared with nothing: every finding in it is new.
- Findings are judged by their stated confidence; a pattern-based finding is a hint, and the policy ignores low-confidence ones by default.
- Two staged files whose names differ only by case collide in the snapshot on case-insensitive file systems.
- `node_modules` is NOT linked into the staged snapshot. A tsconfig `extends` that reaches `node_modules` is read through a constrained reader: a workspace package linked into `node_modules` is taken from the index; an installed package is copied (`.json` files only, at most 256 KB each and 64 files) and reported in the result as configuration that is not part of the index; a link that leaves both the workspace and any `node_modules` is refused. The base side uses the same files.
- Staged paths that differ only by case cannot both exist on a case-insensitive filesystem; both are left out of the analysis and the result is partial.
- Windows and macOS behaviour is implemented with portable code and covered by platform-neutral tests; the project's test matrix
  decides what has actually been run on each.
