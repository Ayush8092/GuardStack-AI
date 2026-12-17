import path from 'node:path';
import { CAPABILITIES } from '../capabilities.js';
import { groupedHookOps, launcherCommand } from '../config-files.js';
import { UnsupportedError, type ClientAdapter, type Edit, type Env, type Launcher, type Scope, type SetupOptions } from '../types.js';
import { detectClient, instructionOps, instructionsSummary, makeEdit } from './shared.js';

const EVENT = 'UserPromptSubmit';

function hookFile(env: Env, scope: Scope): string {
  if (scope === 'user') return path.join(env.home, '.claude', 'settings.json');
  return path.join(env.root, '.claude', scope === 'project' ? 'settings.json' : 'settings.local.json');
}

// Exec form (command + args, no shell) is used, so no path needs quoting.
function handler(env: Env, launcher: Launcher): Record<string, unknown> {
  const cmd = launcherCommand(env, launcher, ['integrations', 'hook', 'claude-code']);
  return { type: 'command', command: cmd.command, args: cmd.args, timeout: 20, statusMessage: 'GuardStack: preparing context' };
}

function build(env: Env, scope: Scope, launcher: Launcher): Edit[] {
  const file = hookFile(env, scope);
  return [
    makeEdit(env, 'hook', 'hook', scope, file, `register a ${EVENT} hook in ${file} (runs "guardian integrations hook claude-code" for each prompt; it adds context and never blocks a prompt)`, groupedHookOps('claude-code', EVENT, handler(env, launcher)), scope === 'project'),
    makeEdit(env, 'instructions', 'instructions', 'project', path.join(env.root, 'CLAUDE.md'), instructionsSummary('CLAUDE.md'), instructionOps(), true),
  ];
}

export const claudeCode: ClientAdapter = {
  id: 'claude-code',
  capability: CAPABILITIES['claude-code'],
  defaultScope: 'local',
  detect: (env) => detectClient(env, [path.join(env.home, '.claude'), path.join(env.root, '.claude')], ['claude']),
  plan(options: SetupOptions, env: Env): Edit[] {
    const all = build(env, options.scope, options.launcher);
    return all.filter((e) => (e.kind === 'hook' && options.mode === 'automatic') || (e.kind === 'instructions' && options.instructions));
  },
  candidates: (env) => (['local', 'user', 'project'] as Scope[]).flatMap((scope) => build(env, scope, 'path').filter((e) => e.kind === 'hook' || scope === 'project')).filter((e, i, list) => list.findIndex((o) => o.file === e.file && o.kind === e.kind) === i),
  nextSteps: (options, env) => [
    ...(options.mcp ? [`Register the MCP tools with the official command (GuardStack does not edit ~/.claude.json):`, `  claude mcp add codeguardian -- ${options.launcher === 'bin' ? 'guardian' : 'node ' + JSON.stringify(env.cli)} serve`] : []),
    ...(options.mode === 'automatic' ? ['Start a new Claude Code session, or run /hooks to confirm the UserPromptSubmit hook is listed. Project hooks need the workspace trust dialog to be accepted.'] : []),
  ],
  disclosure: (options) => [
    options.mode === 'automatic'
      ? 'Claude Code will run "guardian integrations hook claude-code" on every prompt you submit in this repository. It reads the prompt from the hook input, searches the local index, and returns a short list of existing code as extra context.'
      : 'Manual mode: no hook is installed. You call GuardStack yourself.',
    'The extra context becomes part of the prompt Claude Code sends to Anthropic. GuardStack itself sends nothing and makes no network call.',
  ],
};

export { UnsupportedError };
