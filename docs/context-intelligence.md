# Context intelligence and prompt optimization

How GuardStack chooses, expands, compresses and reports the context it prepares for an AI coding assistant. Everything runs locally and deterministically; no model, API key, embedding service or vector database is involved. External LLM use stays off unless `GUARDIAN_LLM=on` and keys are configured, and the external payload still carries only names, paths and signatures.

## Pipeline

1. **Retrieval** (`core/prompt/relevance.ts`, unchanged): IDF-weighted lexical match over name, doc, path and signature, with synonyms and strong/weak tiers. Fails closed with "no confident match".
2. **Ranking layer** (`core/context/ranking.ts`): re-orders candidates inside a tier using usage (files that import the symbol, through re-exports), module centrality and shared folder. Capped at +20%; each signal is added to the reasons. A weak candidate never outranks a strong one. Ambiguity (strong candidates within 8%) and identifiers the request names that the index lacks are reported.
3. **Dependency selection** (`core/context/deps.ts`): types in signatures, helpers called, a few callers. Defaults: depth 2, 8 items per match, 2 callers per match, inside a token budget. A visited set prevents repeats through cycles. Counted omissions: over budget, depth limit, per-match cap, already included, callers. Unresolved types (external packages, modules outside the index) are listed, not guessed.
4. **Compression** (`core/context/compress.ts`, `core/prompt/compressor.ts`): representation only.
   - duplicates: identical body text, or same name and same syntax-tree shape, are listed once with the other locations named; a copy that carries a different rule is kept;
   - repeated representations of a symbol already shown are removed;
   - re-export-only modules become one line;
   - with a query, exports of unrelated files are shown as names only (a symbol with a rule keeps its signature and rule);
   - rules (see below) are never removed. If their symbol does not fit the budget the symbol is reported as omitted.
   Source files are not read or written by this stage; it works from the index.
5. **Report**: `ContextReport` (`core/context/report.ts`) is returned as MCP `structuredContent` and summarized in the text.

## Comment preservation

The index stores the first sentence of a doc comment as `doc` (160 characters) and, since cache version 9, also the sentences that state a rule as `notes` (words such as must, never, only, unsanitized, security, throws, requires, deprecated; up to 4 sentences of 200 characters, verbatim). Upgrading rebuilds the file cache once; usage statistics are kept. This is a lexical heuristic: a rule written without those words is not detected.

## Token accounting

All figures use the existing bytes/4 heuristic and are labelled as estimates; `tokens.estimate` is always `true` and `tokens.tokenizer` is `null`. None is provider-reported usage.

| Field | Meaning |
| --- | --- |
| `originalTokens` | files that contributed, read in full |
| `scopeTokens` | every in-scope file read in full (informational) |
| `selectedTokens` | compressed body + duplicates + trimmed (what was chosen before compression) |
| `compressedTokens` | the body after compression |
| `duplicateTokensRemoved`, `trimmedTokens` | removed by suppression / name-only listing |
| `omittedTokens` | not shown because of the budget |
| `finalTokens` | the whole reply text, including the report |
| `savedTokens`, `percentReduction` | `original - final`, never negative |
| `budgetUtilizationPercent`, `overBudget` | compressed body against the budget; over only when rules that must be kept do not fit |

## Refined prompt

`guardian optimize` and `optimize_prompt` keep the request verbatim and add, when the index supports them: acceptance criteria, reuse candidates (with rules and callers), possibly related weak matches, existing types and contracts, a list of names not found in the index, files likely to need changes, dependencies already in use, conventions counted from the index (needs at least three source files), architectural constraints and comment rules, implementation requirements, duplicate-avoidance instructions, testing guidance, and the tool's own constraints. With no confident match it says so and names no file. `guardian optimize --json` prints the structured plan.

## Limits

- The index holds signatures, doc comments and hashes, not function bodies, so "relevant implementation details" means signatures, contracts, comments and call relationships.
- Callers come from resolved imports and extracted call names; dynamic dispatch and unindexed files are invisible. A partial index is reported in `index` and `warnings`.
- Helper detection uses extracted call and free names; a member call that shares a name with a local function can be a false positive.
- Interfaces appear as their member-name list and type aliases as their definition (up to 140 characters), as indexed.
