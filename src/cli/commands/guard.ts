import path from 'node:path';
import { createContext, type Ctx } from '../../context.js';
import { resolveWorkspaceRoot } from '../../core/security/sandbox.js';
import { err as printError, out } from '../output.js';
import { indexProject } from '../../core/ast/indexer.js';
import { validateProject, type Validation } from '../../core/validation/delta.js';
import { BYPASS_VARIABLE, bypassReason, evaluateGuard, loadBasePolicy, recordBypass, renderDecision } from '../../core/validation/guard.js';
import { validateStaged } from '../../core/validation/staged.js';
import { closeDb } from '../../db/client.js';
import { InputError, errorMessage } from '../../utils/errors.js';
import type { GuardPolicy } from '../../utils/config.js';

export type GuardOptions = { root?: string; staged?: boolean; base?: string; json?: boolean; hook?: boolean; verbose?: boolean };

// The pre-commit and CI gate. Exit codes: 0 the change is allowed (warnings may be printed), 1 the change is blocked by the policy,
// 2 the check itself could not run (git missing, not a repository, unreadable index, invalid configuration).
//   --staged   the index against HEAD (the default): what `git commit` would commit
//   --base ref the working tree against the merge base with `ref`: pull-request validation in CI
// Both modes judge the same way: only findings INTRODUCED by the change count, and the policy is the one that existed before it.
export async function guard(opts: GuardOptions): Promise<void> {
  if (opts.staged && opts.base) throw new InputError('Use either --staged or --base, not both', 'invalid_input');
  const staged = opts.staged ?? !opts.base;

  // Only the hook honours a bypass, and only for this one invocation: CI never passes --hook, so it cannot be skipped from its environment.
  if (opts.hook) {
    const reason = bypassReason();
    if (reason) {
      // Deliberately NOT createContext(): that loads .guardianrc and opens the state database, and a broken configuration is exactly when a
      // person needs the way out this message promises. Only the workspace root (to find the git directory) is needed to log the bypass.
      let root: string;
      try {
        root = resolveWorkspaceRoot(opts.root ?? process.env.GUARDIAN_ROOT ?? process.cwd());
      } catch {
        root = path.resolve(opts.root ?? process.env.GUARDIAN_ROOT ?? process.cwd());
      }
      const logged = await recordBypass(root, reason);
      printError(`GuardStack guard BYPASSED for this commit (${BYPASS_VARIABLE}): ${reason}`);
      printError(logged.file ? `The bypass was recorded in ${logged.file}. The next commit is checked normally.` : `WARNING: the bypass could not be recorded (${logged.problem}). The next commit is checked normally.`);
      return;
    }
    if (process.env[BYPASS_VARIABLE]?.trim()) printError(`${BYPASS_VARIABLE} is "${process.env[BYPASS_VARIABLE]?.trim()}", which does not bypass the guard. Give a reason, for example ${BYPASS_VARIABLE}="hotfix, reviewed by hand".`);
  }

  let ctx: Ctx | undefined;
  try {
    const active = createContext(opts.root);
    ctx = active;
    let validation: Validation;
    let current: GuardPolicy;
    let label: string;
    if (staged) {
      const result = await validateStaged(active, { maturity: true });
      validation = result.validation;
      current = result.config.guard;
    } else {
      const project = await indexProject(active);
      validation = (await validateProject(active, project, { base: opts.base, maturity: true })).validation;
      current = active.config.guard;
    }
    if (validation.scope !== 'changes') throw new InputError(`Cannot tell new findings from existing ones: ${validation.fallback ?? 'no git history'}`, 'git_unavailable');
    label = staged ? `staged changes against ${validation.baseLabel ?? 'HEAD'}` : `working tree against ${validation.baseLabel ?? opts.base}`;

    const base = await loadBasePolicy(active.root, validation.baseSha);
    const decision = evaluateGuard(validation, base.policy, base.source, current, base.policy);

    if (opts.json) {
      out(
        JSON.stringify(
          {
            mode: staged ? 'staged' : 'base',
            blocked: decision.blocked,
            reasons: decision.reasons,
            notices: decision.notices,
            policy: decision.policy,
            policySource: decision.policySource,
            baseLabel: validation.baseLabel,
            partial: validation.partial,
            partialReasons: validation.partialReasons,
            analysisLimits: validation.analysisLimits ?? [],
            configDowngrades: validation.configDowngrades,
            maturity: validation.maturity ?? null,
            findings: decision.judged.map((j) => ({ tier: j.tier, policy: j.why, newlyIntroduced: true, ...j.finding })),
            existing: validation.existing.length,
            fixed: validation.fixed.length,
          },
          null,
          2,
        ),
      );
    } else {
      out(renderDecision(decision, validation, { verbose: opts.verbose, hook: opts.hook, label, changes: validation.changes.length }));
    }
    if (decision.blocked) process.exitCode = 1;
  } catch (error) {
    if (opts.hook) printError(`GuardStack could not finish checking the staged changes: ${errorMessage(error)}\nThe commit is stopped because an unchecked commit would defeat the guard. To commit anyway, on purpose: ${BYPASS_VARIABLE}="<reason>" git commit ...`);
    throw error;
  } finally {
    if (ctx) closeDb(ctx.db);
  }
}
