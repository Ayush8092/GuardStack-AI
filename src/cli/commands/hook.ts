import path from 'node:path';
import { err as printError, out } from '../output.js';
import { defaultCommand, inspectHook, installHook, locateHook, uninstallHook, type HookLocation } from '../../core/hooks/hooks.js';
import { readBypasses } from '../../core/validation/guard.js';

export type HookOptions = { root?: string; shared?: boolean; force?: boolean };

// The command the hook runs. GUARDIAN_HOOK_COMMAND (a JSON array) exists so tests and unusual installations can point the hook elsewhere.
function hookCommand(): string[] | undefined {
  const override = process.env.GUARDIAN_HOOK_COMMAND;
  if (override) {
    const parsed: unknown = JSON.parse(override);
    if (Array.isArray(parsed) && parsed.every((p) => typeof p === 'string') && parsed.length > 0) return parsed as string[];
    throw new Error('GUARDIAN_HOOK_COMMAND must be a JSON array of strings');
  }
  return defaultCommand();
}

const where = async (root?: string): Promise<HookLocation> => locateHook(path.resolve(root ?? process.env.GUARDIAN_ROOT ?? process.cwd()));

export async function hookInstall(opts: HookOptions): Promise<void> {
  const loc = await where(opts.root);
  const result = installHook(loc, hookCommand(), { shared: opts.shared });
  out(`Guardian hook: ${result.outcome}. ${result.detail}.`);
  if (/\.husky(\/|$)/.test(loc.hooksDir.replace(/\\/g, '/'))) out('Note: this looks like a Husky-managed directory. Husky can regenerate its hooks; run "guardian hook status" after an install of dependencies.');
  out('Every commit now runs "guardian guard --staged". Policy: the "guard" section of .guardianrc. Skip once, on purpose: GUARDIAN_BYPASS="<reason>" git commit ...');
}

export async function hookStatus(opts: HookOptions): Promise<void> {
  const loc = await where(opts.root);
  const state = inspectHook(loc, hookCommand());
  out(`Repository:   ${loc.repoRoot}`);
  out(`Hooks dir:    ${loc.hooksDir}${loc.hooksPath ? `  (core.hooksPath = ${loc.hooksPath}, ${loc.hooksPathScope} config)` : ''}`);
  out(`Hook file:    ${loc.hookFile}`);
  switch (state.kind) {
    case 'not-installed':
      out('State:        NOT INSTALLED. Run "guardian hook install".');
      if (state.orphanedOriginal) out(`Warning:      ${loc.originalFile} exists without a Guardian hook (a tool may have replaced the wrapper); it was not touched.`);
      break;
    case 'installed':
      out(`State:        INSTALLED${state.chained ? ', chained: your original hook runs first' : ''}.`);
      if (!state.current) out('Note:         the hook points at a different Guardian or Node than this one; "guardian hook install" refreshes it.');
      if (!state.executable) out('Warning:      the hook file is not executable, so Git will ignore it. Run "guardian hook install" to repair it.');
      break;
    case 'modified':
      out('State:        MODIFIED. The Guardian marker is present but the file was edited by hand. It is left alone; review it or run "guardian hook uninstall --force".');
      break;
    case 'foreign':
      out('State:        NOT INSTALLED (a different pre-commit hook exists). "guardian hook install" will keep it and run it first.');
      break;
  }
  const bypasses = await readBypasses(loc.repoRoot);
  if (bypasses?.problem) out(`Bypasses:     NOT READ (${bypasses.problem}): ${bypasses.file}`);
  else if (bypasses) out(`Bypasses:     ${bypasses.count} recorded in ${bypasses.file}`);
}

export async function hookUninstall(opts: HookOptions): Promise<void> {
  const loc = await where(opts.root);
  const result = uninstallHook(loc, hookCommand(), { force: opts.force });
  out(`Guardian hook: ${result.outcome}. ${result.detail}`);
  if (result.outcome === 'modified') {
    printError('Nothing was removed.');
    process.exitCode = 1;
  }
}
