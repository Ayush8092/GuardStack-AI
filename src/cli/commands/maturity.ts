import { createContext } from '../../context.js';
import { out, err } from '../output.js';
import { analyzeProject } from '../../core/ast/analysis.js';
import { isTest } from '../../core/ast/analysis.js';
import { indexProject } from '../../core/ast/indexer.js';
import { openDb, closeDb } from '../../db/client.js';
import { maturityData } from '../../core/maturity/guidance.js';
import { activeFor, maturityConfigProblems, viewOfProject } from '../../core/maturity/resolve.js';
import { renderMaturity } from '../../core/maturity/render.js';
import { planMaturitySetting, writeMaturitySetting } from '../../core/maturity/store.js';
import { MATURITY_SETTINGS, type MaturitySetting } from '../../core/maturity/types.js';
import { resolveWorkspaceRoot } from '../../core/security/sandbox.js';
import { configFileName, loadEnv, parseConfig, type Config } from '../../utils/config.js';
import { errorMessage } from '../../utils/errors.js';
import type { Ctx } from '../../context.js';

// guardian maturity            show the active profile, how it was chosen and the evidence
// guardian maturity set <p>    persist maturity.profile in .guardianrc (bootstrap, growth, established)
// guardian maturity auto       go back to automatic classification
// A broken .guardianrc does not stop `show`: it is reported, and automatic classification (the safe default) is used meanwhile.

function contextOrDefault(rootArg: string | undefined): { ctx: Ctx; problem?: string } {
  try {
    return { ctx: createContext(rootArg) };
  } catch (error) {
    const message = errorMessage(error);
    if (!message.startsWith(`Invalid ${configFileName}`) && !message.includes('is not valid JSON')) throw error;
    loadEnv();
    const root = resolveWorkspaceRoot(rootArg ?? process.env.GUARDIAN_ROOT ?? process.cwd());
    const config: Config = parseConfig({});
    return { ctx: { root, config, db: openDb(root) }, problem: message };
  }
}

export async function maturityShow(opts: { root?: string; json?: boolean; evidence?: boolean }): Promise<void> {
  const { ctx, problem } = contextOrDefault(opts.root);
  try {
    const project = await indexProject(ctx);
    const analysis = analyzeProject(project, ctx.config);
    const active = activeFor(viewOfProject(project, analysis), ctx.config.maturity);
    const problems = maturityConfigProblems(ctx.config.maturity, project.files.filter((f) => !isTest(f.path)).map((f) => f.path));
    if (opts.json) {
      out(JSON.stringify({ ...maturityData(active), configured: active.configured, configProblems: [...(problem ? [problem] : []), ...problems], evidence: active.assessment.evidence, conditions: active.assessment.gates, signals: active.assessment.signals, alternative: active.assessment.alternative ?? null }, null, 2));
      if (problem) process.exitCode = 1;
      return;
    }
    if (problem) {
      err(problem);
      err('Safe default: automatic classification is used until the file is fixed.\n');
    }
    out(renderMaturity(active, { evidence: opts.evidence ?? true }));
    for (const p of problems) out(`! ${p}`);
    if (!project.complete) out('\nThe scan was partial, so this classification describes only what was read.');
    out(`\nTo fix the profile: guardian maturity set <${MATURITY_SETTINGS.filter((s) => s !== 'auto').join('|')}>   To go back to detection: guardian maturity auto`);
    if (problem) process.exitCode = 1;
  } finally {
    closeDb(ctx.db);
  }
}

export function maturitySet(value: string, opts: { root?: string; dryRun?: boolean }): void {
  if (!(MATURITY_SETTINGS as readonly string[]).includes(value)) throw new Error(`"${value}" is not a maturity profile; use ${MATURITY_SETTINGS.join(', ')}`);
  loadEnv();
  const root = resolveWorkspaceRoot(opts.root ?? process.env.GUARDIAN_ROOT ?? process.cwd());
  const plan = planMaturitySetting(root, value as MaturitySetting);
  if (!plan.changed) {
    out(`maturity.profile is already ${plan.next} in ${configFileName}; nothing was changed.`);
    return;
  }
  const what = plan.created ? `create ${configFileName} with maturity.profile = ${plan.next}` : `set maturity.profile to ${plan.next} in ${configFileName}${plan.previous ? ` (was ${plan.previous})` : ''}; every other setting is kept`;
  if (opts.dryRun) {
    out(`Dry run: would ${what}.`);
    return;
  }
  writeMaturitySetting(root, plan);
  out(`Done: ${what}.`);
  if (plan.next !== 'auto') out('The profile is now fixed. Commit the file to share it; lowering it later is reported by "guardian check" and "guardian guard" as a weakened configuration.');
}
