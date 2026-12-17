# GuardStack AI

GuardStack AI is a local MCP server and CLI for helping AI coding assistants work with an existing codebase.

It provides tools to find reusable code, retrieve relevant project context, prepare coding prompts, and check changes for issues such as duplicate implementations, circular dependencies, and unused code.

Analysis runs locally. An optional LLM step can be enabled for prompt clarification, with outbound data restricted and masked before it is sent.

**Package:** `code-guardian-ai`
**CLI:** `guardian`
**Runtime:** Node.js 22 or later
**License:** MIT

---

## What it does

AI coding assistants often work with incomplete knowledge of a project. They may recreate utilities that already exist, introduce another implementation of an existing feature, or make changes that weaken the project's existing checks.

GuardStack AI gives an assistant access to structured information about the codebase and a way to validate changes against it.

| Capability | Description |
|---|---|
| Reusable code search | Find existing functions and classes relevant to a task |
| Codebase context | Retrieve a compact map of files, exports, functions, classes, and types |
| Prompt optimization | Add relevant project context and reuse constraints to a coding request |
| Change validation | Identify newly introduced code-quality findings |
| Local analysis | Parse and analyze supported source files without sending their contents to an external model |
| Pre-commit diff guard | Apply a blocking policy to staged changes (`guardian guard`, `guardian hook install`) |
| Architecture graph | Export dependency and topology data as versioned JSON, or a local HTML report (`guardian graph`) |
| Repository maturity profiles | Bootstrap, Growth or Established profile that tunes how findings are weighted (`guardian maturity`) |
| Client integrations | Optional setup of supported AI coding clients (`guardian integrations`); see the compatibility notes below |

GuardStack AI supports TypeScript, JavaScript, and Python analysis.

It is designed to work through MCP. The assistant decides when to call its tools; GuardStack AI does not intercept prompts or independently control the assistant's actions.

## Requirements

- Node.js 22 or later
- Git, for change validation against a base revision
- An MCP-compatible coding assistant, if using the MCP server

The CLI can be used independently of an MCP client.

## Installation

After the package is published to npm (this documentation snapshot has **not** been published; to run it from source, see [Development](#development)):

```bash
npm install -g code-guardian-ai
```

Check the installation:

```bash
guardian --version
guardian doctor
```

`guardian doctor` checks the local runtime, native modules, parsers, and Git availability.

## Quick start

Run the following commands from the root of the project you want to analyze.

### 1. Initialize the workspace

```bash
guardian init
```

This prepares the workspace for GuardStack AI:

- Creates `.guardianrc` if it does not already exist.
- Prepares the local `.guardian/` cache directory.
- Adds `.guardian/` to `.gitignore` when needed.
- Displays the active privacy policy.
- Prints MCP configuration examples for supported clients.
- Prints an instruction that can be added to your assistant's project instructions.

Existing `.guardianrc` files are preserved rather than overwritten.

### 2. Inspect the codebase

```bash
guardian scan
```

The scan reports findings such as duplicate implementations, circular dependencies, unused imports, orphan files, and dead exports.

For structured output:

```bash
guardian scan --json
```

For evidence and suggested actions:

```bash
guardian scan --explain
```

### 3. Search for existing code

```bash
guardian find "authentication middleware"
```

This performs local retrieval over indexed code. It does not require an external LLM.

### 4. Check your changes

```bash
guardian check
```

In a Git repository, this compares findings against the selected base revision and reports newly introduced issues by default.

---

## Connect an MCP client

GuardStack AI exposes its functionality through an MCP server using standard input and output (stdio).

Initialize the workspace first:

```bash
guardian init
```

Use the MCP configuration printed by the command for your client. The generated configuration contains the resolved CLI path and workspace root.

The server configuration has this general form:

```json
{
  "mcpServers": {
    "codeguardian": {
      "command": "node",
      "args": [
        "/absolute/path/to/code-guardian-ai/bin/cli.js",
        "serve",
        "--root",
        "/absolute/path/to/your-project"
      ]
    }
  }
}
```

Use the actual paths printed by `guardian init`; the paths above are illustrative.

### Claude Code

`guardian init` prints a Claude Code registration command. Run the generated command from your terminal.

### Claude Desktop and Cursor

Add the generated `mcpServers` entry to the MCP configuration used by your client.

Restart or reload the client after changing its MCP configuration.

### Automatic client integration (Milestone 6)

`guardian integrations setup <client>` wires GuardStack into a client using only its documented mechanisms. Claude Code and Codex get context added to
every prompt through their `UserPromptSubmit` hooks; Cursor gets a fixed session-start reminder (it has no documented per-prompt injection); GitHub
Copilot gets MCP tools and optional instructions, which the assistant uses only when it chooses to; ChatGPT web cannot reach a local server and is
not supported. `setup` shows exactly what will change and asks first; `remove` undoes only what it added. See [docs/integrations.md](docs/integrations.md)
for the capability matrix, privacy rules and commands, and [docs/QUALITY-AND-VERIFICATION.md](docs/QUALITY-AND-VERIFICATION.md) for what was and was not tested.
**Compatibility status:** the adapters are implemented against each client's documented mechanisms and are covered by automated tests that do not run the real clients. GuardStack AI has **not** been independently tested inside Claude Code, Codex, Cursor or GitHub Copilot, so treat client behaviour as unverified until you have checked it yourself (the owner procedure is in [docs/QUALITY-AND-VERIFICATION.md](docs/QUALITY-AND-VERIFICATION.md)). The end-to-end verification of the whole product (test results, performance, security audit, platform status) is in [docs/QUALITY-AND-VERIFICATION.md](docs/QUALITY-AND-VERIFICATION.md).

### Add project instructions

MCP tools are called at the assistant's discretion. To make their intended use clearer, add the instruction printed by `guardian init` to your project's `CLAUDE.md` or `.cursorrules` file.

The instruction asks the assistant to:

1. Search for reusable code before writing new helpers.
2. Use the existing implementations where appropriate.
3. Validate its changes after implementation.

These instructions guide the assistant; they are not an enforcement mechanism.

---

## CLI reference

Run `guardian --help` or `guardian <command> --help` for command-specific options.

| Command | Purpose |
|---|---|
| `guardian init` | Initialize a workspace and print MCP configuration |
| `guardian serve` | Start the MCP server over stdio |
| `guardian doctor` | Check runtime dependencies and local setup |
| `guardian scan` | Analyze the workspace |
| `guardian scan --json` | Print the scan report as JSON |
| `guardian scan --explain` | Include evidence and recommended actions |
| `guardian check` | Validate changes against a Git base revision (`--staged`: the Git index) |
| `guardian guard` | Apply the blocking policy to staged changes or a pull request (exit 1 blocks) |
| `guardian hook install\|status\|uninstall` | Manage the Git pre-commit hook |
| `guardian maturity [show\|set <profile>\|auto]` | Show or override the repository maturity profile (bootstrap, growth, established) |
| `guardian integrations <subcommand>` | `list`, `status`, `setup <client>`, `remove <client>`, `enable`, `disable`, `mode`, `configure`, `context`, `config`, `log` for supported AI coding clients |
| `guardian find <query>` | Search locally for reusable code |
| `guardian optimize [prompt]` | Add relevant codebase context to a coding request |
| `guardian graph export` | Write the architecture graph as versioned JSON (`-o <file>`, filters; see [docs/architecture-graph.md](docs/architecture-graph.md)) |
| `guardian graph report` | Write a self-contained local HTML architecture report (topology, no-importer leads, complexity and duplicate heatmaps) |
| `guardian graph schema\|validate <file>` | Print the graph JSON Schema, or check a graph file against it |

### Workspace selection

All commands accept:

```bash
--root <dir>
```

This selects the workspace to operate on. If omitted, the current directory is used, unless overridden by the configured workspace environment.

### `guardian check` options

| Option | Description |
|---|---|
| `--base <ref>` | Compare against a Git reference instead of `HEAD` |
| `--all` | Include pre-existing findings |
| `--json` | Print structured JSON output |
| `--fail-on <severity>` | Exit with code 1 when a new finding reaches the selected severity (`high`, `medium`, or `low`) |
| `--fail-on-partial` | Exit with code 1 when validation is partial |
| `--config-policy <policy>` | Choose how weakened analysis configuration is handled: `warn`, `fail`, or `approve` |

By default, `check` focuses on newly introduced findings. In a Git repository, it considers staged, unstaged, and untracked changes.

### `guardian find` options

| Option | Description |
|---|---|
| `--json` | Print structured results |
| `--limit <n>` | Maximum number of candidates to return (1–50; default 8) |

### `guardian optimize` options

| Option | Description |
|---|---|
| `--no-llm` | Disable the optional external LLM step |
| `--dry-run` | Print the exact masked payload that would be sent, without sending it |

If no prompt is supplied, `guardian optimize` reads the request from standard input.

---

## MCP tools

The MCP server exposes four tools. `find_reusable_code`, `get_codebase_context` and `optimize_prompt` also return structured output (`outputSchema`, `schemaVersion` 1) next to the text. All token figures are estimates, never tokenizer counts or provider usage.

### `find_reusable_code`

Searches the indexed codebase for existing functions and classes relevant to a request.

Inputs:

- `query`: search text or identifiers.
- `limit`: optional result limit, defaulting to 8.

The search is local and does not call an LLM. If no useful match is found, the tool reports that rather than inventing an implementation.

Each candidate lists why it matched (including how many other files already use it), safety rules from its doc comment, the types it needs, and who calls it. Ambiguous matches and identifiers named in the request that do not exist in the index are reported as such.

### `get_codebase_context`

Returns a compact representation of relevant project structure and symbols.

It can accept:

- A natural-language query.
- A list of workspace-relative paths.
- A maximum token budget.

The result prioritizes relevant files and symbols, and reports truncation, omitted files, dropped exports, token usage, and indexing notes.

With a query, the best matches come first with the reason each was selected, followed by the types and helpers they depend on and a few callers. Identical code is listed once and the other locations are named; exports of unrelated files are shown as names only. Safety and business rules written in doc comments are never removed. Compression changes only the text prepared for the assistant; source files are never modified. See [docs/context-intelligence.md](docs/context-intelligence.md).

It is a structural context summary, not a full dump of source files.

### `optimize_prompt`

Adds relevant codebase context to a coding request.

It can provide:

- Existing functions and modules to reuse.
- Constraints against unnecessary duplication and code bloat.
- Acceptance criteria identified in the request.
- Relevant project structure.
- Existing types and contracts, the files likely to need changes, dependencies already in use, observed conventions, architectural constraints, rules from code comments, implementation requirements and testing guidance, all taken from the index (nothing is invented; a name the index lacks is reported as not found).

The original request is retained. Depending on the active privacy policy, an optional external LLM may be used to clarify the request.

### `validate_rules`

Checks code for selected issues, including:

- Duplicate functions.
- Circular dependencies.
- Unused imports.
- Orphan files.
- Unused exports.
- Suppressed type and lint checks, including patterns such as `@ts-ignore`, `eslint-disable`, `any`, `# noqa`, and `# type: ignore`.

In a Git repository, it compares against a base revision and focuses on newly introduced findings unless existing findings are explicitly requested.

Outside a Git repository, validation applies to the workspace as a whole.

---

## Privacy and data handling

GuardStack AI runs locally by default.

Indexing, parsing, retrieval, caching, and static analysis do not require an external LLM provider.

### Local mode

Local mode is the default, and the $0 path: no API key or account is needed, and no network access is needed at run time, for indexing, search, validation or the graph. When the optional LLM step is disabled, GuardStack AI does not send project data to Gemini or Groq. Using an external LLM is optional and always requires explicit opt-in (the conditions below).

### Optional external LLM mode

The external step is used only when all of the following conditions are met:

1. `GUARDIAN_LLM` is explicitly enabled.
2. `.guardianrc` allows the LLM step with `"llm": true`.
3. At least one supported provider API key is configured.
4. The operation has not explicitly disabled LLM use with `--no-llm`.

The outbound payload is limited to:

- The developer's request.
- Up to eight matching symbol signatures and their file paths.
- A folder summary.

The payload passes through the configured secret-masking layer before transmission. Source file contents and function bodies are not included in this external payload.

### Preview before sending

To inspect the exact masked payload without making an external request, use:

```bash
guardian optimize "Add request validation to the API" --dry-run
```

Use `--no-llm` when you want to explicitly keep an optimization operation local.

### Important privacy limitation

Secret masking reduces the risk of accidental disclosure; it cannot guarantee detection of every possible secret or sensitive value.

Review the preview before enabling external processing in a sensitive workspace.

---

## Configuration

Workspace configuration is stored in `.guardianrc`.

A configuration can look like this:

```json
{
  "ignore": ["generated/"],
  "maxFiles": 5000,
  "maxFileKb": 512,
  "maxDiscoveryEntries": 500000,
  "maxDiscoveryMs": 20000,
  "maxIndexMs": 30000,
  "contextTokens": 4000,
  "llm": true,
  "pythonRoots": ["", "src"],
  "profile": "auto",
  "entryPoints": [
    "tools/seed.ts",
    "src/plugins/**"
  ],
  "nearDuplicateThreshold": 0.82,
  "guard": {
    "block": { "severity": "high", "confidence": "medium" },
    "warn": { "severity": "medium", "confidence": "medium" },
    "partial": "block",
    "configWeakening": "block"
  },
  "rules": {
    "similar-structure": "low",
    "unused-import": "off"
  },
  "exceptions": [
    {
      "rule": "dead-export",
      "path": "src/api/**",
      "symbol": "handler"
    }
  ],
  "strictOutbound": false,
  "maskPatterns": [
    {
      "name": "ticket",
      "pattern": "TKT-\\d{6}"
    }
  ],
  "maskLiterals": [
    "internal-host-7"
  ]
}
```

### Configuration options

| Option | Purpose |
|---|---|
| `ignore` | Paths to exclude from analysis |
| `maxFiles` | Maximum number of files to index |
| `maxFileKb` | Maximum file size considered for indexing |
| `maxDiscoveryEntries` | Maximum filesystem entries considered during discovery |
| `maxDiscoveryMs` | Time budget for file discovery |
| `maxIndexMs` | Time budget for indexing |
| `contextTokens` | Default token budget for retrieved context |
| `llm` | Allows or disables the optional external LLM step |
| `pythonRoots` | Additional Python import roots |
| `profile` | Analysis profile; `auto` selects automatically |
| `entryPoints` | Paths or patterns used as entry points |
| `rules` | Per-rule severity overrides |
| `exceptions` | Targeted exceptions for selected findings |
| `strictOutbound` | Blocks outbound payloads containing content the secret masker cannot verify |
| `maskPatterns` | Additional regular expressions used to mask sensitive values |
| `maskLiterals` | Literal values to mask in outbound text |

Configuration changes can affect analysis coverage and confidence. In particular, disabling rules or excluding paths can hide findings.

### Environment variables

| Variable | Purpose |
|---|---|
| `GUARDIAN_LLM` | Enables the optional external LLM step when explicitly set to an accepted enabled value |
| `GUARDIAN_STRICT` | Overrides `strictOutbound`; `1`, `on`, `true`, and `yes` enable strict mode. Any other non-empty value disables it |
| `GEMINI_API_KEY` | Gemini provider key |
| `GROQ_API_KEY` | Groq provider key |
| `GEMINI_MODEL` | Overrides the Gemini model |
| `GROQ_MODEL` | Overrides the Groq model |
| `GUARDIAN_LLM_TIMEOUT_MS` | Per-provider timeout in milliseconds |
| `GUARDIAN_LOG` | Log level: `debug`, `info`, `warn`, or `error` |
| `GUARDIAN_ROOT` | Workspace root override |
| `GUARDIAN_ENV_FILE` | Explicit environment-file path |

The optional LLM step is disabled by default.

Default provider models:

- Gemini: `gemini-3.1-flash-lite`
- Groq: `openai/gpt-oss-120b`

When both provider keys are configured, Gemini is attempted first and Groq is used as a fallback. If only one key is configured, only that provider is available.

The default per-provider timeout is 12 seconds. It can be configured with `GUARDIAN_LLM_TIMEOUT_MS`, within the supported range of 200 ms to 60 seconds.

### Supplying provider API keys

The recommended approach for MCP clients is to provide credentials through the MCP server's `env` configuration. Add the variables to the generated `codeguardian` server entry:

```json
{
  "mcpServers": {
    "codeguardian": {
      "command": "node",
      "args": [
        "/absolute/path/to/code-guardian-ai/bin/cli.js",
        "serve",
        "--root",
        "/absolute/path/to/your-project"
      ],
      "env": {
        "GUARDIAN_LLM": "on",
        "GEMINI_API_KEY": "YOUR_GEMINI_API_KEY",
        "GROQ_API_KEY": "YOUR_GROQ_API_KEY"
      }
    }
  }
}
```

Use the actual paths printed by `guardian init`. Include only the provider keys you intend to use. Keep real keys private and never commit them to your repository. The `env` block above is an example; `guardian init` does not insert real API keys for you.

Alternatively, provide credentials through a private environment file:

- Set `GUARDIAN_ENV_FILE` to the absolute path of that file.
- If `GUARDIAN_ENV_FILE` is unset, GuardStack AI looks for `.env` in its package installation directory.
- It does not automatically load `.env` from the workspace being analysed.

The file can contain entries such as:

```dotenv
GEMINI_API_KEY=your_gemini_key
GROQ_API_KEY=your_groq_key
GUARDIAN_LLM=on
```

On Unix-like systems, restrict file permissions with `chmod 600 /path/to/private.env`. On Windows, use file permissions to restrict access to your user account. Do not paste real credentials into issues, logs, screenshots, or source control.

External requests are made only when all of the following are true:

1. `GUARDIAN_LLM` is explicitly set to `on`, `true`, `1`, or `yes`.
2. `.guardianrc` enables the optional LLM step with `"llm": true`.
3. At least one supported provider key is available.
4. The operation has not explicitly disabled the LLM step with `--no-llm`.

Having an API key configured does not enable external processing by itself. If any required condition is missing, GuardStack AI stays in local mode.

---

## How analysis works

GuardStack AI uses deterministic indexing and static analysis rather than relying on an LLM to discover code-quality findings.

### 1. File discovery and indexing

The workspace is traversed in a deterministic, sorted order, subject to configured discovery and indexing limits.

File content is hashed with SHA-256. The hash is used to determine whether cached analysis remains valid.

Partial scans do not evict the entire existing cache. Resource limits are applied to prevent unexpectedly large workspaces from consuming unbounded time or memory.

### 2. Parsing and symbol extraction

Tree-sitter parsers are used to extract supported language structures.

The current supported languages are:

- TypeScript
- JavaScript, including JSX, ESM, and CommonJS patterns
- Python

The index records relevant declarations, references, imports, exports, and relationships.

Unused-import analysis includes scope-aware handling to avoid treating every textual occurrence as a valid reference.

### 3. Import resolution

Import resolution handles common project structures, including:

- Relative imports.
- TypeScript and JavaScript aliases.
- `tsconfig` and `jsconfig` path mappings.
- Workspace package exports.
- Python import roots and relative imports.

Unsupported or ambiguous resolution is reported as a limitation rather than automatically treated as a broken import.

### 4. Duplicate detection

Duplicate analysis uses more than one signal:

- Duplicate symbol detection.
- Duplicate function-body matching.
- Similarity based on structural patterns.

Similarity findings are evidence for review, not proof that two implementations are interchangeable.

### 5. Unused-code analysis

The analyzer looks for code that appears unused, including imports, exports, and files.

Findings use different confidence levels because static analysis cannot always determine how a project is used at runtime.

For example, a public API, dynamically loaded module, framework convention, or external entry point may be used without a direct reference visible to the analyzer.

Configured entry points and exceptions can help account for these patterns.

### 6. Dependency cycles

Import relationships are used to identify circular dependencies.

Resolution limitations can affect cycle detection, so unsupported import patterns are not silently treated as fully understood.

### 7. Local retrieval

Code retrieval uses lexical scoring with IDF-style weighting over indexed symbols and code metadata.

It does not require embeddings or a hosted vector database.

### 8. Change validation

In a Git repository, validation reconstructs the selected base state and compares its findings with those in the current workspace.

The comparison accounts for changed files and relevant configuration or manifest changes.

By default, pre-existing findings are not reported as new issues. Use `--all` when you want to include them.

Validation can be marked partial when the base state or changed-file coverage cannot be fully compared. Use `--fail-on-partial` in workflows where partial validation should fail the command.

### 9. Configuration weakening

Validation can identify changes that weaken analysis configuration.

The `--config-policy` option controls how these changes are handled:

- `warn`: report the change.
- `fail`: fail validation.
- `approve`: explicitly accept the configuration change.

### 10. Resource and token budgets

Discovery, indexing, file sizes, and retrieved context are bounded by configuration.

Context retrieval reports token usage and indicates when content has been omitted or truncated. Token estimates are budgeting estimates, not guarantees of a provider's exact tokenizer count.

---

## Security model

GuardStack AI is designed around local-first operation and explicit control over outbound processing.

### Workspace boundaries

Workspace operations are restricted to the selected project root. File access and configuration writes use checks intended to prevent symlink-based escapes and unsafe file handling.

Sensitive files and unsupported file types are excluded from ordinary source indexing.

Git operations use controlled process execution rather than shell-interpolated commands.

### Outbound data controls

External LLM requests pass through a central outbound-processing path.

The masking layer supports built-in detection and user-defined patterns and literals. Pattern execution is bounded. If masking fails, the outbound request is blocked rather than sending unprocessed text.

`strictOutbound` enables fail-closed outbound checks. In addition to secret masking and re-scanning, strict mode blocks payloads containing content the masker cannot verify, such as high-entropy key-like strings, encoded blobs, binary data, or text beyond its scanning limits. `GUARDIAN_STRICT` can override this setting through the environment.

### Model output

External model output is treated as untrusted input and validated before being used as an optimization result.

The model does not receive unrestricted access to the workspace or the ability to execute project commands.

### Prompt injection and limitations

Prompt-injection and secret-masking protections reduce risk; they do not guarantee detection of every malicious instruction or sensitive value.

GuardStack AI is an analysis and context tool, not a security boundary around the coding assistant. It does not intercept the assistant's actions or guarantee that the assistant follows its recommendations.

Review generated code and validate changes using your normal development and security processes.

---
## Resource limits and failure behaviour

GuardStack AI applies resource limits to keep workspace analysis bounded. When a limit prevents complete analysis, the result is reported as partial or degraded rather than being presented as complete.

### Indexing and parsing

- File discovery and indexing are subject to configured limits and time budgets.
- Files exceeding configured size or resource limits may be skipped.
- Syntax trees exceeding 1,000 nesting levels or 750,000 nodes are marked degraded and are not used for normal symbol extraction.
- Malformed or unsupported syntax can produce partial analysis or lower-confidence findings.
- Parser resource limits protect against excessive memory use and call-stack depth. They do not interrupt a synchronous parser while it is running.

### Local cache

The `.guardian/` directory stores workspace-specific cache data. If persistent cache initialization is unavailable, the application can use an in-memory fallback.

The cache should not be committed to version control.

### External provider failures

When external LLM mode is enabled, the provider chain uses Gemini first and Groq as a fallback when both are configured.

Provider errors, timeouts, rate limits, and unusable responses are handled through fallback and retry controls. If no provider returns a usable response, the operation uses its local result where possible.

Requests blocked by outbound-data policy are not sent.

### MCP transport

The MCP server communicates over stdio. Protocol messages are written to standard output, while diagnostic logs go to standard error so they do not corrupt the protocol stream.

---

## Known limitations

GuardStack AI uses static analysis. It cannot determine every runtime behaviour or project convention.

Important limitations include:

- Dynamic imports, reflection, plugin registries, and runtime-generated references can make code usage difficult to determine.
- Framework conventions and external entry points may make apparently unused code necessary.
- Complex aliasing and package-resolution behaviour may not be fully supported.
- Structural similarity does not establish that two functions have identical behaviour.
- Lexical retrieval can miss conceptually related code when a query uses different terminology.
- Python and JavaScript projects can contain dynamic patterns that static analysis cannot resolve reliably.
- Syntax errors and damaged source files can reduce parsing confidence.
- Results depend on the selected workspace, configuration, entry points, ignore rules, and resource budgets.

- Thresholds (near-duplicate 0.82, short-function floors, maturity score bands) are reviewed defaults that were not calibrated on real repositories; see "Threshold review" in [docs/ACCURACY.md](docs/ACCURACY.md).
- Workspace maturity is a heuristic: a single top-level Python package reads as one module, layer-like folder names and root tooling files add some score without imports, a stale `maturity.profile` override stays in force with a warning, and a partial index lowers confidence. See [docs/maturity.md](docs/maturity.md).
- Known false positive: two short structurally identical functions that differ only by a literal can be reported by `similar-structure`.

Source-level analysis currently focuses on TypeScript, JavaScript, and Python. Other file types do not receive equivalent source-level analysis.
---

## Evaluation and measured behaviour

GuardStack AI was tested against real repositories, controlled seeded defects, and independent analysis tools in earlier releases. **Those results (this section's repository checks, seeded-defect count and benchmark tables) were recorded then and were not reproduced for the current milestone work**: the real-repository harness needs network access and the final verification run could not be executed (see [docs/QUALITY-AND-VERIFICATION.md](docs/QUALITY-AND-VERIFICATION.md)). Detector accuracy on labelled fixtures, its limits and the threshold review are in [docs/ACCURACY.md](docs/ACCURACY.md).

These results describe specific test sets and environments. They are not a universal accuracy guarantee.

### Repository checks

The evaluation included:

- Express
- Got
- Zod
- Next Learn
- Requests
- Click

Independent-tool comparisons produced the following results:

- **TypeScript compiler:** agreed with 8 findings, with 0 missed across four checked TypeScript repositories.
- **Pyflakes:** matched 6 of 8 checked cases across Requests and Click.

Agreement with another tool is useful evidence for the cases tested. It does not establish that every finding is correct or that every possible issue is detected.

### Seeded-defect tests

Across six repositories containing controlled defects, GuardStack AI detected **36 of 36 seeded defects**.

This measures detection of the defects deliberately introduced for the test. It should not be interpreted as 100% accuracy on arbitrary codebases.

### Benchmark environment

The following measurements were collected on Linux x64 with a 1-vCPU Xeon environment and Node.js 22.

Values are medians across three runs. RSS includes the process baseline.

| Repository | Cold scan | Warm scan | Analysis | Retrieval | Validation | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|
| Synthetic 2,000 files | 0.76 s | 0.10 s | 0.08 s | 37 ms | 0.29 s | 205 MB |
| Express | 0.60 s | 0.02 s | 0.01 s | 2 ms | 0.16 s | 150 MB |
| Got | 1.50 s | 0.01 s | 0.02 s | 15 ms | 0.45 s | 184 MB |
| Zod | 3.10 s | 0.06 s | 0.18 s | 47 ms | 0.78 s | 197 MB |
| Next Learn | 0.25 s | 0.02 s | 0.02 s | 9 ms | 0.26 s | 151 MB |
| Requests | 0.31 s | 0.01 s | 0.01 s | 3 ms | 0.28 s | 152 MB |

Additional measurements for this release (`node --import tsx bench/run.ts --files 2000 --runs 3`, Linux x64, 1-vCPU Xeon 2.30 GHz, Node.js 22.23, synthetic 2,000-file repository, median of three runs; not comparable with the table above, which was taken in another session):

| Measurement | Result |
|---|---:|
| Cold index | 849 ms (800 to 1521); a later run on a 2.10 GHz vCPU: 1,522 ms (1,306 to 2,239) |
| Warm index | 174 ms (106 to 178) |
| Incremental index, 25 changed files | 158 ms (108 to 166) |
| Analysis including all duplicate rules | 100 ms (86 to 117) |
| Retrieval per query | 28 ms |
| `find_reusable_code` per query, first pass / repeated | 33.6 ms / 20.8 ms |
| Peak RSS | 201 MB |

Cold-index time varies most between runs and machines (nearly 2x between the two runs above, on a single shared vCPU), so read it as a range, not a single figure. The same later run measured warm index 173 ms, analysis 128 ms, retrieval 34 ms per query and peak RSS 226 MB, within about 25% of the table. The command above reproduces these on your own machine.

Large-file and dependency-heavy retrieval are covered by correctness tests (`test/context-intelligence*.test.ts`), not by a timed benchmark.

These measurements describe the tested environment and repositories. Actual results depend on hardware, project size, file types, and configuration.

### Platform testing

The repository's CI workflow (`.github/workflows/ci.yml`) is configured to run test, type-checking, build, and packaging checks as a six-job matrix:

- Ubuntu, macOS and Windows
- Node.js 22 and 24

The Windows CI jobs also include a gate (`scripts/assert-windows-evidence.mjs`, run by the "Windows evidence" step of `.github/workflows/ci.yml`) that requires **46** named tests to run (not skip) and pass, each exactly once: 18 process-tree termination and Windows ACL tests, 2 lock-owner link tests, 20 link, junction, removal-race and NTFS-tunneling tests, 3 ACL and reparse-point tests, 1 positive ACL test (a private key directory beside the workspace is accepted and the key is written there) 1 SQLite cache ACL fallback test (a `.guardian` denied by an ACL gives an in-memory cache, creates no cache files, and works again once the ACL is restored) and 1 ACL inheritance test (`test/windows-acl-inheritance.test.ts`: the `D:` to `D:AI` change made by a restrict-and-restore leaves the ACLs of existing and new children, and the propagation of a later change on the parent, the same as in an untouched sibling tree). A skipped, missing, failed or duplicated test fails the gate.

**Where that gate stood (2026-12-13 and 2026-12-14; historical, superseded by the 2026-12-16 paragraph below).** *Owner-reported* (local Windows x64, Node.js v24.16.0; not CI, not run by the agent that prepared this snapshot; the output is not stored in this repository): the earlier **44-test** gate passed on Windows. The gate then required **45** tests; the added one was the SQLite cache ACL fallback test. Its earlier version (restored ACE list compared only) passed 1/1 on Windows, but the stricter version (deny entries, control flags, comparison with an untouched sibling, creating, reading and deleting a file, inheritance of a new `cache.db`) **has not been verified on Windows**. Therefore **the 45-test gate has not been verified on Windows**, and **no GitHub Actions run of this exact snapshot has been observed**. These results do not establish release readiness. *Correction pass of 2026-12-14 (focused Linux tests only; the full suite, build and Windows runs are still outstanding):* the ACL fallback test now marks its restore complete only after reading and verifying the restored DACL, and compares the protection of the child `cache.db`; the earlier statement that the `D:` to `D:AI` change is harmless is withdrawn (it is unproven for propagation until the new Windows-only `test/windows-acl-inheritance.test.ts`, which was not yet part of the gate then, passes on Windows); and the content check before a verified delete now re-examines the descriptor and reads twice, which narrows but does not close the window of a concurrent write (it is not an atomic delete). Details: `CHANGELOG.md`, `docs/QUALITY-AND-VERIFICATION.md`.

**Where that gate stands (2026-12-16).** The gate now requires **46** tests: `test/windows-acl-inheritance.test.ts` is part of it and of the "Windows evidence" step of `.github/workflows/ci.yml`. **Nothing in the 46-test gate has been run on Windows by the agent that prepared this snapshot**, and the ACL inheritance test has never been run on Windows by anyone (it is new); on Linux it is skipped, which fails the gate by design. The release gate (`scripts/assert-ci-success.mjs`) now also re-reads a single-page list, fingerprints `head_sha`, `path` and `event` of each run, and refuses a malformed Windows `steps` list or entry. It has been exercised only against mocked API responses, **not against the real GitHub API**, and **no GitHub Actions run of this exact snapshot has been observed**. The Linux results of this pass are in `CHANGELOG.md` (2026-12-16) and `docs/QUALITY-AND-VERIFICATION.md`; they do not establish production readiness.

**Verification status.** The table below is the last fully recorded Windows run, of the 2026-12-05 snapshot, **locally on Windows x64 with Node.js v24.16.0 only**. Later changes have been verified only as stated after the table. GitHub Actions results for this snapshot have **not** been established: Linux, macOS and Node 22 results are pending, and the six-job matrix must not be read as having passed. CI coverage would not be exhaustive end-to-end testing on every machine or project configuration in any case.

### Verification status of the current snapshot

Package `code-guardian-ai` 0.3.1; Windows x64, Node.js v24.16.0; run locally by the project owner (full detail and limits: [docs/QUALITY-AND-VERIFICATION.md](docs/QUALITY-AND-VERIFICATION.md) section 17).

| Check | Result |
|---|---|
| Full test suite | 2,038 tests in 34 suites (runner count): 1,976 passed, 0 failed, 62 skipped |
| Focused model-output tests | 33 passed, 0 failed, 0 skipped |
| Focused prompt, MCP and security regression tests | 106 total: 104 passed, 0 failed, 2 skipped |
| Type check (`npm run typecheck`) | passed |
| Production build | passed (build manifest: 133 source files, 133 compiled files) |
| Package smoke test (`npm run pack:smoke`) | passed: tarball contents and exclusions, clean install, Windows CLI launchers, installed `doctor`, `scan` and `find`, MCP `initialize`, `tools/list`, `get_codebase_context`, clean shutdown, global install |
| Windows evidence gate (as it was then) | 18 required process-safety and ACL tests passed (the gate has grown since, to 46 tests) |
| Production dependency audit (`npm audit --omit=dev`) | 0 vulnerabilities found (production dependencies only, at the time of the run) |

**Later owner-reported Windows run (before the Windows security coverage changes of 2026-12-12).** The project owner reported a full local run of 2,311 tests: 2,210 passed, 0 failed, 101 skipped, and a separate pass of the NTFS tunneling test (184/184). The date and the exact environment of that run were not recorded in this repository, and **it is not verification of the 2026-12-12 changes** (the new junction, removal-race, ACL and reparse-point tests and the 43-test gate). Those have been run on Linux only, where the Windows-only tests are skipped; they need a Windows rerun, with the exact commands in `docs/QUALITY-AND-VERIFICATION.md` (section 3), before any Windows claim is made for them.

**Most recent owner-reported full Windows run (after the cleanup-content recheck patch; Windows x64, Node.js v24.16.0, local, not CI; date not recorded).** 2,361 tests: 2,273 passed, 0 failed, 88 skipped. It predates the 2026-12-13 corrections to the SQLite cache ACL fallback test and the new SDDL helper tests, so it does not verify them, and it does not show that the 45-test or the 46-test gate passes.

The 62 skipped tests of the 2026-12-05 run are platform, environment or optional-test skips (for example tests that need symbolic links, POSIX permissions, a non-Windows platform or a browser), and are not counted as passes. **Not established for this snapshot:** Linux, macOS and Node 22 results (including GitHub Actions), the six-job matrix, runs inside real AI clients, and any publication to npm. The audit result covers production dependencies only; it does not show that no vulnerability exists anywhere.

---

## Development

### Set up the repository

```bash
git clone https://github.com/Ayush8092/GuardStack-AI.git
cd GuardStack-AI
npm ci --ignore-scripts
```

Build the project:

```bash
npm run build
```

Check the local environment:

```bash
node bin/cli.js doctor
```

### Development commands

| Command | Purpose |
|---|---|
| `npm run typecheck` | Run TypeScript type checking |
| `npm test` | Run the test suite |
| `npm run build` | Build the project |
| `npm run bench` | Run analysis benchmarks |
| `npm run bench:mcp` | Run MCP benchmarks |
| `npm run pack:smoke` | Test the packed package and installation |
| `npm run dev -- scan --root ../some-project` | Run the CLI from the development environment |

The package smoke test checks the packed artifact and exercises installation and CLI/MCP behaviour.

### Package contents

The npm package includes the CLI, compiled output, license, environment example, and README.

Tests, source-only development files, local caches, and workspace data are not intended to be part of the published package.

---

## License

GuardStack AI is released under the [MIT License](LICENSE).

## Duplicate and redundant code detection

Seven rules look for repeated or redundant code. Each says how it knows, and none claims two functions behave the same.

| Rule | What it means | Confidence |
| --- | --- | --- |
| `duplicate-body` | Same body once whitespace is ignored, with the same parameter count. Functions, methods and whole classes. | high |
| `similar-structure` | Same syntax tree after renaming locals and normalizing literals and type annotations. Called names and property names must match. | medium; low for UI components, decorator-registered code, framework entry points, adapter/handler/strategy directories and groups of more than 8 |
| `near-duplicate` | Overlap of normalized token shingles at or above `nearDuplicateThreshold` (default 0.82), same parameter count. **A hint, never a confirmed duplicate.** | always low, severity low |
| `repeated-logic` | The same run of 3 consecutive statements (every name the function declares, parameters and variables, renamed by order of use; literals normalized; called functions, imported and global names and member names kept) inside two or more functions that differ elsewhere. Only runs with logic are hashed: a branch plus a call, or at least two different calls. Pairs already reported as exact, structural or near duplicates are left to those findings. **A hint, never a confirmed duplicate; no canonical implementation is suggested.** | always low, severity low |
| `redundant-wrapper` | The whole body is one call to another function with the function's own plain parameters, in order. | high only for a private wrapper of a function in the same file; medium for a private wrapper of an imported function; low for exported wrappers and for callees that cannot be resolved |
| `duplicate-symbol` | Same name in several files (name only). | low |
| `compat-shim` | A small file whose own path says it is a compatibility layer (a path segment such as `compat`, `legacy`, `deprecated`, `shim`, `polyfill`, `backcompat`) that declares nothing and only re-exports modules of this project, while other non-test files still import through it. Not reported for tests, entry points, package public entries or damaged files, and a re-export-only barrel without such a name is never reported. Files over 30 lines are not considered. | severity low; confidence medium on a complete scan, low on a partial one |

Every duplicate finding carries a structured `duplicate` object: detection type, similarity and how it was measured, confidence, source locations, the implementation to reuse and why, and per-location parameter, call and identifier differences.

What is deliberately **not** reported: forwarders that reorder, drop or add arguments, use defaults or destructuring, add a literal or transform an argument, catch errors, change types or async-ness, or have a second statement (adapters); wrappers of globals such as `String` or `parseInt`; overloads, accessors, constructors, dunder methods; methods of classes that extend or implement something (as structural matches); React components, route handlers and decorated functions (as near-duplicates).

`nearDuplicateThreshold` (0.5 to 1) tunes near-duplicates; `"rules": { "near-duplicate": "off" }` disables them. Raising the threshold in a change is reported by `validate` as a weakened configuration.

Known limits: functions under 120 characters (exact) or 40 tokens (structural, near) are not compared; near-duplicate scores above roughly 130 tokens are estimates from a 128-value sketch; wrapper callees are resolved by name in the same file or through a direct import only (not barrels, aliases or packages); `repeated-logic` only compares runs of 3 consecutive statements at the top level of a function body (at most 24 runs hashed per function, at most 80 statements read). A function that exceeds this is named in the finding's caveats and counted in the analysis limits (`guardian scan`, `scan --json` `analysisLimits`, `guard` and `check` output), so a clean result is never read as full coverage. Every name the function declares (its parameters and its variables, whether declared inside the run or before it) is renamed by order of use inside the run, so the same logic matches under other names; called functions, imported and global names and member names (`account.owner`, a keyword argument such as `timeout=`) are compared as written. Renaming matches variables by where they are used, not by what they hold, so a swapped argument order that uses each variable once can look identical; that is one reason the finding is always a low-confidence hint. Overlapping matches become one finding spanning the whole run, and each finding names exactly two functions, so a new copy only adds the pairs it takes part in. A block shared by more than 8 functions is treated as a convention and not reported (the limits say how many were left out). The rule skips React components, test files, framework entry points, registered handlers, overrides of an inherited method, and pairs already reported as exact, structural or near duplicates. It reports at most 60 findings, does not look for code repeated inside one function, and is not part of the maturity drift rules or the cross-module severity raise.

`"rules": { "repeated-logic": "off" }` disables it. The cache format is version 12 (10 added the window hashes, 11 changed how they are normalized, 12 records import bindings so redundant wrappers resolve through aliases, default and namespace imports and barrels); a cache from an older version is rebuilt, never compared.

## Architecture graph and bloat heatmaps

`guardian graph export` writes the dependency topology that `scan` already computes (files, modules, packages, import, type-only, re-export, require and lazy edges, cycles, layers, no-importer leads, duplicate clusters, per-function cyclomatic complexity) as one deterministic, versioned JSON document. `guardian graph report` turns the same document into a single local HTML file with graph navigation, search, severity/confidence filters, a complexity treemap, duplicate comparison and an analysis-completeness banner. Nothing is uploaded: the report carries a policy that forbids every network request, and no source code is embedded unless you pass `--snippets`.

```bash
guardian graph export -o graph.json --min-severity medium
guardian graph report                       # .guardian/architecture.html
guardian graph report --path "src/**" --snippets
guardian graph validate graph.json
```

Complexity is measured for TypeScript, TSX, JavaScript and Python only; other files have no value, never an estimate. Anything that says "no importer found" is a lead with a certainty label, never a verdict. Full documentation: [docs/architecture-graph.md](docs/architecture-graph.md) and [docs/graph-schema.md](docs/graph-schema.md).

Output files (`-o`, and the default `.guardian/architecture.html`) are written through the secure file layer: a symbolic-link or junction parent directory is refused, the destination is replaced by rename rather than opened, and a failure removes only what the command created. Filters: `--path` (gitignore syntax), `--module`, `--rule`, `--min-severity`, `--min-certainty confirmed|high|medium|low|unknown` (applies to findings, cycles, leads, hotspots and functions; `confirmed` keeps only measured or structural facts such as cycles and clean function counts), `--cycles-only`, `--with-findings`; they combine as an intersection. `guardian graph validate` exits 0 for a valid document, 1 for an invalid one (including another major schema version or metrics that do not add up), and 2 when the file is missing or is not JSON. Measured limits and known limitations: [docs/QUALITY-AND-VERIFICATION.md](docs/QUALITY-AND-VERIFICATION.md).

## Pre-commit diff guard

`guardian hook install` adds a Git pre-commit hook that runs `guardian guard --staged`: it analyses the **staged content** (not the
working tree), compares it with `HEAD`, and blocks the commit only for findings the change **introduces** and the policy puts in the
block tier (by default: severity high, confidence at least medium). An existing hook is kept and still runs first. A commit can be
skipped on purpose with `GUARDIAN_BYPASS="<reason>" git commit`, which is recorded. The same policy runs in CI with
`guardian guard --base origin/main`. See [docs/pre-commit-guard.md](docs/pre-commit-guard.md) for the policy format, the hook
behaviour and CI examples ([docs/ci](docs/ci)).
