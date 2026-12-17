import path from 'node:path';
import { blockOps, MCP_SERVER_NAME } from '../config-files.js';
import type { ClientId, Detection, Edit, EditKind, Env, Scope } from '../types.js';

export const MD_BEGIN = '<!-- BEGIN GUARDSTACK AI (managed by `guardian integrations`; remove with `guardian integrations remove`) -->';
export const MD_END = '<!-- END GUARDSTACK AI -->';
export const TOML_BEGIN = '# BEGIN GUARDSTACK AI (managed by `guardian integrations`; remove with `guardian integrations remove`)';
export const TOML_END = '# END GUARDSTACK AI';

// Plain text, no path and nothing machine specific, so the file can be committed. It asks the assistant to use the tools; it is not
// automatic interception and says so.
export const INSTRUCTION_BODY = [
  '## GuardStack AI',
  `This repository can be used with GuardStack AI, a local MCP server named \`${MCP_SERVER_NAME}\` that indexes the code on this machine and sends nothing anywhere.`,
  '- Before writing a new helper, call `find_reusable_code` with a short description of it, and reuse what it lists.',
  '- For a whole task, `optimize_prompt` returns the reusable code and constraints that apply to it.',
  '- After changing code, call `validate_rules` and fix what it reports.',
  'These tools only help when the assistant calls them; this block asks it to.',
];

export const instructionOps = (): ReturnType<typeof blockOps> => blockOps({ begin: MD_BEGIN, end: MD_END, body: INSTRUCTION_BODY, keepExtrasOnRemove: true });

const inside = (root: string, file: string): boolean => {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

export function makeEdit(env: Env, id: string, kind: EditKind, scope: Scope, file: string, summary: string, ops: Pick<Edit, 'install' | 'remove' | 'isInstalled' | 'recordedLauncher' | 'uncertain'>, shared: boolean): Edit {
  return { id, kind, scope, file, anchor: inside(env.root, file) ? env.root : undefined, summary, shared, ...ops };
}

export function onPath(env: Env, names: string[]): string | null {
  const delimiter = env.platform === 'win32' ? ';' : ':';
  const extensions = env.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of env.pathEnv.split(delimiter).filter((d) => d !== '').slice(0, 100)) {
    for (const name of names) for (const ext of extensions) if (env.exists(path.join(dir, name + ext))) return path.join(dir, name + ext);
  }
  return null;
}

// Looks, never runs: the client's configuration directories and an executable name on the PATH.
export function detectClient(env: Env, dirs: string[], executables: string[]): Detection {
  const evidence = [...dirs.filter((d) => env.exists(d)).map((d) => `found ${d}`)];
  const exe = onPath(env, executables);
  if (exe) evidence.push(`found ${exe} on the PATH`);
  return { found: evidence.length > 0, evidence };
}

export const instructionsSummary = (file: string): string => `add a delimited GuardStack block to ${file} (it only asks the assistant to call the tools)`;
export type { ClientId };
