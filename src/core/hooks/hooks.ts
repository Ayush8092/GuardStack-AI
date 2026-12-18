import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../git/git.js';
import { FileChangedWhileReadingError, UnsafeFileError, createFileExclusive, readRegularFileBounded } from '../security/safe-file.js';
import { InputError, errorCode } from '../../utils/errors.js';

// Management of the Git pre-commit hook.
//
// Strategy: the hook file Guardian writes is a small POSIX sh wrapper (Git runs hooks through sh on Linux, macOS and, via the sh that
// ships with Git for Windows, on Windows). A hook that already exists is never overwritten and never edited: it is renamed to
// `pre-commit.guardian-original` and the wrapper runs it FIRST, with the original arguments, then runs the guard. The original keeps
// its own interpreter and behaviour (it may be a shell script, Python, Node or a binary), and a tool that reformats and re-stages
// files runs before the guard looks at the index. Uninstalling puts the original back. Repeating the installation changes nothing.

export const HOOK_NAME = 'pre-commit';
export const ORIGINAL_SUFFIX = '.guardian-original';
export const MARKER = '# guardian-managed-hook v1';
const SUM = '# guardian-hook-sum:';

export type HookLocation = {
  repoRoot: string;
  gitDir: string;
  hooksDir: string;
  hookFile: string;
  originalFile: string;
  // core.hooksPath, when set, and the scope it is set in.
  hooksPath?: string;
  hooksPathScope?: string;
};

export type HookState =
  | { kind: 'not-installed'; orphanedOriginal: boolean }
  // Guardian's wrapper, untouched since it was written (`chained`: an original hook is kept and runs first; `current`: it is what this
  // version would write now, so false after Node or Guardian moved).
  | { kind: 'installed'; chained: boolean; executable: boolean; current: boolean }
  // Guardian's marker is present but the content does not match its own checksum: edited by hand.
  | { kind: 'modified'; chained: boolean }
  // A hook that is not Guardian's.
  | { kind: 'foreign'; orphanedOriginal: boolean };

const fail = (message: string, code: string): never => {
  throw new InputError(message, code);
};

// ---- Locating -------------------------------------------------------------------------------------------------------------------

export async function locateHook(cwd: string): Promise<HookLocation> {
  const git = async (...args: string[]): Promise<string> => (await runGit(cwd, args)).trim();
  let repoRoot: string;
  try {
    repoRoot = await git('rev-parse', '--show-toplevel');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return fail('git is not installed or not on PATH, so no hook can be managed', 'git_unavailable');
    let bare = false;
    try {
      bare = (await git('rev-parse', '--is-bare-repository')) === 'true';
    } catch {
      // not a repository at all
    }
    return fail(bare ? 'This is a bare repository: it has no working tree, so a pre-commit hook would never run' : `${cwd} is not inside a git repository`, 'not_a_repository');
  }
  const gitDir = path.resolve(cwd, await git('rev-parse', '--absolute-git-dir'));
  // `--git-path hooks` already applies core.hooksPath (relative values resolve against the directory git is run from) and linked worktrees.
  const hooksDir = path.resolve(cwd, await git('rev-parse', '--git-path', 'hooks'));
  let hooksPath: string | undefined;
  let hooksPathScope: string | undefined;
  try {
    const raw = await git('config', '--show-scope', '--get', 'core.hooksPath');
    const space = raw.search(/\s/);
    hooksPathScope = raw.slice(0, space);
    hooksPath = raw.slice(space).trim();
  } catch {
    // not set
  }
  const hookFile = path.join(hooksDir, HOOK_NAME);
  return { repoRoot: path.resolve(repoRoot), gitDir, hooksDir, hookFile, originalFile: `${hookFile}${ORIGINAL_SUFFIX}`, ...(hooksPath ? { hooksPath, hooksPathScope } : {}) };
}

// ---- The script ----------------------------------------------------------------------------------------------------------------

// A path written the Windows way: a drive letter or a UNC prefix. On Linux and macOS a backslash is an ordinary file name character, so
// only these (and every path on Windows itself) are rewritten; rewriting a POSIX path would point the hook at a file that does not exist.
const looksWindows = (value: string): boolean => /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');

// A single-quoted POSIX string. Windows paths use forward slashes, which Git's sh and Node both accept.
export function shellQuote(value: string): string {
  const text = process.platform === 'win32' || looksWindows(value) ? value.replace(/\\/g, '/') : value;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

const looksAbsolute = (value: string): boolean => /^(?:\/|[A-Za-z]:[\\/])/.test(value);

// The command the hook runs, as an argument list. By default the Node binary and CLI that installed it (so it works without PATH);
// `guardian` on PATH is the fallback inside the script.
export function defaultCommand(): string[] | undefined {
  const cli = fileURLToPath(new URL('../../cli/index.js', import.meta.url));
  return fs.existsSync(cli) ? [process.execPath, cli] : undefined;
}

export function hookScript(command: string[] | undefined): string {
  const run = (args: string[]): string => args.map(shellQuote).join(' ');
  const primary = command && command.length > 0 ? command : undefined;
  const checks = primary ? primary.filter(looksAbsolute).map((p) => `[ -e ${shellQuote(p)} ]`) : [];
  const lines = [
    '#!/bin/sh',
    MARKER,
    '# Installed by "guardian hook install". Check it with "guardian hook status", remove it with "guardian hook uninstall".',
    '# An existing pre-commit hook was kept as pre-commit.guardian-original and runs first. Do not edit this file.',
    '# To skip the guard once, on purpose: GUARDIAN_BYPASS="<reason>" git commit ...  (recorded in .git/guardian-bypass.log)',
    '',
    'guardian_hook_dir=$(dirname "$0")',
    'guardian_original="$guardian_hook_dir/pre-commit.guardian-original"',
    '',
    'if [ -f "$guardian_original" ] && [ -x "$guardian_original" ]; then',
    '  "$guardian_original" "$@" || exit $?',
    'fi',
    '',
  ];
  if (primary) {
    lines.push(`if ${checks.length > 0 ? checks.join(' && ') : 'true'}; then`, `  ${run([...primary, 'guard', '--staged', '--hook'])}`, '  exit $?', 'fi');
  }
  lines.push(
    'if command -v guardian >/dev/null 2>&1; then',
    '  guardian guard --staged --hook',
    '  exit $?',
    'fi',
    '',
    'echo "guardian: the command was not found, so the staged changes were NOT checked." >&2',
    'echo "guardian: reinstall with \\"guardian hook install\\", or remove the hook with \\"guardian hook uninstall\\"." >&2',
    'if [ -n "$GUARDIAN_HOOK_REQUIRED" ]; then exit 1; fi',
    'exit 0',
    '',
  );
  const body = lines.join('\n');
  const sum = createHash('sha256').update(body).digest('hex').slice(0, 16);
  // The checksum line sits right after the marker; it covers everything else, so a hand edit is recognised whatever the command was.
  return body.replace(`${MARKER}\n`, `${MARKER}\n${SUM} ${sum}\n`);
}

// True when the file is exactly what Guardian wrote (its checksum matches the rest of the content).
function intact(text: string): boolean {
  const match = /^# guardian-hook-sum: ([0-9a-f]{16})\n/m.exec(text);
  if (!match) return false;
  const body = text.replace(`${match[0]}`, '');
  return createHash('sha256').update(body).digest('hex').slice(0, 16) === match[1];
}

// ---- Inspecting ----------------------------------------------------------------------------------------------------------------

// The most a hook is read for inspection. Guardian's own wrapper is about 1 KiB, so a file larger than this cannot be it; a legitimate FOREIGN hook may
// be much larger (a compiled binary, a long script) and is then simply classified as foreign without being read.
export const MAX_HOOK_BYTES = 64 * 1024;

// What is at the hook path, decided WITHOUT reading anything that is not a small regular file:
//   missing  nothing is there (lstat says ENOENT)
//   unsafe   something is there that is never read and never treated as Guardian's: a symbolic link (dangling or not; on Windows also a junction or
//            another link Node reports as a link), a directory, a FIFO, a device or any other non-regular file, a hard-linked file, or a file
//            larger than MAX_HOOK_BYTES. A link is not followed, so its target is neither read nor, later, changed or deleted through it.
//   text     a regular, single-link file of at most MAX_HOOK_BYTES, read through readRegularFileBounded (opened, then checked to be the file that
//            was inspected, size-bounded)
// The directory that holds the hook is NOT required to be link-free: core.hooksPath may legitimately name a directory reached through a link, and
// the hooks directory is the user's own. Only the hook file itself is judged.
// Any other failure (permission denied, an I/O error, the file replaced while it was read) is not classified; it is thrown, as it always was.
type HookRead = { kind: 'missing' } | { kind: 'unsafe'; why: string } | { kind: 'text'; text: string };

function readHook(file: string): HookRead {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
  if (stat.isSymbolicLink()) return { kind: 'unsafe', why: 'a symbolic link' };
  if (!stat.isFile()) return { kind: 'unsafe', why: 'not a regular file' };
  try {
    const text = readRegularFileBounded(file, MAX_HOOK_BYTES);
    return text === null ? { kind: 'missing' } : { kind: 'text', text };
  } catch (err) {
    // A file that changed while it was read is an ordinary concurrent writer, not an unsafe file: it is reported, not classified.
    if (err instanceof UnsafeFileError && !(err instanceof FileChangedWhileReadingError)) return { kind: 'unsafe', why: err.message };
    throw err;
  }
}
const exists = (file: string): boolean => fs.existsSync(file) || isLink(file);
function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

export function inspectHook(loc: HookLocation, command: string[] | undefined): HookState {
  const hook = readHook(loc.hookFile);
  const original = exists(loc.originalFile);
  if (hook.kind === 'missing') return { kind: 'not-installed', orphanedOriginal: original };
  // An unsafe hook (link, non-regular, hard-linked, oversized) is never Guardian's: it is foreign, so uninstall leaves it alone and install keeps it
  // (moves the NAME aside, never writes through it).
  if (hook.kind === 'unsafe' || !hook.text.split('\n').some((l) => l.trim() === MARKER)) return { kind: 'foreign', orphanedOriginal: original };
  const text = hook.text;
  if (!intact(text)) return { kind: 'modified', chained: original };
  let executable = true;
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(loc.hookFile, fs.constants.X_OK);
    } catch {
      executable = false;
    }
  }
  return { kind: 'installed', chained: original, executable, current: text === hookScript(command) };
}

// ---- Installing ----------------------------------------------------------------------------------------------------------------

export type InstallResult = { outcome: 'installed' | 'chained' | 'updated' | 'unchanged'; detail: string };

// The staged file is created EXCLUSIVELY under a random name (createFileExclusive: never follows or overwrites a link, device or existing file), then renamed
// over the hook. A plain writeFileSync to a predictable name would follow a symbolic link planted at that name and overwrite whatever it points at.
function writeExecutable(file: string, content: string): void {
  const dir = path.dirname(file);
  const name = `${path.basename(file)}.guardian-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const temp = path.join(dir, name);
  try {
    if (!createFileExclusive(dir, name, content, 0o755)) throw new Error(`${name} already exists; nothing was changed`);
    if (process.platform !== 'win32') fs.chmodSync(temp, 0o755);
    fs.renameSync(temp, file);
  } catch (err) {
    removeIfOurs(temp);
    throw err;
  }
}

// The staged file is ours only while it is still a regular, single-link file; never delete through a link that appeared at its name.
function removeIfOurs(temp: string): void {
  try {
    if (fs.lstatSync(temp).isFile()) fs.rmSync(temp, { force: true });
  } catch {
    // already gone
  }
}

export function installHook(loc: HookLocation, command: string[] | undefined, options: { shared?: boolean } = {}): InstallResult {
  if (loc.hooksPath && (loc.hooksPathScope === 'global' || loc.hooksPathScope === 'system') && !options.shared) {
    fail(`core.hooksPath is set in the ${loc.hooksPathScope} git configuration (${loc.hooksPath}), so this hooks directory is shared by every repository and installing here would run Guardian in all of them. Use --shared to do that on purpose, or set core.hooksPath for this repository only.`, 'shared_hooks_path');
  }
  fs.mkdirSync(loc.hooksDir, { recursive: true });
  const state = inspectHook(loc, command);
  const script = hookScript(command);

  if (state.kind === 'installed') {
    if (state.current && state.executable) return { outcome: 'unchanged', detail: `already installed in ${loc.hookFile}${state.chained ? ' (chained to the existing hook)' : ''}; nothing changed` };
    writeExecutable(loc.hookFile, script);
    return { outcome: 'updated', detail: `refreshed the Guardian hook in ${loc.hookFile}${state.chained ? ' (still chained to the existing hook)' : ''}` };
  }
  if (state.kind === 'modified') {
    fail(`${loc.hookFile} is a Guardian hook that was edited by hand, so it was not overwritten. Review it, or run "guardian hook uninstall --force" first.`, 'hook_modified');
  }
  if (state.kind === 'not-installed') {
    if (state.orphanedOriginal) {
      fail(`${loc.originalFile} exists but there is no hook to put it back behind. Move or delete it (it may be a hook an earlier install kept), then install again.`, 'orphaned_original');
    }
    writeExecutable(loc.hookFile, script);
    return { outcome: 'installed', detail: `installed ${loc.hookFile}` };
  }
  // A hook that is not Guardian's: keep it, never overwrite it.
  if (exists(loc.originalFile)) {
    fail(`A pre-commit hook already exists and ${loc.originalFile} is taken too, so it cannot be kept safely. Resolve that file by hand, then install again.`, 'original_exists');
  }
  fs.renameSync(loc.hookFile, loc.originalFile);
  try {
    writeExecutable(loc.hookFile, script);
  } catch (err) {
    // Put the user's hook back before reporting the failure.
    try {
      fs.renameSync(loc.originalFile, loc.hookFile);
    } catch {
      // The original is still at pre-commit.guardian-original and nothing was lost.
    }
    throw err;
  }
  return { outcome: 'chained', detail: `kept your existing pre-commit hook as ${loc.originalFile}; it still runs first, then the guard` };
}

// ---- Uninstalling --------------------------------------------------------------------------------------------------------------

export type UninstallResult = { outcome: 'removed' | 'restored' | 'not-installed' | 'foreign' | 'modified'; detail: string };

export function uninstallHook(loc: HookLocation, command: string[] | undefined, options: { force?: boolean } = {}): UninstallResult {
  const state = inspectHook(loc, command);
  if (state.kind === 'not-installed') return { outcome: 'not-installed', detail: `there is no Guardian hook in ${loc.hooksDir}${state.orphanedOriginal ? `; ${loc.originalFile} was left alone` : ''}` };
  if (state.kind === 'foreign') return { outcome: 'foreign', detail: `${loc.hookFile} is not a Guardian hook, so it was left untouched${state.orphanedOriginal ? ` (and so was ${loc.originalFile})` : ''}` };
  if (state.kind === 'modified' && !options.force) {
    return { outcome: 'modified', detail: `${loc.hookFile} carries the Guardian marker but was changed after it was installed, so it was left untouched. Review it, or run "guardian hook uninstall --force" to remove it${state.chained ? ' (your original hook would be restored)' : ''}.` };
  }
  const chained = exists(loc.originalFile);
  if (chained) {
    fs.renameSync(loc.originalFile, loc.hookFile);
    return { outcome: 'restored', detail: `removed the Guardian hook and restored your original pre-commit hook in ${loc.hookFile}` };
  }
  fs.rmSync(loc.hookFile);
  return { outcome: 'removed', detail: `removed ${loc.hookFile}` };
}
