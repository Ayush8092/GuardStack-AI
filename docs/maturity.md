# Workspace maturity intelligence

GuardStack classifies a workspace as **bootstrap**, **growth** or **established** and adapts its advice and checks to it. The profile never says a repository is good or bad: it says how much architecture is expected, so a new project is not held to mature-project rules and an established one is protected from drift.

| Profile | What it means | What GuardStack does |
|---|---|---|
| bootstrap | New or nearly empty; no visible architecture | Discourages factories, service layers and interfaces with one implementation; asks for simple structure and basic tests. No mature-project rules. |
| growth | Several modules, emerging structure | Encourages reuse, flags duplicated logic across modules, import cycles between modules, imports against the layers, and groups of tiny single-use files. |
| established | Boundaries, shared modules, tests, entry points | Preserves conventions: layer violations, bypassed module entry points, package-internal imports, cycles, and drift from the base commit (see below). |

## Commands

```
guardian maturity              # active profile, how it was chosen, evidence, limits
guardian maturity --json
guardian maturity set growth   # persist maturity.profile (only that key is changed)
guardian maturity set auto     # back to automatic classification  (same as: guardian maturity auto)
guardian maturity set growth --dry-run
```

`scan`, `check`, `guard`, `optimize`, `get_codebase_context`, `optimize_prompt`, `validate_rules` and the pre-commit hook all use the active profile. The MCP tools return a `maturity` object (profile, mode, confidence, detected, score, reasons, limitations, warnings).

## Configuration (`.guardianrc`)

```json
{
  "maturity": {
    "profile": "auto",
    "layers": [
      { "name": "routes",   "paths": ["src/routes/**"] },
      { "name": "services", "paths": ["src/services/**"] },
      { "name": "models",   "paths": ["src/models/**"] }
    ],
    "fragmentMaxLines": 15
  }
}
```

- `profile`: `auto` (default), `bootstrap`, `growth` or `established`. This is **not** the top-level `profile`, which selects the framework for entry points. Writing a maturity value there is reported with the fix.
- `layers`: highest first. A file may import its own layer and layers below it. When given, they replace the layering inferred from directory names (routes/controllers, services, models/repositories, utils/lib).
- `fragmentMaxLines`: a heuristic default for the growth rule `module-fragmentation`.
- Invalid values fail loading with the reason. `guardian maturity` still runs on a broken file, reports the problem and uses automatic classification. `guardian maturity set` refuses invalid or non-object files and never rewrites them.
- The new rules are ordinary rules: `rules` can turn them off or change severity, and `exceptions` (`rule`, `path`, optional `symbol`, optional `reason`) accepts them.

## How classification works

Six dimensions add points, each with a ceiling: scale 15, structure 25, dependencies 25, tests 15, configuration 10, interfaces 10. Below 25 is bootstrap, from 25 growth, from 55 established. Extra conditions:

- Fewer than 4 source files: bootstrap (too little code to show an architecture).
- 30 or more source files: at least growth.
- Established also needs 10 source files, 3 multi-file modules, shared code or cross-module imports, and a test. Otherwise it is growth, however large.

Signals come from the index and import graph (modules, shared files, module-graph direction, test files, tsconfig and manifests, package entry points, barrel files) plus the **names** (never contents; `.env*` skipped) of top-level tooling files (CI, lint, lockfile, test runner config, monorepo tool). Age and commit history are not used. The result lists the evidence, the reasons, a confidence (high/medium/low, lower near a boundary or on a partial scan), the neighbouring profile on a close call, and the limitations (languages not read, partial index, unresolved aliases, name-based layers, monorepos classified as a whole).

**Calibration.** The thresholds are defaults, pinned by the fixtures in `test/fixtures/maturity.ts` (empty repository, minimal TypeScript and Python apps, small growing project, modular application, monorepo, intentional exceptions, a large unstructured repository, a small well-structured one, an unusual layout). They have not been calibrated on a corpus of real repositories; run `guardian maturity` on yours and use the override when the result is wrong.

## Architectural drift

`guardian check` and `guardian guard` compare a change with the **base commit**. The base's profile and maturity settings judge both sides, so a change cannot lower the bar it is judged by, and conventions are learned from the base so a violation cannot weaken the convention it violates. Only what the change adds or alters is reported, each with evidence and a confidence:

| Rule | Reported when | Profiles |
|---|---|---|
| `layer-violation` | an import goes up the layers, or a route/controller reaches data directly while services are used elsewhere | growth (low), established (medium) |
| `module-cycle` | modules depend on each other in a circle that no file-level cycle explains | growth, established |
| `boundary-bypass` | a file imports around a module's index that re-exports it, or into another package's non-entry file | established |
| `package-bypass` | a package only one wrapper module imported is now imported directly | established |
| `shared-bypass` | new code repeats an implementation of a module other modules share, without importing it | growth, established |
| `pattern-divergence` | a new file breaks a naming convention all its (3 or more) siblings share | growth, established |
| `public-api-change` | an export other files imported was removed or its declaration changed | established |
| `premature-abstraction` | a factory with one user, an interface/base class with one implementation, a service layer with one caller per file | bootstrap |
| `module-fragmentation` | three or more tiny single-use files in one directory | growth |

`repeated-logic` (a run of statements shared by two functions, see the README) is deliberately **not** a drift rule and is not raised to medium in growth or established workspaces: a shared fragment is not an implementation that exists elsewhere and was bypassed, it has no canonical implementation to point at, and it is always a low-confidence hint. It stays low in every profile unless `.guardianrc` sets a severity for the rule.

Architectural change is not treated as wrong: all drift findings are low or medium severity, never block by default, and can be silenced with an exception or pinned with `guard.rules`. Lowering `maturity.profile` or changing `maturity.layers` in a change is reported as a weakened configuration (`guard.configWeakening`).

## Limits

Layers inferred from names are a guess (confidence is lower than for configured layers). Wrapper detection covers JavaScript and TypeScript packages. Signatures are compared as text. A partial scan lowers every confidence by one step.

## Known classification limits (measured by the fixtures, not hidden)

These are recorded from the assertions in `test/maturity-fixtures-extra.test.ts`, `test/maturity-override.test.ts` and `test/maturity-surfaces.test.ts`. They describe what the classifier does today; none of them is a promise about real repositories.

- **Python.** A single top-level package counts as one module, and the evidence says so ("1 module directory"). The fixture "Python application with sub-packages, a shared module and tests" is therefore classified **bootstrap** with **medium** confidence and `growth` named as the neighbouring profile, although the shared module is still recognised. A Python project with several top-level packages scores higher. If that is wrong for your project, set `maturity.profile`.
- **Layer-like folders and root-level tooling files contribute without imports.** Layer-like directory names add a small, bounded number of structure points (at most 3, visible as evidence) and root-level tooling file names (CI, lockfile, lint or test-runner config) add configuration points (at most 10 in total) even when no file imports anything. Neither can make a workspace with fewer than 4 source files anything but bootstrap, and the fixtures "misleading tooling" and "tooling only" are never classified as established.
- **Partial index.** When the index does not cover the repository, confidence is never `high`, and when fewer than half of the eligible files were read it is `low`, even for a workspace with fewer than 4 source files (a truncated index covering 3 of 19 files is low). The limitation text says that the scan did not read the whole repository. Reading more files never lowers confidence in the sweep fixture. This rule is the one-line change in `src/core/maturity/classify.ts` (`coverage < 0.5` now applies when the index is incomplete, regardless of the "too little code" shortcut).
- **`check` and `guard` can read more than `scan`.** They classify the base commit after restoring the tracked files from git, so when a working-tree scan was truncated by `maxFiles` they may see more of the base than `guardian scan` did. The profile then matches an unrestricted scan, the confidence is never `high` while the working-tree index is partial, and never lower than the truncated scan's.
- **Stale overrides are not expired.** If the workspace outgrows an override (for example `bootstrap` on a project that now reads as established), the override stays in force and a warning states what detection would choose. The override can therefore be looser or stricter than the evidence until someone changes it with `guardian maturity set`.
- **Surfaces.** `scan`, `maturity`, `check`, `guard`, `optimize` and the MCP tools that report a profile agree on the profile for the same workspace. `guardian find`, the MCP `find_reusable_code` and the structured form of `validate_rules` deliberately carry no maturity record.
- **Monorepos** are classified as a whole, wrapper detection covers JavaScript and TypeScript packages, and signatures are compared as text.
- **Thresholds are uncalibrated.** See "Threshold review" in `docs/ACCURACY.md`.
