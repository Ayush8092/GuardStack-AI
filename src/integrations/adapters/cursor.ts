import path from 'node:path';
import { CAPABILITIES } from '../capabilities.js';
import { flatHookOps, launcherCommand, mcpJsonOps, shellString } from '../config-files.js';
import { UnsupportedError, type ClientAdapter, type Edit, type Env, type Launcher, type Scope, type SetupOptions } from '../types.js';
import { detectClient, instructionOps, instructionsSummary, makeEdit } from './shared.js';

const EVENT = 'sessionStart';
const base = (env: Env, scope: Scope): string => path.join(scope === 'user' ? env.home : env.root, '.cursor');

function entry(env: Env, launcher: Launcher): Record<string, unknown> {
  return { command: shellString(launcherCommand(env, launcher, ['integrations', 'hook', 'cursor']), env.platform), timeout: 15 };
}

function serverDef(env: Env, scope: Scope, launcher: Launcher): Record<string, unknown> {
  const cmd = launcherCommand(env, launcher, ['serve', ...(launcher === 'path' && scope !== 'user' ? ['--root', env.root] : [])]);
  return { command: cmd.command, args: cmd.args };
}

function build(env: Env, scope: Scope, launcher: Launcher): Edit[] {
  const where = scope === 'user' ? '~/.cursor' : '.cursor';
  return [
    makeEdit(env, 'hook', 'hook', scope, path.join(base(env, scope), 'hooks.json'), `register a ${EVENT} hook in ${where}/hooks.json (adds a short reminder of the GuardStack tools to the start of each conversation)`, flatHookOps('cursor', EVENT, entry(env, launcher)), scope === 'project'),
    makeEdit(env, 'mcp', 'mcp', scope, path.join(base(env, scope), 'mcp.json'), `add the MCP server "codeguardian" to ${where}/mcp.json`, mcpJsonOps('mcpServers', serverDef(env, scope, launcher)), scope === 'project'),
    makeEdit(env, 'instructions', 'instructions', 'project', path.join(env.root, 'AGENTS.md'), instructionsSummary('AGENTS.md'), instructionOps(), true),
  ];
}

export const cursor: ClientAdapter = {
  id: 'cursor',
  capability: CAPABILITIES.cursor,
  defaultScope: 'user',
  detect: (env) => detectClient(env, [path.join(env.home, '.cursor'), path.join(env.root, '.cursor')], ['cursor']),
  plan(options: SetupOptions, env: Env): Edit[] {
    if (options.scope === 'local') throw new UnsupportedError('Cursor has no uncommitted project scope: use --scope user, or --scope project for a (shared) .cursor directory in the repository.');
    return build(env, options.scope, options.launcher).filter((e) => (e.kind === 'hook' && options.mode === 'automatic') || (e.kind === 'mcp' && options.mcp) || (e.kind === 'instructions' && options.instructions));
  },
  // The project-level instructions block is built once per scope; it is one edit, so it is listed (and removed) once, as for Codex.
  candidates: (env) => (['user', 'project'] as Scope[]).flatMap((scope) => build(env, scope, 'path')).filter((e, i, list) => list.findIndex((o) => o.file === e.file && o.kind === e.kind) === i),
  nextSteps: (options) => [
    ...(options.mode === 'automatic' ? ['Cursor reloads hooks.json by itself; the Hooks tab in Customize and the Hooks output channel show whether the sessionStart hook ran.'] : []),
    ...(options.mcp ? ['Enable the "codeguardian" server in Cursor\'s MCP settings if it is not on already.'] : []),
    'Cursor offers no documented way to add context when a prompt is submitted, so the model sees task-specific GuardStack results only when it calls the MCP tools.',
  ],
  disclosure: (options) => [
    options.mode === 'automatic'
      ? 'Cursor will run "guardian integrations hook cursor" when a conversation starts and add a short, fixed reminder of the GuardStack tools. It cannot see your prompt and does not search the index. Cursor documents this hook as fire-and-forget.'
      : 'Manual mode: no hook is installed.',
    'Anything added to the conversation becomes part of what Cursor sends to its model provider. GuardStack itself sends nothing and makes no network call.',
  ],
};
