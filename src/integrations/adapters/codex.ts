import path from 'node:path';
import { CAPABILITIES } from '../capabilities.js';
import { blockOps, groupedHookOps, isGeneratedServeLauncher, launcherCommand, MCP_SERVER_NAME, shellString } from '../config-files.js';
import { UnsupportedError, type ClientAdapter, type Edit, type Env, type Launcher, type Scope, type SetupOptions } from '../types.js';
import { TOML_BEGIN, TOML_END, detectClient, instructionOps, instructionsSummary, makeEdit } from './shared.js';

const EVENT = 'UserPromptSubmit';
const tomlString = (value: string): string => JSON.stringify(value);

const hooksFile = (env: Env, scope: Scope): string => path.join(scope === 'user' ? env.home : env.root, '.codex', 'hooks.json');
const configFile = (env: Env, scope: Scope): string => path.join(scope === 'user' ? env.home : env.root, '.codex', 'config.toml');

function handler(env: Env, launcher: Launcher): Record<string, unknown> {
  const command = shellString(launcherCommand(env, launcher, ['integrations', 'hook', 'codex']), env.platform);
  return { type: 'command', command, timeout: 20, statusMessage: 'GuardStack: preparing context' };
}

function mcpOps(env: Env, scope: Scope, launcher: Launcher): ReturnType<typeof blockOps> {
  const cmd = launcherCommand(env, launcher, ['serve', ...(launcher === 'path' && scope !== 'user' ? ['--root', env.root] : [])]);
  const body = [`[mcp_servers.${MCP_SERVER_NAME}]`, `command = ${tomlString(cmd.command)}`, `args = [${cmd.args.map(tomlString).join(', ')}]`];
  // The launcher may legitimately differ from the one in the file (another install path, the other --launcher), so the command and args lines
  // are recognised by shape; the user's own keys in the table (env, startup_timeout_sec, ...) are kept on setup. A line is only ever
  // recognised as a candidate here: `generatedBlock` then judges the command and args TOGETHER, because lines that each look generated can
  // still be a pairing GuardStack never writes (`command = "guardian"` with Node's cli.js arguments, `command = "node"` with `["serve"]`).
  const valueOf = (line: string | undefined, key: string): unknown => {
    if (line === undefined || !line.startsWith(`${key} = `)) return undefined;
    try {
      return JSON.parse(line.slice(key.length + 3)) as unknown;
    } catch {
      return undefined;
    }
  };
  const generated = (line: string, index: number): boolean => {
    if (index === 0) return line === body[0];
    if (index === 1) return line === 'command = "node"' || line === 'command = "guardian"';
    if (!line.startsWith('args = [') || !line.endsWith(']')) return false;
    const args = valueOf(line, 'args');
    return isGeneratedServeLauncher('node', args) || isGeneratedServeLauncher('guardian', args);
  };
  const generatedBlock = (lines: string[]): boolean => {
    const command = valueOf(lines[1], 'command');
    return typeof command === 'string' && isGeneratedServeLauncher(command, valueOf(lines[2], 'args'));
  };
  return blockOps({
    begin: TOML_BEGIN,
    end: TOML_END,
    body,
    generated,
    generatedBlock,
    keepExtrasOnRemove: false,
    outside: (text) =>
      new RegExp(`^\\s*\\[mcp_servers\\.("?)${MCP_SERVER_NAME}\\1\\]`, 'm').test(text)
        ? `it already defines [mcp_servers.${MCP_SERVER_NAME}] outside the GuardStack block; it was left untouched`
        : /^\s*mcp_servers\s*=/m.test(text)
          ? 'it declares mcp_servers as an inline table, which a separate table cannot extend; add the server by hand (see "guardian integrations config codex")'
          : null,
  });
}

function build(env: Env, scope: Scope, launcher: Launcher, trustedOnly = true): Edit[] {
  const where = scope === 'user' ? '~/.codex' : '.codex';
  return [
    makeEdit(env, 'hook', 'hook', scope, hooksFile(env, scope), `register a ${EVENT} hook in ${where}/hooks.json (Codex asks you to review and trust it in /hooks before it runs)`, groupedHookOps('codex', EVENT, handler(env, launcher)), scope !== 'user' && trustedOnly),
    makeEdit(env, 'mcp', 'mcp', scope, configFile(env, scope), `add the MCP server "${MCP_SERVER_NAME}" in a delimited block of ${where}/config.toml`, mcpOps(env, scope, launcher), scope !== 'user'),
    makeEdit(env, 'instructions', 'instructions', 'project', path.join(env.root, 'AGENTS.md'), instructionsSummary('AGENTS.md'), instructionOps(), true),
  ];
}

export const codex: ClientAdapter = {
  id: 'codex',
  capability: CAPABILITIES.codex,
  defaultScope: 'user',
  detect: (env) => detectClient(env, [path.join(env.home, '.codex'), path.join(env.root, '.codex')], ['codex']),
  plan(options: SetupOptions, env: Env): Edit[] {
    if (options.scope === 'local') throw new UnsupportedError('Codex has no uncommitted project scope: use --scope user, or --scope project for a (shared) .codex directory in the repository.');
    return build(env, options.scope, options.launcher).filter((e) => (e.kind === 'hook' && options.mode === 'automatic') || (e.kind === 'mcp' && options.mcp) || (e.kind === 'instructions' && options.instructions));
  },
  candidates: (env) => (['user', 'project'] as Scope[]).flatMap((scope) => build(env, scope, 'path')).filter((e, i, list) => list.findIndex((o) => o.file === e.file && o.kind === e.kind) === i),
  nextSteps: (options) => [
    ...(options.mode === 'automatic' ? ['Open Codex and run /hooks: the new hook is listed as needing review. Codex skips it until you trust it, and skips it again if the definition changes. GuardStack cannot see whether you have trusted it.'] : []),
    ...(options.scope === 'project' ? ['Project-level .codex files only load when Codex trusts the project.'] : []),
  ],
  disclosure: (options) => [
    options.mode === 'automatic'
      ? 'After you trust it in Codex, the hook runs "guardian integrations hook codex" on each prompt in this repository and returns a short list of existing code as extra context, found with the local index.'
      : 'Manual mode: no hook is installed.',
    'The extra context becomes part of the prompt Codex sends to OpenAI. GuardStack itself sends nothing and makes no network call.',
  ],
};
