# Security Policy

## Supported Versions

Security fixes are prioritized for the latest released version of GuardStack AI.

The `main` branch may contain unreleased changes. Users should update to the latest release when security fixes become available.

## Reporting a Vulnerability

Please report suspected security vulnerabilities through GitHub's **Private Vulnerability Reporting** feature:

https://github.com/Ayush8092/GuardStack-AI/security/advisories/new

Do not report undisclosed vulnerabilities through public GitHub issues, pull requests, or discussions.

If private vulnerability reporting is unavailable, open a public issue requesting a private reporting channel. Do not include exploit details, credentials, tokens, or other sensitive information in that issue.

## What to Include

When reporting a vulnerability, include:

- A description of the affected component and potential impact.
- The affected GuardStack AI version, operating system, and Node.js version.
- Reproduction steps or a minimal proof of concept.
- Any relevant logs or error messages, with secrets and personal information removed.
- Whether the issue requires specific configuration, permissions, or user interaction.

Please avoid including real API keys, access tokens, private source code, or other sensitive data in reports.

## Scope

Examples of security issues worth reporting include:

- Workspace path traversal or unauthorized file access.
- Symlink or hard-link handling that allows operations outside the selected workspace.
- Exposure of secrets or sensitive workspace content through logs, cache files, or outbound LLM requests.
- Unsafe command or process execution.
- MCP or CLI input handling that enables unintended access or execution.
- Cache integrity failures that allow untrusted data to be treated as verified results.
- Vulnerabilities in dependencies that materially affect GuardStack AI.

## Security Design Limitations

GuardStack AI is a local-first code analysis and context tool. Its security controls reduce risk but do not guarantee detection of every malicious instruction, secret, or unsafe code pattern.

It does not intercept or control the actions of an AI coding assistant, and it is not a replacement for operating-system isolation, access controls, or independent security review.

Prompt-injection findings or static-analysis inaccuracies alone are not necessarily security vulnerabilities. Reports should demonstrate a concrete security impact or a meaningful bypass of an implemented security control.

## Security Controls and Their Evidence Level

This section separates three things that are easy to confuse: a control that exists in the code, a test that exercises it, and a result that someone has verified independently. It describes the current snapshot (package `code-guardian-ai` 0.3.1, documentation reconciled 2026-12-05). It is not a guarantee.

### Implemented in code (as read from the source)

- **Local-first operation.** Indexing, parsing, retrieval, caching, validation and the architecture graph run on the local machine and need no external service. Nothing is sent to an external model unless `GUARDIAN_LLM=on` (or an accepted equivalent) is set, `.guardianrc` allows it with `"llm": true`, a provider key exists, and the operation does not pass `--no-llm` (`src/core/llm/policy.ts`). Without these the policy fails closed.
- **Optional outbound LLM request.** When enabled, the payload is the developer's request, up to eight matching symbol signatures with file paths, and a folder summary; source file bodies are not part of it. The payload passes through the central outbound path (`src/core/security/outbound.ts`) and the masking layer (`src/core/security/masker.ts`); if masking fails the request is blocked. `strictOutbound` (or `GUARDIAN_STRICT`) additionally blocks content the masker cannot verify. `guardian optimize --dry-run` shows the masked payload without sending it. Provider order is Gemini first, Groq as fallback, when both are configured. Model output is treated as untrusted and validated before use.
- **Secret handling boundaries.** Provider keys are read from the environment, from the MCP server's `env` block, or from an explicit `GUARDIAN_ENV_FILE`; GuardStack AI does not write `.env`. It writes `.guardianrc` only when you ask it to persist a maturity override (`guardian maturity set` or `auto`, as read from `src/cli/commands/maturity.ts`). Masking reduces accidental disclosure and cannot detect every secret. Keys and masked values are not intended to appear in logs (diagnostic output goes to standard error, never to the MCP protocol stream on standard output).
- **Workspace and file-system safety** (`src/core/security/safe-file.ts`, `src/db/client.ts`): operations are limited to the selected root; symbolic-link and hard-link escapes are checked for; files are created exclusively and replaced by rename; the `.guardian` directory is bound by identity and falls back to an in-memory cache when it cannot be proven; on Windows, state-directory ACLs are checked (`src/db/windows-acl.ts`).
- **Process execution.** Git is run through controlled process execution rather than shell-interpolated commands; cancellation and shutdown end the Git process tree (on Windows with `taskkill`, reported as degraded cleanup when it cannot be confirmed).
- **Cache integrity.** Stored analysis results are signed with HMAC-SHA256 and are used only if the signature verifies (`src/db/cache-key.ts`).
- **Resource bounds.** File size, file count, parse depth and node limits, regex execution and indexing time budgets are bounded; a scan that hits a limit is reported as partial or degraded rather than complete.
- **MCP transport.** The server speaks stdio only, with protocol output on standard output and logs on standard error; there is no network listener.
- **Client integration files.** `guardian integrations setup` shows the planned edit and asks first; `remove` removes only what setup added; client files are written atomically, backed up, and protected by cross-process locks; ambiguous or damaged managed blocks are refused rather than overwritten.
- **Supply-chain and release controls in the repository.** `dist/` integrity manifest (`scripts/dist-integrity.mjs`), a CodeQL workflow, pinned workflow actions, and a `verify-ci` job in `publish.yml` that requires a successful CI run for the tagged commit. The GitHub Environment approval gate is documented but **not enabled**.

### Covered by automated tests (local Windows run, 2026-12-05)

The full suite on Windows x64 / Node.js v24.16.0 ran 2,038 tests with 1,976 passed, 0 failed and 62 skipped; 18 required Windows process-safety and ACL tests passed; a focused prompt, MCP and security regression run passed 104 of 106 with 2 skipped (inapplicable fixtures on Windows). The package smoke test passed, including the installed MCP server's protocol and process-cleanup checks. Skipped tests are not passes, and Windows coverage is not universal Windows filesystem coverage.

### Not independently verified

- Linux, macOS and Node 22 results for this snapshot, including GitHub Actions, have not been established.
- No external security review or penetration test has been performed.
- Real AI clients (Claude Code, Codex, Cursor, GitHub Copilot) have not been independently tested against the integration hooks.
- `npm audit --omit=dev` reported 0 vulnerabilities for the production dependencies at the time of the local run. That is a statement about known advisories in that dependency tree at that time. It does not show that GuardStack AI or its dependencies are free of vulnerabilities, and it does not cover development dependencies.

## Disclosure

Please allow the maintainers reasonable time to investigate and address a reported vulnerability before publicly disclosing technical details.

There is currently no formal bug-bounty program or guaranteed response-time commitment.
