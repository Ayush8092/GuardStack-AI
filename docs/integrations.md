# AI client integrations (Milestone 6)

GuardStack connects to AI coding clients only through mechanisms the vendors document. Where a client offers a hook that can add context to
a prompt, GuardStack uses it and the context really is added automatically. Where it does not, you get MCP tools and project instructions,
and this document says plainly that the assistant then decides whether to call them. Capabilities were read from the vendors' pages on
2026-11-26; no real client was started (see QUALITY-AND-VERIFICATION.md).

## Capability matrix

| | Claude Code | Codex CLI (ChatGPT account) | Cursor | GitHub Copilot (VS Code) | ChatGPT web/apps |
|---|---|---|---|---|---|
| Automatic context | **per prompt** | **per prompt** | **session start only** (fixed reminder) | none | none |
| Mechanism | `UserPromptSubmit` hook returning `additionalContext` | `UserPromptSubmit` hook, Claude-compatible schema | `sessionStart` hook returning `additional_context` | n/a | n/a |
| MCP (local stdio) | yes | yes | yes | yes | **no** (remote servers only) |
| Hook files | `.claude/settings.local.json`, `~/.claude/settings.json`, `.claude/settings.json` | `~/.codex/hooks.json`, `.codex/hooks.json` | `~/.cursor/hooks.json`, `.cursor/hooks.json` | none installed | none |
| MCP files | printed `claude mcp add` command | `~/.codex/config.toml`, `.codex/config.toml` | `~/.cursor/mcp.json`, `.cursor/mcp.json` | `.vscode/mcp.json` | none |
| Instructions file (opt-in) | `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` | `.github/copilot-instructions.md` | none |
| Permission step | workspace trust; `/hooks` | you must review and trust the hook in `/hooks` | trusted workspace; Hooks tab | VS Code asks to trust the MCP server | n/a |

Why the gaps are real, not omissions:

- **Cursor.** `beforeSubmitPrompt` can only allow or block a prompt; it cannot add context. `sessionStart` can add context but runs before any prompt
  exists and is documented as fire-and-forget. GuardStack therefore adds a short fixed reminder and says it is not task-specific.
  Cursor forum reports (topics 158452, 174143, 175948) say the added context was dropped in some versions and windows even though the hook ran
  (for example a chat created while the window was still loading its hooks, and the Agents Window). Not reproduced here, so treat the MCP tools as
  the dependable path. One reply in topic 175948 suggests `beforeSubmitPrompt` can return `additional_context`; Cursor's documentation was not
  found to say so, so GuardStack does not rely on it.
- **GitHub Copilot.** Command hooks exist (CLI generally available, VS Code preview) but the prompt-submitted event is observational for command hooks;
  `additionalContext`/`modifiedPrompt` belong to the embedded Copilot SDK, not to the editor. No automatic mode is offered.
- **ChatGPT web/apps.** Developer mode reaches remote MCP servers only. Exposing a local GuardStack server would send repository context off the
  machine, so it is not done. Use the Codex adapter, or `guardian integrations context "<task>"` and paste the result.
- Other clients (Windsurf, Gemini CLI, Cline and so on) were not audited and have no adapter; none is claimed.

Open points to check on your own versions (also shown by `guardian integrations list`): a user report that Claude Code's VS Code extension did not
pass `additionalContext` on one version; the exact Codex reply shape and Windows command syntax; the `.vscode/mcp.json` schema and the Cursor/Codex
MCP file schemas were written from the vendors' documented formats and not exercised against the clients.

## Commands

```
guardian integrations list [--json]                 what each client supports, detection, what is configured
guardian integrations status [client] [--json]      installed entries, repository settings, stale launchers
guardian integrations setup <client> [--scope local|user|project] [--mode automatic|manual]
        [--launcher path|bin] [--no-mcp] [--instructions] [--dry-run] [--yes]
guardian integrations remove <client> [--dry-run] [--yes]
guardian integrations enable|disable [client]       per repository (all clients, or one); client files untouched
guardian integrations mode <manual|automatic> [client]
guardian integrations configure [--max-tokens n] [--timeout-ms n] [--max-prompt-chars n] [--min-prompt-chars n]
        [--privacy-level full|paths-only] [--log metadata|off]
guardian integrations context <task...>             manual context preparation (what the hook would add)
guardian integrations config <client>               print the configuration setup would write; writes nothing
guardian integrations log [--tail n]                metadata log of automatic runs
```

`setup` prints what the automation does, warnings (a launcher that does not exist, `guardian` missing from the PATH, the hook already installed in another scope so it
would run twice), the exact change to each file, and asks before writing (`--yes` skips the question; without a terminal it
refuses to write). `--dry-run` writes nothing. Defaults: Claude Code `--scope local` (an uncommitted file); Codex and Cursor `--scope user`;
Copilot `--scope project`. `--launcher path` runs this installation (`node <bin/cli.js>`); `--launcher bin` runs `guardian` from the PATH and is the one to use in
files you share. Both need `node` / `guardian` on the PATH of the client's process. Project-level files for Codex, Cursor and Copilot are shared by
default; with `--launcher path` they would hold a path on your machine, and setup warns.

## What the automation does

1. The client runs `guardian integrations hook <client>` and passes JSON on stdin (prompt, working directory).
2. The hook looks for `.guardian/integrations.json` upwards from the working directory. None found: it prints nothing (a global hook is inert in
   repositories you did not set up). Disabled, client disabled, or manual mode: nothing.
3. Slash commands and prompts shorter than `minPromptChars` (default 20) get no lookup.
4. It uses the existing index and cache (`indexProject`, so unchanged files are not re-parsed), the local-only prompt refinement (no model), and keeps
   the reuse candidates and constraints. The user's own request and the acceptance section are not repeated.
5. Sections are cut so that the framed text, header and footer included, fits `maxContextTokens` (default 1200, hard maximum 2400); it is written as facts
   from the local index, not instructions.
6. The reply goes back in the client's documented shape. Any problem, or no answer within `timeoutMs` (default 8000; never more than 17 seconds, under the
   20 seconds written into the client's hook entry), cancels the lookup and prints nothing: the hook never blocks or fails a prompt. A client that never
   closes the hook's input is given up on after 5 seconds.

`--privacy-level paths-only` limits the context to names and locations (no signatures or notes). All settings live in `.guardian/integrations.json`
(never `.guardianrc`); out-of-range values make the file invalid and the automation stays off.

## Privacy and security

- Analysis is local AST/index analysis. The integration layer contains no network, child-process or environment-variable access (apart from reading
  `PATH`); a test scans the source for that. The refinement policy is forced to local, so no external model is called and the existing opt-in
  and masking rules for optional LLM use are untouched.
- **What leaves your machine:** the added context becomes part of the prompt your client sends to its own provider (Anthropic, OpenAI, Cursor's
  providers). That is how every injection works, and `setup` says so before anything is enabled. GuardStack itself sends nothing.
- No telemetry. The log holds timestamps, client, outcome, reason, token and section counts, never prompt text or paths.
- Client files are parsed and changed in memory; an unparsable file (comments, trailing commas, damaged markers) is refused and left byte for byte
  unchanged; a conflicting `codeguardian` entry that GuardStack did not add is left untouched; existing keys, hooks and order are preserved
  (JSON files are re-indented). The first time an existing file is changed, an unmodified copy is kept next to it as `<name>.guardian-backup`
  and never overwritten or deleted by GuardStack. Writes use the project's secure file layer (symbolic links, hard links and non-regular files at the
  destination are refused; the file is replaced by renaming a staged copy; the original file mode is kept, new user-level files are 0600).
  Setup prints a line for every copy it keeps. Setup also asks git whether each local-scope file it wrote (for example
  `.claude/settings.local.json`) is ignored, and if not, prints a note with the fix (add the path to `.git/info/exclude`). It never edits git
  settings or `.gitignore` itself: a client only sets up that ignore for a file it creates, so a file GuardStack creates first is not covered.
- Hook and MCP commands are written as program plus arguments (Claude Code exec form) or as a quoted string for clients that need one; paths a shell could expand
  (`$`, backtick, `%`, `!`, quotes, and on Windows a trailing backslash) are refused rather than escaped. Windows paths with spaces are quoted; this is unit-tested
  on string level only, not in a real Windows shell or client.
- No credentials are read, written or logged. `.env` and `.guardianrc` are not touched.

## Removal

`guardian integrations remove <client>` removes only entries GuardStack added, from every known location (see "How GuardStack knows an entry is its own").
**Uninstall preserves entire configuration files.** It rewrites a client file without GuardStack's exact entry or block and never deletes the file, even
when it was created by `setup` and nothing else is left in it (it is then kept with an empty remainder, and `remove` says so: "kept ... was preserved, not
deleted"). The `created` flag in `.guardian/integrations.json` is editable JSON, not proof that GuardStack owns a whole file, so it is never used to
decide a deletion; delete a file you no longer need by hand. The shared `AGENTS.md` block stays while another client may still use it. `disable`
stops the automation without editing client files. Backups (`<name>.guardian-backup`) are never deleted or restored automatically: removal takes out
GuardStack's entries and keeps everything else as it is now, so a backup is only for you to copy back by hand if you want the file as it was before setup.

## Safety rules for client files and the record

**The record** (`.guardian/integrations.json`) lists what setup changed, which clients are enabled and their limits.
- Missing: normal on a first run; setup creates it.
- Invalid (not JSON, wrong schema, out-of-range limit, a symbolic link, too large, **or a client record whose `installed` list is missing, `null`, not a list or holds a malformed entry**): setup refuses, in a dry run too, writes nothing, and never replaces the
  file. Recover by repairing it (`guardian integrations status` shows the problem), or delete it by hand if you do not need it, then run setup again.
  `enable`, `disable`, `mode` and `configure` also refuse; the hook stays inert.
- Removal with a missing or invalid record still removes entries that are exactly GuardStack's, but **keeps a block that another client's adapter shares**
  (today: the `AGENTS.md` block of Codex and Cursor) because it cannot know whether the other client uses it, and never deletes a client file (it only removes exact entries). It says what it kept and why. Setup again for each client rebuilds the record.
- The record fails closed: `installed` says which client owns which file, including shared blocks such as `AGENTS.md`, so a missing or malformed list is never read as "this client owns nothing".
  There is **no automatic migration**: no earlier GuardStack release wrote a client without `installed`, so such a file is treated as damaged and must be repaired or deleted by hand. A valid file is unchanged.
  Client ids this version does not know are kept verbatim and written back unchanged (they never grant ownership of anything).
- Setup is all or nothing: if a later write fails, the edits it already made are put back (each only while the file still holds what setup wrote); an edit that cannot be put back stays, is recorded and is reported. The hook looks in every workspace root a client names (first root first) for a repository with integrations set up.

**How GuardStack knows an entry is its own.** Matching a command is not enough. A hook or MCP entry is GuardStack's only when it equals, field for
field, what GuardStack writes: the same keys and values, with a launcher that is either `guardian` or `node` plus an absolute path ending in `bin/cli.js`
(so an entry written by another install path, or with the other `--launcher`, is still recognised and is *replaced*, not duplicated). An entry in a
group that has a `matcher` or any other setting, or one with an extra field (`env`, `async`, another timeout, extra arguments), is **uncertain**:
setup refuses to touch it and says so, removal leaves it byte for byte, and `status` reports it. Text blocks (Markdown, TOML) are recognised by their
BEGIN/END markers and by the exact lines GuardStack writes inside them (see "Customised blocks"); damaged or duplicated markers are refused.

**Changes made while you read the preview.** `setup` and `remove` write only if the file still holds exactly the text the preview was made from, checked
when the write starts and again immediately before the replacement. If it changed, nothing is written, your change is kept, and the command says to run it
again. Backups are taken from that verified original, so a backup is always a copy of the file that was replaced.

## Customised blocks (text you add inside a managed block)

GuardStack writes a fixed set of lines between `BEGIN GUARDSTACK AI` and `END GUARDSTACK AI` (instruction files) and a three-line table in Codex's
`config.toml`. What you do inside a block is classified from the lines themselves:

| What is in the block | `setup` | `remove` |
|---|---|---|
| exactly GuardStack's lines | refreshes them (for example a new launcher path) | removes the block |
| GuardStack's lines **plus lines you added** | keeps your lines where they are and refreshes only GuardStack's; an unchanged block is not rewritten | instruction files: removes GuardStack's lines and the markers and **keeps your lines**. Codex `config.toml`: **refuses** (your keys cannot stay in the table without its `command`); nothing is changed |
| a GuardStack line changed, deleted or **duplicated** (a second copy of any line GuardStack writes: before the END marker, between two of its lines, a repeated heading) | **refuses**, explains, changes nothing | **refuses**, explains, changes nothing |
| markers damaged or duplicated (BEGIN or END twice, END missing, BEGIN missing, END before BEGIN) | refuses, says which marker | refuses, says which marker |

To resolve a refusal: restore the original lines (lines you only *added* never cause one), or delete the whole block, markers included, and run the command
again. `status` reports a customised block, and a block with damaged markers, as a problem; a damaged block is **not** listed as installed, and `status` never writes.
Duplicates are found by exact line comparison. In Codex's `config.toml` the `command` and `args` lines are also judged **together**: only `guardian` with `["serve"]`, or `node` with
`["<absolute>/bin/cli.js", "serve"]` (optionally `"--root", "<absolute path>"`), is a launcher GuardStack writes; any other pairing is refused for setup and removal and left untouched. Backups, the exact-shape ownership rules for hook and MCP entries and the compare-before-write check
are unchanged. A block written by an older GuardStack text that differs from today's is treated as customised; this was not tried against a real earlier
release. Covered by `test/integrations-customised.test.ts`, `test/integrations-block-integrity.test.ts`, `test/integrations-codex-ownership.test.ts` and `test/integrations-state-failclosed.test.ts`.

## Safe reads, identity-aware deletion and what each platform guarantees

Implemented in `src/core/security/safe-file.ts`; used by `config-files.ts`, `state.ts` and the commands in `src/cli/commands/integrations.ts`.

**Safe reads.** A client file, the record and the log are read through ONE descriptor (`readRegularFileBounded`). The path is first inspected with `lstat`
(a link, directory, FIFO, device or hard-linked file is refused before it is opened); it is then opened with `O_NOFOLLOW` and `O_NONBLOCK` where the
platform has them (Windows has neither), and the *opened* descriptor must be a regular file with one hard link, within the size bound (1 MiB for client
files, 64 KiB for the record, 8 MiB for the log) and the same file that was inspected (dev/ino, plus the creation time on Windows), and the path must still
name it, before any byte is read. Bytes come from the descriptor, never from the path. A file replaced while it is read is reported as "changed while
reading" (the record read retries that a few times, other refusals are never retried). Where `O_NOFOLLOW` does not exist, the protection against a link is
the `lstat` before the open plus the identity comparison after it, not a no-follow open. When that comparison finds that a followed link took the name, the path is
looked at once more with `lstat` (never opened, never read) and a confirmed symbolic link is reported as "is a symbolic link" and is never retried, rather than as
"changed while reading"; the file is refused before any byte is read either way.

**Client files must be valid UTF-8.** A client file is changed by reading it as text and writing the text back whole, so bytes that are not valid UTF-8
(a Latin-1 `AGENTS.md`, a damaged file) would be rewritten as U+FFFD, and the unmodified copy kept next to it would be made from the same lossy text.
Such a file is therefore refused (`readConfig` uses the strict decoder): setup, status and removal report "not valid UTF-8" and the file is left byte for
byte unchanged, with no backup and no record. A valid file, including one with a byte-order mark, round-trips exactly.

**Lock owner records.** The owner record of a lock (`.guardian/locks/*.lock`, or `owner.json` in a lock directory of an older version or of the no-hard-link
fallback) is read with `readRegularFileBounded`, the same primitive as above, and not with a hand-written open. The file must be a regular file that is not a
symbolic link (on Windows also not a junction or other link Node reports as one), has exactly one hard link, is at most 4 KiB, is the file that was
inspected before it was opened, and holds valid UTF-8 (strict decoding; invalid bytes are never replaced and parsed). For `owner.json` in a lock
directory the directory itself must also be a real directory, not a link or junction, and the one that was pinned before the read. Anything else (missing,
malformed, unsafe, oversized, unreadable) means "owner unknown" and `readLockOwner()` returns `null`: the lock is left alone, never reclaimed on a record
that could not be read safely. A FIFO or device is refused by the `lstat` before any open, so it cannot block the process.

Windows: before 2026-12-10 this read used `O_NOFOLLOW`, which Windows lacks, so a symlink at `owner.json` WAS followed (reproduced on Windows: an outside file
holding a valid record was returned as the owner) and a hard-linked record was accepted on every platform. Both are now refused. This is covered by
`test/lock-owner-bounded-read.test.ts` using real links, and the Windows CI job fails unless the symlink and hard-link tests there actually ran and passed
(`scripts/assert-windows-evidence.mjs`). As of this change that Windows run has **not yet been observed**: the fix was developed and tested on Linux only.
**Update (local evidence, not CI):** the project owner has since run the 20 required Windows evidence tests, these two included, on Windows x64 with Node v24.16.0, and all 20 passed locally; the focused lock-owner, hook-inspection and safe-file tests ran with their reported platform-specific skips. The complete Windows suite still needs a successful rerun, and no GitHub Actions run for the final migration commit is recorded. See `docs/QUALITY-AND-VERIFICATION.md` and `docs/WINDOWS-IDENTITY-AUDIT.md` (section 9).
Limits that remain: Node has no handle-relative open, so every check is a before-and-after comparison on paths and a swap that is undone before the next
comparison is not seen; a record rewritten in place by the same file with the same size and modification time is not noticed; and a lock file has two names
for the instant between publication (the hard link) and the removal of its private temporary, during which another process reading it sees "owner unknown"
(fail-closed, and the readers that matter retry). A lock file left with two names (a temporary that could not be deleted) stays "owner unknown" until the
temporary is swept (after 10 minutes, or at once when its owner is provably dead). `bindIdentity()` (used when a lock is released) still opens the lock file
by path without a link-refusing flag on Windows; it is protected by comparing the opened file with `lstat` of the path, not by the open.

**Git hook inspection.** `guardian hook status|install|uninstall` inspect `pre-commit` with `lstat` first. A symbolic link (dangling or not), a directory, a
FIFO or device, a hard-linked file, or a file larger than 64 KiB is classified as a hook that is **not Guardian's** ("foreign"): it is never opened or read
through, its target is never changed or deleted, `uninstall` (with or without `--force`) leaves it, and `install` keeps it by moving the *name* aside
(`pre-commit.guardian-original`), exactly as for any other foreign hook. Only a regular single-link file of at most 64 KiB is read (through
`readRegularFileBounded`). The directory that holds the hook may be reached through a link (`core.hooksPath` pointing into a linked directory works).
Before this change the hook was read with an unbounded `readFileSync` that followed a symbolic link and blocked on a FIFO. Behaviour change: a symbolic link
that points to a Guardian hook used to be read through and reported as installed; it is now foreign. Not guaranteed: the same path-based limits as above
(a swap between the `lstat` and the read is caught by the identity comparison, not prevented).

**Backup withdrawal.** The copy of the original that a write has just made is withdrawn, when that write is then abandoned because the file changed, by the
same identity and content check as any other deletion (never by path); a foreign file that took the backup's name in the meantime is kept. A backup that cannot be
withdrawn safely (its content changed, it was replaced, or it could not be unlinked) is **kept, never deleted on a guess**, and the error says so: it names the backup, or
the private name (`.guardian-rm-*`) it is kept under.

**Where deletion happens.** Uninstall never deletes a client file (see "Removal"). The only deletion of a client file is the **rollback of a file that a failed
setup had just created in the same run** (`deleteConfig` -> `removeRegularFileIfContent`), plus GuardStack's own staging files.

**Identity-aware deletion.** There is no "compare the path, then unlink the path" step. The path is renamed to a private name (`.guardian-rm-*`);
the moved file must be the inspected file (device, inode and, where used, creation time), a regular file with one link and at most the size bound, and its
**bytes** must equal what GuardStack wrote; only then is the private name unlinked. The bytes are read **twice**: after the move, and again on a fresh read immediately
before the unlink (and before every retried unlink), because identity does not prove content: a process that has the file open can change the bytes in place
without changing the file's identity. Anything else is put back with `link()` (which fails rather than
replace) and left alone, and the caller reports it as changed since setup (`ConfigChangedError`) or as `failed` with the private name it is kept under.
A directory, symlink or other non-file that was swapped in cannot be restored without a replacing rename: it stays under the private name and is reported.
**This is not an atomic content-conditional deletion, and does not claim to be.** Node has no "unlink this file only if it still holds these bytes". Two reads narrow
the window; they do not close it: a writer that already holds the file open can still write in the instant between the last read and `unlink(2)`, and those bytes are
lost with the file. What the operation guarantees is that a change it can see is never deleted; what it cannot see, it cannot prevent. A native, platform-specific
primitive would be needed to close the last instant (for example a handle-based delete on Windows); none is used, because it would add a native build or platform
requirement and cover only part of the platforms.
Transient sharing errors (`EBUSY`, `EPERM`, `EACCES`) are retried a bounded number of times, and the identity is re-checked before every retry.

**POSIX deletion pinning.** On Linux and macOS the inspected inode is pinned by an open descriptor for the whole removal, so its number cannot be recycled
for another file while the checks run. The pin is **required**: if it cannot be taken (descriptor limit, permission, I/O error, a link or extra hard link
appeared) nothing is moved or deleted and an error says the file was not removed; a path that now names something else is reported foreign and kept.

**Creation time (all platforms carry it, Windows compares it).** The identity captured by `removeRegularFileIfContent` includes the file's creation time
(`birthtimeNs`). `sameFile` compares it only on Windows (strict mode), and only when both sides report a non-zero value. Before this was fixed the
identity held only (device, inode), so the Windows creation-time comparison was silently skipped for removals. POSIX ignores it on purpose (some file
systems report a changing ctime as the birth time).

**Windows filesystem limitations (the Windows run of the tests listed below is pending).**
- No pin: Windows keeps no descriptor on the file during removal (an open handle there can block the rename and leave a delete-pending name), so the removal
  relies on the identity checks alone. NTFS file ids carry a sequence number that changes when a record is reused, which should make a recycled id with a
  different file fail the check, but that is an implementation property that has not been tested on a real Windows volume.
- The creation time is an extra guard, **not** a complete one: NTFS "file tunneling" can give a file re-created under the same name within seconds the old
  creation time. FAT/exFAT ids are synthesised, ReFS ids are truncated to 64 bits, and a volume that reports no creation time (0) gets no creation-time check.
- Windows can refuse a rename or delete while another program has the file open (sharing violation): the operation is retried briefly, then fails and
  leaves the file where it was.
- All Windows-specific tests skip on other platforms; a skip is not evidence. See `docs/WINDOWS-IDENTITY-AUDIT.md`.
- Windows-native tests (written 2026-12-12, run on Linux only; the Windows evidence gate requires them): a junction or directory link as `.guardian` for the record and
  the log (`test/integrations-state-dir-link.test.ts`), a linked log (`test/integrations-log-read-retry.test.ts`), and the removal races that remain without a pin
  (`test/safe-file-remove-windows-native.test.ts`: a symlink or a second hard link taking the name after the inspection or just before the move). Until they have
  passed on Windows, the removal behaviour on Windows is implemented and gated, not observed.

**Cleanup and restoration when a foreign file is encountered.** During setup rollback, or when GuardStack removes its own staging files:

| Situation | What happens |
| --- | --- |
| The path was replaced by a different file before the move | Nothing is moved; the file is reported as changed and kept. |
| The path was swapped in the instant between the last check and the rename | The moved object is not ours: a regular file is linked back (never over anything) and kept, a non-file stays under its private name and is reported. |
| It is our file but its content changed, or it gained a hard link | It is linked back untouched; result "changed since setup". |
| Its content changes in place **after** the first content check, before the unlink (or while a failed unlink is being retried) | The second check sees it: it is linked back with the new bytes and kept. The rollback reports it as "kept, not deleted" and the file stays recorded as installed. |
| Its content is rewritten in place (same size) **while** a content check is reading it | Each check reads through one descriptor, looks at it again (same file, one link, same size, modification and change time) and reads a second time; any difference means "not what was expected" and the file is linked back with the new bytes and kept. A rewrite that leaves the timestamps unchanged and is undone before the second read is not seen (limited timestamp resolution). |
| A new file appears at the original path while the verified file is being deleted | The new file is not touched and not overwritten; the verified file is deleted. If the verified file had also changed, it stays under its private name and that name is reported. |
| It changes in the instant after the last check and before the unlink | **Not detected** (see the limitation above); the file is deleted with those bytes. |
| It cannot be put back (the name was taken again, `link` fails) | It is kept under its private name and the failure names that file. |
| The pin cannot be taken (POSIX) | Nothing is moved or deleted. |
| The unlink keeps failing | Reported, with the private name the file is kept under; the staged copy is not touched again once it is no longer ours. |

A foreign file is never deleted. A failed rollback leaves the entry installed, recorded and reported (see "Setup is all or nothing").

## Concurrent edits of client files

Edits of client files (`~/.codex/hooks.json`, `.cursor/mcp.json`, the shared `AGENTS.md`, ...) are coordinated between GuardStack processes by one lock per file, in addition to the state lock of `.guardian/integrations.json`.

- **Where:** `<repository>/.guardian/locks/<hash>.lock` for files inside the repository, `~/.guardian/locks/<hash>.lock` for user-scope files. `<hash>` is the SHA-256 of the file's canonical path (symbolic links resolved for the part that exists; lower-cased on Windows and macOS), so every process that edits the same file takes the same lock, including a file whose directory does not exist yet.
- **Acquisition order (the only allowed order, which prevents deadlock):** (1) the client-file locks the operation may write, all taken up front, sorted by lock path, within one overall deadline (5 s by default); (2) the state lock, inside `updateState`/`saveState`, never held while a file lock is being attempted. Reading the state file needs no lock.
- **Under the locks** the operation re-reads each file, decides again, writes, rolls back and updates the record. For removal the question "does another client still use the shared block?" is answered from the record as it is then, so two clients removed at the same time cannot both keep the block, and a client that is still installed keeps it.
- **Changed under the operation:** if a file differs from what the preview showed, the operation proceeds only when installing again on the current text gives exactly the text the user confirmed (another GuardStack process already made that change: nothing is written). Any other difference, a user's edit above all, stops the operation for that file with "changed after the preview": it is never overwritten. A removal whose entry is already gone is skipped only for the shared block (another GuardStack removal took it out); for any other file, an entry that disappeared together with a change of the file is treated as somebody else's edit and refused.
- **Failure:** a lock that cannot be taken in time, or a lock whose owner cannot be shown to be gone, writes nothing; the message says so ("No client file and no record was changed"). Stale locks are recovered only with proof (same host, same PID namespace, dead process or reused pid); age is never evidence; unknown ownership fails closed.
- **Rollback** undoes only what the operation itself wrote, each file only while it still holds exactly what the operation wrote. A shared block that another client already owned is not written by the second client and so is never rolled back.
- **Lock format and release (Windows).** A lock is a regular file holding the owner record, published by hard-linking a completely written temporary file (so it never exists without a record) and removed by renaming it to a unique name and deleting that. Only files are ever opened by readers and only files are ever renamed or deleted: Windows refuses to rename a directory while any process has a file inside it open, which is what made the earlier directory-based lock fail with `EPERM` whenever several processes were waiting. **This applies only where the file system supports hard links; any other link error is surfaced, not silently downgraded. The directory fallback is chosen only for errors that mean "no hard links" (`ENOSYS`, `ENOTSUP`, `EOPNOTSUPP`, `EXDEV`, Windows `EISDIR`, and POSIX `EPERM` when a probe shows no link can be made in that directory). A Windows `EPERM` is a permission or sharing error and never selects the fallback; it is retried briefly and then surfaced.** Where hard links are known to be unsupported (`ENOSYS`, `ENOTSUP`, `EOPNOTSUPP`, `EXDEV`, or `EPERM` with the lock path free) the lock falls back to the older form, a directory holding `owner.json`, which keeps the Windows directory-rename limitation (renaming it can still fail with `EPERM` while another process has `owner.json` open; removal is retried for about two seconds, then release reports `failed`). A lock directory left by an older GuardStack has the same limitation; it is still recognised and judged by the same proof-only rules. If a process cannot remove its own reclaim claim, it reports that, remembers it, and retries it (token-checked) on its next lock request; a live process's claim is never taken over by age. `release()` still returns nothing and never throws, but `lock.outcome()` says `released`, `nested`, `lost` (nothing of ours was there to remove) or `failed` (the lock may still be in place: a warning is emitted, the next lock request of the process retries it, other processes recover it once the process exits). A cleanup never removes a lock that carries another owner's token. Covered by `test/m6-state-lock.test.ts`; **not yet run on Windows**.
- **Diagnosing lock problems on Windows.** `GUARDSTACK_LOCK_TRACE=<file>` appends one JSON line for every retried or exhausted file operation of the lock (operation, file name, error code, attempt) and for failed releases and failed reclaim-claim cleanups; with `GUARDSTACK_LOCK_TRACE_HANDLES=1` an exhausted retry also records which processes have the file open (`scripts/windows/who-has-handle.ps1`, Restart Manager; best effort, **not yet run on Windows**). `node --import tsx scripts/diagnose-m6-concurrency.mjs [rounds]` repeats the four-process state-update scenario with every child's output captured and prints the exception that ended each failing child. Nothing is recorded unless the variable is set.
- **Limits:** the locks are advisory; an editor that ignores them is caught by the compare-before-write check, not prevented. The behaviour on Windows has not been run.

## Concurrent updates of the record

`enable`, `disable`, `mode`, `configure`, `setup` and `remove` change `.guardian/integrations.json` through one read-modify-write that is checked for
staleness. Each state that is read remembers a SHA-256 of the file it came from; the write is refused if the file no longer has that content, checked when the
write starts and again as the last step before the staged copy is renamed over the file. A refused write is retried from the newest state (up to five
attempts), so a change to a *different* setting made meanwhile is kept and the new one is applied on top. If it still cannot be applied the command fails with
"changed by another command" and writes nothing. A file edited by hand after it was read is treated the same way. An invalid record is never replaced; a
missing one is created only by `setup`.

- **No lock file exists**, so a crash cannot leave one behind. A crash during a write can leave only an unreferenced staged temporary file in `.guardian/`; it
  is never read as state and the previous record stays intact.
- **Permissions:** an existing record keeps its permission bits; a new one is created `0600` on POSIX. Symbolic links, hard links and non-regular files are refused as before.
- **Linux and macOS:** the replacement is a rename of a staged copy in the same directory, atomic on local file systems. Network file systems (NFS, SMB) do not
  guarantee that and are not supported for this file.
- **Windows:** the same staged-copy rename through the secure file layer. If another program holds the record open, Windows can refuse the rename; the command
  then fails with an error and changes nothing. `0600` is not enforced (Windows uses the directory's inherited ACL).
- **Not covered:** the instant between the last check and the rename. The tests interleave two operations deterministically (including a change landing in
  that last step); they do not run two real processes, the POSIX permission tests skip on Windows, and no Windows or macOS result exists for this behaviour.
- If saving the record fails after client files were written, setup says so and prints the command that records them.

## Architecture

```
src/integrations/
  types.ts, capabilities.ts   adapter interface and the capability matrix (single source of truth)
  adapters/                   claude-code, codex, cursor, copilot, chatgpt (unsupported, explains why): detect / plan / candidates / disclosure
  config-files.ts             JSON and text-block edits, launcher quoting, secure read/backup/write
  engine.ts                   preview, apply, remove, status over the adapters' plans
  state.ts                    per-repository settings, limits, privacy, metadata log
  inject.ts, hook-runtime.ts  pure selection/fitting/framing; the hook that clients run
  provider.ts                 the only file that touches the index (loaded on demand)
```
The core analysis and the MCP tools do not import this directory; they work unchanged without it.
