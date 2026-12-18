# Graph JSON schema, version 1.2.0

Produced by `guardian graph export`; checked by `guardian graph validate`. The JSON Schema is [graph.schema.json](graph.schema.json) (draft 2020-12). Object types allow extra properties, so a minor version can add fields. Arrays are sorted as noted; the document has no timestamp and no absolute path.

## Top level

| Field | Meaning |
|---|---|
| `schema`, `schemaVersion` | `"guardstack.graph"` and a semver string. Check the major version |
| `generator` | `{ name, version }` of the tool |
| `repository` | `name` (directory name only), `files`, `eligibleFiles`, `lines`, `languages` (`{ files, lines }` per language), `workspacePackages` |
| `analysis` | `status` (`complete` or `partial`), `complete`, `reasons[]` (`code`, `message`, `count`), `coverage`, `unsupportedLanguages`, `skipped`, `parseIssues`, `configProblems`, `searchLimits`, `unresolvedImports`, `unsupportedImports`, `notes` |
| `maturity` | the workspace profile used to grade findings (`profile`, `mode`, `confidence`), when available |
| `options` | the options this document was built with, so it can be reproduced; `filter` only on a filtered view |
| `metrics` | counts for nodes, edges (see below), groups, cycles, degree (with `hubThreshold`), layering, and `sections` (`total` and `included` for every capped or filtered list) |
| `groups` | modules and packages (sorted by id; modules first) |
| `nodes` | files (sorted by path), then external packages, then unresolved imports (each sorted by id) |
| `edges` | sorted by source, target, kind |
| `moduleEdges` | file dependencies aggregated between modules |
| `cycles` | file-level then module-level, sorted by first member |
| `findings` | the analysis findings (severity, certainty, evidence, remediation), most severe first |
| `dead` | no-importer leads (sorted by category, location) |
| `duplicates` | duplicate clusters |
| `complexity` | `metric` (what is counted and its limits), `bands`, `totals`, `functions` (highest first) |
| `hotspots` | files with two or more signals (highest score first) |

## Identifiers

Derived from content, never from list position: `file:<path>`, `ext:<package>`, `unresolved:<file>::<specifier>`, `module:<key>`, `package:<dir>`, `edge:<hash of source, target, kind>`, `finding:<rule>:<hash of the rule's key>`, `cycle:<level>:<hash>`, `dup:<hash>`, `dead:<category>:<hash>`, `fn:<path>#<qualified name>`, `hotspot:<hash of path>`. A collision gets a `~2`, `~3` suffix in sorted order.

## Nodes

`kind` is `file`, `external` or `unresolved`. A file node has `path`, `language`, `module`, optional `package` and `layer`, `directory`, `lines`, `bytes`, `exports`, `degree` (`in` files depend on it, `out` files it depends on, of the whole analysis), `roles`, `analysis` (`ok`, `partial` for repaired syntax errors, `not-analysed` for a parser budget), `complexity` (`status` `measured` with `functions`, `max`, `total`, `mean`, `over`, `partial`; or `unavailable` with a `reason`), `duplicateClusters`, `findings`.

## Edges

`kind`: `import`, `type-import`, `reexport`, `require`, `dynamic` (between files), `external` (to a package), `unresolved`. `runtime` is true for a load-time dependency (not lazy, not type-only) and is present on every file and `external` edge; on an `unresolved` edge `runtime` and `via` (the kind of import that did not resolve) are present from 1.2.0 on and absent only in older documents. `lines` (at most 8), `names` (at most 12; `*` is a whole module), `nameCount`, `count`. `confidence`: `high` (resolved to one indexed file), `medium` (Python resolution, or the importing file has syntax errors), `low` (unresolved or unsupported imports and Python in a damaged file). Optional: `layer`, `crossModule`, `crossPackage`, `inCycle`, `flags` (`layer-violation`, `boundary-bypass`, or the reason an import did not resolve).

## Certainty

`confirmed`, `high`, `medium`, `low`, `unknown`; see [architecture-graph.md](architecture-graph.md). Findings, cycles, leads, functions and hotspots each carry one.

## Compatibility rules

Minor version: new optional fields, new enum values (consumers must tolerate unknown values). Major version: removing, renaming or re-typing a field, or changing what it means. `scan --json` and the other command outputs are unaffected by this schema.


## Version history

- **1.2.0** (additive, so a 1.1.0 reader still works): `names` and `nameCount` on `external` edges (the names imported from the package; `*` is a whole-module import); `via` and `runtime` on `unresolved` edges.
- **1.1.0** (additive, so a 1.0.0 reader still works): `metrics.edges.byKind`; `via` on `external` edges; edge metrics counted over every record.
- **1.0.0**: first release.

## Edge metrics and `via`

`metrics.edges.total` is exactly the number of records in `edges`: file edges, `external` edges and `unresolved` edges. `byKind` has one count for each of `import`, `type-import`, `reexport`, `require`, `dynamic`, `external` and `unresolved`, and always sums to `total`. `runtime` counts edges that run when the module loads (`runtime: true`); `typeOnly` counts `type-import` edges and external edges whose imports are all type-only; `filePairs` counts distinct importer/imported pairs of indexed files; `crossModule` counts edges that leave their module. These are figures for the whole analysis: a filtered document keeps them, and `metrics.sections.edges` says how many edges the filter left. `guardian graph validate` checks that the figures add up and, for an unfiltered document, that they match the list.

An `external` edge's `via` says how the package is imported: `import`, `require`, `reexport`, `dynamic` or `type-import`. When a file imports the same package in several ways, a load-time import wins over a lazy or type-only one, so `runtime` is true if any import runs at load time. From 1.2.0 an `external` edge lists the imported names (`names`, at most 12, sorted; `nameCount` is the exact number of distinct names before the cut; it is not capped, only the list is) and an `unresolved` edge carries `via` and `runtime` for the import that did not resolve, with the same rule: a load-time import wins over a lazy or type-only one.

## Certainty rules

`unknown` means the scan could not assess the claim. It is used for every absence-based claim (a file nobody imports, an unused export, an import with no target, an unreachable file) when the analysis is incomplete, and the message then says it is a lead. `unknown` is never raised or lowered afterwards. In a complete scan an unreachable-file lead is `medium` at most, and `low` when the workspace has an import the tool cannot resolve, a file with an unrecognised extension, a computed run-time load that could reach it, or when only tests reach it. Complexity is measured per function: a function whose own syntax tree has errors is `partial` and `low`; a clean function in a file with a syntax error elsewhere keeps `confirmed`, and the file's node is marked partial.

## Filters

`--min-severity` and `--min-certainty` (`confirmed`, `high`, `medium`, `low` or `unknown`) apply to every list that has that field (findings, cycles, no-importer leads, duplicates, hotspots, functions). `--rule` keeps findings and duplicates of those rules, plus the cycles and no-importer leads that name a finding of one of them; leads derived without a finding (unreachable files, disconnected modules) and the function and hotspot lists have no rule and are left out of a rule filter or unaffected by it respectively (functions and hotspots are unaffected). `--path` uses `.gitignore` pattern syntax, so a pattern without a slash matches that name at any depth.
