# Architecture graph, no-importer leads and bloat heatmaps (Milestone 5)

`guardian graph` turns the analysis GuardStack already performs into a graph you can read, export and explore. It adds no second analysis: every node, edge, cycle, finding and number comes from the same Tree-sitter extraction, import resolver and finding rules that `guardian scan` uses.

```bash
guardian graph export                     # JSON on stdout
guardian graph export -o graph.json       # JSON in a file
guardian graph report                     # .guardian/architecture.html
guardian graph report -o report.html --snippets
guardian graph schema                     # the JSON Schema
guardian graph validate graph.json        # exit 1 if a file does not match
```

## What existed, and what this milestone added (audit)

| Area | Before | Now |
|---|---|---|
| Dependency graph | `Graph` nodes and merged `links` (`runtime` flag only) | `Analysis.edges`: one record per file pair **and kind** (import, type-import, re-export, require, dynamic) with lines, names and count. The pairs are exactly `graph.links`; a test enforces it |
| Import resolution | `createResolver` (relative, tsconfig paths, workspace packages, Python roots) | Reused unchanged. Unresolved and unsupported imports become explicit nodes and edges |
| Cycles | file cycles with a path | Same, plus module-level cycles over load-time dependencies |
| Dead / orphan | `orphan-file`, `dead-export`, `unresolved-import` findings with confidence and classification | Same findings, a five-level certainty scale, plus two derived leads: files no entry point reaches, and modules with no dependency in or out |
| Duplicates | findings with `duplicate` evidence | Clusters with members, similarity method, per-pair differences and caveats |
| Complexity | none | Per-function cyclomatic complexity (TS, TSX, JS, Python), file and module aggregates, large functions, hotspots |
| JSON | `scan --json` | Unchanged. `graph export` is a separate, versioned document |
| Report | text and JSON | A local HTML report |

`Analysis` gained `edges` and `entryFiles`. They are not part of `scan --json`. Cache format 13 stores each file's complexity; a version 12 cache is rebuilt once.

## The graph document

Full field reference: [graph-schema.md](graph-schema.md). Machine-readable: [graph.schema.json](graph.schema.json) (also `guardian graph schema`).

- **Versioned.** `schema: "guardstack.graph"`, `schemaVersion` (semver). New optional fields and new enum values are minor changes; renames, removals and changed meanings are major. Consumers should check the major version and ignore unknown fields.
- **Deterministic.** No timestamp, no absolute path, no machine or user name. Every list has a documented order and identifiers come from content (paths, rule keys, names), so the same workspace and options give the same bytes, and adding an unrelated file changes no existing identifier.
- **Honest about completeness.** `analysis.status` is `complete` or `partial` with reasons (not every file was indexed, files skipped, syntax errors, parser budget, configuration that could not be read, duplicate search limits), `unsupportedLanguages` (`.vue`, `.svelte`, ... are not analysed and have no node), and `metrics.sections` says how much each list lost to `--max-items` or a filter. Nodes and edges are never cut by `--max-items`.
- **Filters narrow lists, not the analysis.** `--path`, `--module`, `--rule`, `--min-severity`, `--min-certainty`, `--cycles-only`, `--with-findings`. The result records the filter in `options.filter`; repository totals, `analysis`, groups, complexity totals and a node's `degree` still describe the whole analysis.

## Dependency topology

Nodes are indexed files (with `module`, `package`, `directory`, `layer`, `roles`, degree, parse status, complexity), external packages (`ext:<name>`, omit with `--no-external`) and unresolved imports. Groups are modules (the maturity module of a file) and, in a multi-package workspace, packages. `moduleEdges` aggregate file dependencies between modules.

Edges carry `crossModule`, `crossPackage`, `inCycle` and, when both ends belong to a known layer, `layer.direction` (`up` is an import against the layers) with `layer.source` (`configured` or `inferred`) and a certainty. `flags` links an edge to the existing `layer-violation` and `boundary-bypass` findings when the workspace profile reports them. Roles: `entry`, `test`, `orphan`, `isolated`, `barrel`, `hub` (degree at or above `max(10, 95th percentile)`), `in-cycle`.

Architectural boundaries are only shown where the existing engine infers them reliably: configured layers (`maturity.layers`) or the inferred layering, and module boundaries. Nothing else is guessed.

## No-importer leads (dead and orphan code)

The report never says "dead". It lists leads, each with a certainty, a location and evidence:

| Certainty | Meaning |
|---|---|
| `confirmed` | A measured fact (a cycle, a complexity value). **Never** used for a claim that something is unused |
| `high` | Nothing imports it, the scan saw every file, and nothing points at it at run time |
| `medium` | As above with a reason it could still be wrong (outside consumers, a derived claim) |
| `low` | A weak or inferred signal, a damaged file, a runtime-loading signal |
| `unknown` | The analysis was incomplete, so it cannot be assessed |

Categories: `unused-export` (path, line, symbol), `orphan-file`, `unreachable-module` (imported only by code no entry point reaches, or only by tests; never above `medium`), `unresolved-import`, `unsupported-import` (an alias the tool cannot resolve; always `unknown`), `disconnected-module` (no dependency in or out; at most `low`). On a partial scan every absence claim is `unknown`. Reachability is skipped, with a note, when no entry point is recognised: declare them in `.guardianrc` (`entryPoints`).

## Complexity

Cyclomatic complexity (McCabe) per function, measured on the syntax tree when a file is parsed. Counted: JS/TS/TSX `if`, `else if`, `for`, `for-in`, `for-of`, `while`, `do-while`, each `case`, `catch`, `?:`, `&&`, `||`, `??`, `&&=`, `||=`, `??=`; Python `if`, `elif`, `for`, `while`, `except`, conditional expressions, `and`, `or`, each comprehension `for` and `if`, each `match` case except `case _`. Not counted: `try`, `finally`, `else`, `default`, `await`, `?.`, default parameter values, early returns, type-level conditionals, code outside functions.

A named function (declaration, method, or function bound to a variable, key or field) is its own unit and its decisions do not count toward the unit around it. An anonymous callback counts toward the function that contains it; a free-standing one is reported as `(anonymous)`. Python `lambda` follows the same rules: `f = lambda ...`, `self.f = lambda ...` and a class attribute are units of kind `arrow` named after the target (inside a function the name is `outer.f`); a lambda with no name and no enclosing function (module level, or an argument there) is `(anonymous)`; a lambda inside a function counts toward that function, nested lambdas included. Not supported by design: a lambda bound by a walrus, tuple unpacking or a dictionary value outside a function is `(anonymous)` rather than named. Bands: simple 1–10, moderate 11–20, high 21–50, very high 51+. `--complexity-threshold` (default 10) decides what is "over"; `--large-function-lines` (default 100) what is "large"; `--min-function-complexity` (default 5) which functions are listed (all are counted).

Limits: it counts decision points, not cognitive complexity; branching hidden behind calls, dynamic dispatch or framework conventions is invisible; a function in a damaged syntax tree is `partial` and its value may be low; only TypeScript, TSX, JavaScript and Python are measured, and any other language has no value rather than an estimate. At most 1000 functions are kept per file (`truncated` says so).

## Hotspots and heatmaps

A **hotspot** is a file with at least two independent signals, each a measured value against a stated threshold: highly connected, complex function, in a load-time cycle, large file (600+ lines), takes part in a duplicate cluster, imports against the layers. Severity is the number of signals (2 low, 3 medium, 4+ high); its certainty is at most `medium`, and `low` for a damaged file or a partial scan.

The report's **heatmap** is a treemap: cell area is lines, colour is the metric you pick (highest complexity, total complexity, functions over the threshold, lines, fan-in, fan-out, duplicate clusters, findings, hotspot signals). The scale is absolute and starts at zero, so a repository with only small values stays cool. Files that were not measured are hatched.

## The HTML report

One file, generated locally. No hosted dashboard, no dependency, no network.

- **Safety.** A content-security policy forbids every network request, frame, form and external resource; the script uses no network API; all repository text is inserted as text (never as markup) and passes through the same invisible-character scrub as the CLI; embedded JSON cannot close its `<script>`. Source excerpts are embedded only with `--snippets` (masked like all output, at most 40 lines each); the absolute workspace path is embedded only with `--editor-links`.
- **Tabs.** Overview (completeness banner, counts, certainty legend, metric definition), Topology, No importer found, Complexity heatmap, Duplicates, All findings.
- **Large repositories.** Topology starts at module level (at most 300 modules; search or raise `Min connections` to narrow), double-click opens one module's files (at most 250, most connected first) with neighbouring modules collapsed; layout runs in small animation-frame slices so the page stays responsive; tables render 200 rows at a time; the treemap draws at most 1500 files and says how many it left out.
- **Inspect why.** Every row and node shows its evidence, certainty, location (`path:line` with a copy button), and for duplicates the differing calls, names and parameters, side by side with code when `--snippets` is used.
- Works in any current browser on Windows, macOS and Linux.

## Known limits

- Edges come from static imports the resolver understands. Bundler aliases it cannot resolve are listed as `unsupported-import` and are not edges. `.vue`, `.svelte`, `.astro` and `.mdx` files are not analysed.
- Python imports are resolved by search roots and carry `medium` edge confidence.
- Layer direction is only as good as the configured or inferred layers.
- The topology view is a force layout of a bounded subgraph. It is a navigation aid, not a drawing of the whole repository.
- Verified in a real browser engine (Chromium) during development; the repository's own tests check the report statically and do not need a browser.


## Writing output files safely

`graph export -o` and `graph report` (default `.guardian/architecture.html`) write into trees a hostile repository may control, so they use the same secure file layer as the rest of the tool (`src/core/security/safe-file.ts`):

- Every directory below the workspace root must be a real directory. A symbolic link or Windows junction anywhere in that chain is refused, and missing directories are created one at a time so no step can follow a link. For a path outside the workspace the directory you typed is resolved once and pinned, because the repository cannot have planted it.
- The destination is never opened. The text is written to a new file beside it and renamed over it, so an existing ordinary file is replaced in one step. A symbolic link, directory, device or hard-linked file at the destination is refused, before the rename and again just before it.
- On failure only what the command created (the staged file, directories it made that are still empty) is removed; the existing file is left as it was.
- Directory chain: each component below the workspace root is examined with `lstat` (a link is seen, not followed) and its identity recorded. When the walk ends, and again after the staged file exists, just before the rename, and after it, the whole chain is read again from the top and must match; a component replaced by a link or by a different directory is refused.
- Staged file: created exclusively with a 96-bit random name, and removed only while it is still the file this command created.

What this does **not** guarantee. Node has no `openat`/`renameat`, so every call resolves its path again and the checks are comparisons before and after, not locks. The windows that remain:
1. A swap that happens and is undone between two reads of the chain is invisible.
2. While the walk creates directories, an ancestor swapped for a link can make one `mkdir` land through the link. It is detected when the chain is re-read, and the directory just made is removed again because its identity matches the one created.
3. After the last check and immediately before the `rename` call there is no further hook. A symbolic link planted at the destination then is **replaced** by the new file (never followed, nothing written through it). A directory or ancestor swapped for a link then makes the `rename` fail, because the staged file is not in the new location; it would land there only if an attacker had already created a file of the same unguessable name.
4. A swap right after the rename is reported as an error, although the file was written inside the directory verified a moment before; a staged file left in a directory that was swapped out cannot be removed by path.
5. Outside the workspace, ancestors above the directory you typed are not checked: you chose that path, the repository did not.
6. On Windows, directories are checked as junctions/symbolic links (Node reports both as links) and the rename fails with the old file intact if another program has the file open. Swap races are tested where `rename` + junction creation are permitted; otherwise the tests report that and check the unswapped path.
