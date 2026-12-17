import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { ADAPTERS } from '../../integrations/adapters/index.js';
import { CAPABILITIES, CLIENT_IDS, isClientId } from '../../integrations/capabilities.js';
import { applyRemoval, applySetup, inspectState, invalidStateMessage, makeEnv, previewRemoval, previewSetup, relativeTo, setupWarnings, simpleDiff, statusOf } from '../../integrations/engine.js';
import { runHook } from '../../integrations/hook-runtime.js';
import { fitFramed } from '../../integrations/inject.js';
import { defaultState, loadState, readLog, updateState, validateLimits, type Limits, type State } from '../../integrations/state.js';
import { UnsupportedError, type ClientAdapter, type ClientId, type Launcher, type Mode, type Scope, type SetupOptions } from '../../integrations/types.js';
import { InputError } from '../../utils/errors.js';
import { err, out } from '../output.js';

// "guardian integrations ...": see docs/integrations.md. Everything the commands report comes from the capability matrix and from the
// files on disk; nothing is claimed that was not read or verified.

const HOOK_STDIN_DEADLINE_MS = 5000;
const cliPath = (): string => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bin', 'cli.js');
const rootOf = (arg?: string): string => fs.realpathSync(path.resolve(arg ?? process.cwd()));

function clientArg(id: string): ClientAdapter {
  if (!isClientId(id)) throw new InputError(`Unknown client "${id}". Known clients: ${CLIENT_IDS.join(', ')}`);
  return ADAPTERS[id];
}

const oneOf = <T extends string>(value: string | undefined, allowed: readonly T[], flag: string, fallback: T): T => {
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) throw new InputError(`${flag} must be one of: ${allowed.join(', ')}`);
  return value as T;
};

// Changes the repository's state from the newest copy on disk. A change made by another command while this one runs is kept (this
// change is applied on top of it); if that cannot be done safely nothing is written and the command fails with the reason.
function mutateState<T>(root: string, change: (state: State) => T): T {
  const saved = updateState(root, change);
  if (saved.ok) return saved.result;
  if (saved.kind === 'missing') throw new InputError('Integrations are not set up in this repository. Run: guardian integrations setup <client>');
  if (saved.kind === 'invalid') throw new InputError(`.guardian/integrations.json is not valid (${saved.problem}). The automation stays off until it is fixed or removed.`);
  throw new InputError(saved.problem, 'state_conflict');
}

export function list(opts: { root?: string; json?: boolean }): void {
  const root = rootOf(opts.root);
  const env = makeEnv(root, cliPath());
  const loaded = loadState(root);
  const rows = CLIENT_IDS.map((id) => {
    const a = ADAPTERS[id];
    const c = CAPABILITIES[id];
    const st = loaded && loaded.ok ? loaded.state.clients[id] : undefined;
    return { id, name: c.name, automation: c.automation, mcp: c.mcp.supported, detected: a.detect(env), configured: statusOf(a, env).installed.map((i) => i.edit.kind + ':' + i.edit.scope), repository: st ? { enabled: st.enabled, mode: st.mode } : null, limitations: c.limitations, sources: c.sources, verified: c.verified };
  });
  if (opts.json) return out(JSON.stringify(rows, null, 2));
  const word = { 'per-prompt': 'automatic on every prompt', 'session-start': 'automatic at session start only', none: 'none (manual MCP / instructions only)' } as const;
  for (const r of rows) {
    out(`${r.id}  (${r.name})`);
    out(`  automatic context : ${word[r.automation]}`);
    out(`  MCP tools         : ${r.mcp ? 'supported' : 'not supported for a local server'}`);
    out(`  detected          : ${r.detected.found ? r.detected.evidence.join('; ') : 'no'}`);
    out(`  configured        : ${r.configured.length ? r.configured.join(', ') : 'nothing'}${r.repository ? `   (this repository: ${r.repository.enabled ? 'enabled' : 'disabled'}, ${r.repository.mode})` : ''}`);
    for (const l of r.limitations) out(`  limit: ${l}`);
    out();
  }
  out(`Capabilities verified ${CAPABILITIES['claude-code'].verified} against each vendor's documentation (sources: guardian integrations list --json). No real client was started to test them.`);
}

export function status(client: string | undefined, opts: { root?: string; json?: boolean }): void {
  const root = rootOf(opts.root);
  const env = makeEnv(root, cliPath());
  const loaded = loadState(root);
  const targets = client ? [clientArg(client)] : CLIENT_IDS.map((id) => ADAPTERS[id]);
  const report = targets.map((a) => ({ client: a.id, ...statusOf(a, env), state: loaded && loaded.ok ? (loaded.state.clients[a.id] ?? null) : null }));
  if (opts.json) return out(JSON.stringify({ repository: loaded === null ? 'not set up' : loaded.ok ? { enabled: loaded.state.enabled, limits: loaded.state.limits, privacy: loaded.state.privacy } : { invalid: loaded.problem }, clients: report.map((r) => ({ client: r.client, state: r.state, installed: r.installed.map((i) => ({ kind: i.edit.kind, scope: i.edit.scope, file: i.edit.file, launcherMissing: i.launcherMissing })), problems: r.problems })) }, null, 2));
  if (loaded === null) out('This repository: integrations not set up.');
  else if (!loaded.ok) out(`This repository: .guardian/integrations.json is invalid (${loaded.problem}); automation is off.`);
  else out(`This repository: ${loaded.state.enabled ? 'enabled' : 'DISABLED for all clients'}; limits ${loaded.state.limits.maxContextTokens} tokens, ${loaded.state.limits.timeoutMs} ms; privacy ${loaded.state.privacy.level}, log ${loaded.state.privacy.log}`);
  for (const r of report) {
    const cap = CAPABILITIES[r.client];
    out(`\n${r.client}: ${cap.automation === 'none' ? 'no automatic mode possible' : `automatic (${cap.automation}) possible`}`);
    if (r.state) out(`  repository setting: ${r.state.enabled ? 'enabled' : 'disabled'}, ${r.state.mode} mode`);
    if (r.installed.length === 0) out('  installed: nothing');
    for (const i of r.installed) out(`  installed: ${i.edit.kind} (${i.edit.scope}) in ${relativeTo(root, i.edit.file)}${i.launcherMissing ? '  [launcher missing]' : ''}`);
    if (r.client === 'codex' && r.installed.some((i) => i.edit.kind === 'hook')) out('  trust: Codex runs the hook only after you review it in /hooks; GuardStack cannot see that state.');
    for (const p of r.problems) out(`  problem: ${p}`);
  }
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

type SetupFlags = { root?: string; scope?: string; mode?: string; launcher?: string; mcp?: boolean; instructions?: boolean; dryRun?: boolean; yes?: boolean };

export async function setup(client: string, flags: SetupFlags): Promise<void> {
  const adapter = clientArg(client);
  const root = rootOf(flags.root);
  const env = makeEnv(root, cliPath());
  const options: SetupOptions = {
    scope: oneOf<Scope>(flags.scope, ['local', 'user', 'project'], '--scope', adapter.defaultScope),
    mode: oneOf<Mode>(flags.mode, ['manual', 'automatic'], '--mode', adapter.capability.automation === 'none' ? 'manual' : 'automatic'),
    launcher: oneOf<Launcher>(flags.launcher, ['path', 'bin'], '--launcher', 'path'),
    mcp: flags.mcp !== false,
    instructions: flags.instructions === true,
  };
  let previews;
  try {
    previews = previewSetup(adapter, options, env);
  } catch (e) {
    if (e instanceof UnsupportedError) {
      err(e.message);
      process.exitCode = 1;
      return;
    }
    throw e;
  }
  out(`GuardStack setup for ${adapter.capability.name} (scope ${options.scope}, ${options.mode} mode)\n`);
  out('What this does:');
  for (const line of adapter.disclosure(options)) out(`  - ${line}`);
  out('  - Control it any time: guardian integrations disable | mode manual | configure | remove. Every automatic run is logged in .guardian/integrations.log (no prompt text).\n');
  if (previews.length === 0) out('No file needs to change for these options.');
  for (const p of previews) {
    out(`${p.action.toUpperCase()}  ${p.edit.summary}`);
    if (p.action === 'refused') out(`  not changed: ${p.problem}`);
    else for (const d of simpleDiff(p.before, p.after).slice(0, 30)) out(`  ${d}`);
    if (p.edit.shared && p.edit.kind !== 'instructions' && options.launcher === 'path' && p.action !== 'refused') out('  warning: this file is shared through version control by default and would contain a path on this machine; use --launcher bin or keep it uncommitted.');
  }
  const refused = previews.filter((p) => p.action === 'refused');
  for (const w of setupWarnings(adapter, options.launcher, env, previews)) out(`warning: ${w}`);
  const recorded = inspectState(root);
  if (recorded.kind === 'invalid') {
    err(invalidStateMessage(recorded.problem));
    process.exitCode = 1;
    return out(flags.dryRun ? '\nDry run: nothing was written, and a real setup would be refused for the reason above.' : '\nNothing was changed.');
  }
  if (flags.dryRun) return out('\nDry run: nothing was written.');
  if (refused.length > 0 && refused.length === previews.length) {
    process.exitCode = 1;
    return out('\nNothing could be changed; see the messages above.');
  }
  if (!flags.yes && !(await confirm('\nApply these changes?'))) {
    process.exitCode = 1;
    return out('\nNothing was changed. Read the plan above and re-run with --yes to apply it.');
  }
  const result = applySetup(adapter, options, env, previews);
  if (result.blocked) {
    err(result.blocked);
    process.exitCode = 1;
    return;
  }
  for (const p of result.applied) out(`${p.action === 'unchanged' ? 'already in place' : 'done'}: ${relativeTo(root, p.edit.file)}`);
  if (result.failed) {
    err(`failed: ${relativeTo(root, result.failed.preview.edit.file)}: ${result.failed.problem}`);
    process.exitCode = 1;
  }
  // Also reached when the record could not be saved and the files were put back for that reason (no failed write).
  for (const p of result.rolledBack ?? []) out(`put back: ${relativeTo(root, p.edit.file)} (setup is all or nothing; nothing of this run was left in place)`);
  for (const problem of result.rollbackProblems ?? []) err(`could not put back: ${problem}`);
  if (result.stateProblem) {
    err(result.stateProblem);
    process.exitCode = 1;
  }
  if (refused.length > 0) process.exitCode = 1;
  for (const b of result.backups) out(`kept an unmodified copy: ${relativeTo(root, b)} (GuardStack never deletes it; remove it yourself when you no longer need it, and do not commit it by accident)`);
  const unignored = await unignoredLocalFiles(root, result.applied.filter((p) => p.action !== 'unchanged' && p.edit.scope === 'local').map((p) => p.edit.file));
  for (const f of unignored) out(`note: ${relativeTo(root, f)} is a local file with paths of this machine in it and git does not ignore it, so "git add ." would stage it. To keep it out of commits without touching shared files, add its path to .git/info/exclude.`);
  for (const s of adapter.nextSteps(options, env)) out(s);
}

// Local-scope files are meant to stay uncommitted, but only the client decides whether git ignores them, and a client that finds the file
// already there never sets that up. This only reads: it asks git, changes nothing and never fails setup (any error says nothing).
// "git check-ignore" exits 1 for "not ignored"; every other failure (not a repository, git missing, a damaged configuration) is silent.
async function unignoredLocalFiles(root: string, files: string[]): Promise<string[]> {
  const found: string[] = [];
  try {
    const { detectRepo, runGit } = await import('../../core/git/git.js');
    if (!(await detectRepo(root)).ok) return [];
    for (const file of files) {
      try {
        await runGit(root, ['check-ignore', '-q', '--', file]);
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) found.push(file);
      }
    }
  } catch {
    return [];
  }
  return found;
}

export async function remove(client: string, flags: { root?: string; dryRun?: boolean; yes?: boolean }): Promise<void> {
  const adapter = clientArg(client);
  const root = rootOf(flags.root);
  const env = makeEnv(root, cliPath());
  const items = previewRemoval(adapter, env);
  const present = items.filter((i) => i.action !== 'absent');
  if (present.length === 0) return out(`Nothing of GuardStack is installed for ${adapter.id}.`);
  for (const i of present) {
    out(`${i.action === 'remove' ? 'REMOVE' : i.action === 'kept-shared' ? 'KEEP (shared with another client)' : 'REFUSED'}  ${i.edit.kind} in ${relativeTo(root, i.edit.file)}${i.problem ? `: ${i.problem}` : ''}`);
    if (i.action === 'remove') for (const d of simpleDiff(i.before, i.next).slice(0, 20)) out(`  ${d}`);
    if (i.action === 'remove' && i.preserved) out(`  note: ${i.preserved}.`);
  }
  if (flags.dryRun) return out('\nDry run: nothing was changed.');
  if (!flags.yes && !(await confirm('\nRemove these entries? Everything else in those files stays.'))) {
    process.exitCode = 1;
    return out('Nothing was changed. Re-run with --yes to apply.');
  }
  const result = applyRemoval(adapter, env, items);
  if (result.blocked) {
    err(result.blocked);
    process.exitCode = 1;
    return;
  }
  const recorded = inspectState(root);
  if (recorded.kind !== 'valid') out(`Note: .guardian/integrations.json is ${recorded.kind === 'missing' ? 'missing' : 'not valid'}, so shared entries were kept and the record was not changed.`);
  out(`removed ${result.done.length} entr${result.done.length === 1 ? 'y' : 'ies'}.`);
  for (const d of result.done) if (d.preserved) out(`kept: ${relativeTo(root, d.edit.file)} was preserved, not deleted. ${d.preserved}.`);
  if (result.failed) {
    err(`failed: ${result.failed.item.edit.file}: ${result.failed.problem}`);
    process.exitCode = 1;
  }
  if (result.stateProblem) {
    err(`The files were changed, but the record was not updated: ${result.stateProblem}`);
    process.exitCode = 1;
  }
  if (items.some((i) => i.action === 'refused')) process.exitCode = 1;
  out(`A copy of each file as it was before setup may remain next to it as <name>.guardian-backup; GuardStack never deletes those.`);
}

export function toggle(client: string | undefined, on: boolean, opts: { root?: string }): void {
  const root = rootOf(opts.root);
  const id = client === undefined ? undefined : (clientArg(client).id as ClientId);
  mutateState(root, (state) => {
    if (id === undefined) state.enabled = on;
    else {
      const c = state.clients[id];
      if (!c) throw new InputError(`${client} is not set up in this repository.`);
      c.enabled = on;
    }
  });
  out(`${client ?? 'all clients'}: ${on ? 'enabled' : 'disabled'} for this repository. Client configuration files were not touched.`);
}

export function setMode(mode: string, client: string | undefined, opts: { root?: string }): void {
  const m = oneOf<Mode>(mode, ['manual', 'automatic'], 'mode', 'manual');
  const root = rootOf(opts.root);
  const only = client ? clientArg(client).id : undefined;
  const lines = mutateState(root, (state) => {
    const messages: string[] = [];
    const ids = only ? [only] : (Object.keys(state.clients) as ClientId[]);
    if (ids.length === 0) throw new InputError('No client is set up in this repository.');
    for (const id of ids) {
      const c = state.clients[id];
      if (!c) throw new InputError(`${id} is not set up in this repository.`);
      if (m === 'automatic' && CAPABILITIES[id].automation === 'none') throw new InputError(`${id} has no supported automatic mode.`);
      c.mode = m;
      messages.push(`${id}: ${m} mode.${m === 'automatic' && !c.installed.some((e) => e.kind === 'hook') ? ' No hook is installed yet: run guardian integrations setup ' + id + ' --mode automatic' : ''}`);
    }
    return messages;
  });
  for (const line of lines) out(line);
}

export function configure(opts: { root?: string; maxTokens?: string; maxPromptChars?: string; minPromptChars?: string; timeoutMs?: string; privacyLevel?: string; log?: string }): void {
  const root = rootOf(opts.root);
  const num = (v: string | undefined, flag: string): number | undefined => {
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw new InputError(`${flag} must be a whole number`);
    return Number(v);
  };
  const chosen = {
    maxContextTokens: num(opts.maxTokens, '--max-tokens'),
    maxPromptChars: num(opts.maxPromptChars, '--max-prompt-chars'),
    minPromptChars: num(opts.minPromptChars, '--min-prompt-chars'),
    timeoutMs: num(opts.timeoutMs, '--timeout-ms'),
  };
  // Only the settings that were given are changed, and they are applied to the newest state, so a concurrent change to another setting stays.
  const shown = mutateState(root, (state) => {
    const next: Limits = { ...state.limits };
    for (const key of Object.keys(chosen) as (keyof typeof chosen)[]) next[key] = chosen[key] ?? next[key];
    const checked = validateLimits(next);
    if (!checked.ok) throw new InputError(checked.problem);
    state.limits = checked.limits;
    state.privacy = { level: oneOf(opts.privacyLevel, ['full', 'paths-only'] as const, '--privacy-level', state.privacy.level), log: oneOf(opts.log, ['off', 'metadata'] as const, '--log', state.privacy.log) };
    return { limits: state.limits, privacy: state.privacy };
  });
  out(JSON.stringify(shown, null, 2));
}

export async function context(prompt: string, opts: { root?: string; json?: boolean }): Promise<void> {
  if (!prompt.trim()) throw new InputError('Describe the task, e.g. guardian integrations context "add a retry helper for fetch"');
  const root = rootOf(opts.root);
  const loaded = loadState(root);
  const state = loaded && loaded.ok ? loaded.state : defaultState();
  const { localProvider } = await import('../../integrations/provider.js');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), state.limits.timeoutMs);
  try {
    const prepared = await localProvider({ root, prompt: prompt.trim().slice(0, state.limits.maxPromptChars), privacy: state.privacy, signal: controller.signal });
    const { fitted, text, tokens } = fitFramed(prepared.body, prepared.constraints, state.limits.maxContextTokens, prepared.indexComplete);
    if (fitted.sections === 0) return out('No existing code related to this task was found in the local index.');
    out(opts.json ? JSON.stringify({ tokens, truncated: fitted.truncated, indexComplete: prepared.indexComplete, context: text }, null, 2) : text);
  } finally {
    clearTimeout(timer);
  }
}

export function showConfig(client: string, opts: { root?: string }): void {
  const adapter = clientArg(client);
  const root = rootOf(opts.root);
  const env = makeEnv(root, cliPath());
  out(`# ${adapter.capability.name}: what "setup" would write (nothing is written by this command)`);
  try {
    const edits = adapter.plan({ scope: adapter.defaultScope, mode: adapter.capability.automation === 'none' ? 'manual' : 'automatic', launcher: 'path', mcp: true, instructions: true }, env);
    for (const e of edits) {
      const r = e.install(null);
      out(`\n## ${e.summary}\n# file: ${e.file}\n${r.ok ? r.text : `(not possible: ${r.problem})`}`);
    }
    for (const s of adapter.nextSteps({ scope: adapter.defaultScope, mode: 'automatic', launcher: 'path', mcp: true, instructions: true }, env)) out(s);
  } catch (e) {
    if (!(e instanceof UnsupportedError)) throw e;
    out(`\n${e.message}`);
  }
}

export function log(opts: { root?: string; tail?: string }): void {
  const tail = opts.tail === undefined ? 20 : Number(opts.tail);
  if (!Number.isInteger(tail) || tail < 1 || tail > 500) throw new InputError('--tail must be a whole number from 1 to 500');
  const lines = readLog(rootOf(opts.root), tail);
  out(lines.length ? lines.join('\n') : 'No automatic runs have been logged in this repository (or the log could not be read safely: a link, an oversized or changing file; nothing was shown).');
}

// Invoked by the clients, not by people. Prints nothing and exits 0 whenever it has nothing to add.
export async function hook(client: string): Promise<void> {
  const id = isClientId(client) ? client : null;
  // A client that never closes stdin must not hold the hook: after the deadline it ends silently (fail open).
  const read = (async (): Promise<Buffer[]> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += (chunk as Buffer).length;
      if (size > 1024 * 1024) break;
      chunks.push(chunk as Buffer);
    }
    return chunks;
  })();
  const deadline = new Promise<null>((resolve) => setTimeout(() => resolve(null), HOOK_STDIN_DEADLINE_MS).unref());
  const chunks = await Promise.race([read, deadline]);
  if (chunks === null) return void process.exit(0);
  if (id === null || id === 'copilot' || id === 'chatgpt') return void process.exit(0);
  const { localProvider } = await import('../../integrations/provider.js');
  const result = await runHook(id, Buffer.concat(chunks).toString('utf8'), localProvider);
  if (result.output) out(result.output);
  // Exit explicitly: after a time-out the index work may still be running and must not keep the client waiting.
  process.stdout.write('', () => process.exit(0));
}
