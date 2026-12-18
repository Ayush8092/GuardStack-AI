import path from 'node:path';
import { CAPABILITIES } from '../capabilities.js';
import { launcherCommand, mcpJsonOps } from '../config-files.js';
import { UnsupportedError, type ClientAdapter, type Edit, type Env, type Launcher, type SetupOptions } from '../types.js';
import { detectClient, instructionOps, makeEdit } from './shared.js';

function serverDef(env: Env, launcher: Launcher): Record<string, unknown> {
  const cmd = launcherCommand(env, launcher, ['serve', ...(launcher === 'path' ? ['--root', env.root] : [])]);
  return { type: 'stdio', command: cmd.command, args: cmd.args };
}

function build(env: Env, launcher: Launcher): Edit[] {
  return [
    makeEdit(env, 'mcp', 'mcp', 'project', path.join(env.root, '.vscode', 'mcp.json'), 'add the MCP server "codeguardian" to .vscode/mcp.json', mcpJsonOps('servers', serverDef(env, launcher)), true),
    makeEdit(env, 'instructions', 'instructions', 'project', path.join(env.root, '.github', 'copilot-instructions.md'), 'add a delimited GuardStack block to .github/copilot-instructions.md (it only asks Copilot to call the tools)', instructionOps(), true),
  ];
}

export const copilot: ClientAdapter = {
  id: 'copilot',
  capability: CAPABILITIES.copilot,
  defaultScope: 'project',
  detect: (env) => detectClient(env, [path.join(env.root, '.vscode'), path.join(env.root, '.github', 'copilot-instructions.md'), path.join(env.home, '.vscode')], ['code']),
  plan(options: SetupOptions, env: Env): Edit[] {
    if (options.mode === 'automatic') throw new UnsupportedError('GitHub Copilot has no supported way to add context when a prompt is submitted, so there is no automatic mode. Use --mode manual: the MCP server and (optionally) the instructions block are installed, and Copilot uses the tools when it decides to.');
    if (options.scope !== 'project') throw new UnsupportedError('GuardStack only edits the workspace file .vscode/mcp.json for Copilot (use --scope project).');
    return build(env, options.launcher).filter((e) => (e.kind === 'mcp' && options.mcp) || (e.kind === 'instructions' && options.instructions));
  },
  candidates: (env) => build(env, 'path'),
  nextSteps: () => ['Reload the VS Code window, then start the "codeguardian" server from the MCP list (VS Code asks you to trust it first).', 'This is manual MCP integration: Copilot decides when to call the tools.'],
  disclosure: () => ['No hook is installed and nothing runs on your prompts. The MCP server only answers when Copilot calls one of its tools.', 'What a tool returns becomes part of the conversation Copilot sends to its provider. GuardStack itself sends nothing and makes no network call.'],
};
