import { applyConfigRules, sortFindings, type Analysis, type Finding } from '../ast/analysis.js';
import type { Project } from '../ast/indexer.js';
import type { Config } from '../../utils/config.js';
import { detectDrift } from './drift.js';
import { gradeCore, profileFindings } from './detect.js';
import { activeFor, viewOfProject, type WorkspaceView } from './resolve.js';
import { PROFILE_RANK, type ActiveMaturity } from './types.js';

type Settings = Pick<Config, 'maturity' | 'rules' | 'exceptions'>;

// The maturity analysis of one workspace (guardian scan, context and prompt tools): the profile in force, the core findings graded
// for it, and the findings of the maturity rules. Core findings keep their keys, rules and messages.
export type MaturityRun = { active: ActiveMaturity; analysis: Analysis; extra: Finding[] };

export function runMaturity(view: WorkspaceView, config: Settings): MaturityRun {
  const active = activeFor(view, config.maturity);
  const core = applyConfigRules(gradeCore(view.analysis.findings, active.profile), config);
  const extra = applyConfigRules(profileFindings(view, active.profile, config.maturity), config);
  const findings = [...core, ...extra];
  sortFindings(findings);
  return { active, analysis: { ...view.analysis, findings }, extra };
}

export const maturityOfProject = (project: Project, analysis: Analysis, config: Settings): MaturityRun => runMaturity(viewOfProject(project, analysis), config);

// What a check against a base commit adds. The profile and the maturity settings of the BASE decide (as the guard policy does), so a
// change cannot lower the bar it is judged by; the same profile is applied to both sides so findings compare like for like.
export type MaturityComparison = {
  active: ActiveMaturity;
  // The classification of the workspace after the change, for information; it does not decide anything in this check.
  after: ActiveMaturity;
  beforeFindings: Finding[];
  afterFindings: Finding[];
  drift: Finding[];
  // Set when this change lowers the maturity setting (maturity.profile) below what the base had or the evidence supports.
  lowered?: string;
};

export function compareMaturity(args: { before: WorkspaceView; after: WorkspaceView; baseConfig: Settings; config: Settings; identify?: (path: string) => string }): MaturityComparison {
  const { before, after, baseConfig, config } = args;
  const active = activeFor(before, baseConfig.maturity);
  const profile = active.profile;
  const afterActive = activeFor(after, config.maturity);
  const beforeFindings = [...applyConfigRules(gradeCore(before.analysis.findings, profile), baseConfig), ...applyConfigRules(profileFindings(before, profile, baseConfig.maturity, args.identify), baseConfig)];
  const afterFindings = [...applyConfigRules(gradeCore(after.analysis.findings, profile), config), ...applyConfigRules(profileFindings(after, profile, baseConfig.maturity), config)];
  const drift = applyConfigRules(detectDrift({ before, after, profile, identify: args.identify }), config);
  const settingChanged = config.maturity.profile !== baseConfig.maturity.profile;
  const lowered = settingChanged && PROFILE_RANK[afterActive.profile] < PROFILE_RANK[profile] ? `maturity.profile changed from ${baseConfig.maturity.profile} to ${config.maturity.profile}: the workspace was ${profile} at the base commit, and fewer checks apply at ${afterActive.profile}` : undefined;
  return { active, after: afterActive, beforeFindings, afterFindings, drift, ...(lowered ? { lowered } : {}) };
}

// A compact record of the profile used by a validation, for reports.
export type MaturitySummary = { profile: ActiveMaturity['profile']; mode: ActiveMaturity['mode']; confidence: ActiveMaturity['assessment']['confidence']; afterProfile: ActiveMaturity['profile']; note: string };

export function summarize(c: MaturityComparison): MaturitySummary {
  const changed = c.after.profile !== c.active.profile;
  return {
    profile: c.active.profile,
    mode: c.active.mode,
    confidence: c.active.assessment.confidence,
    afterProfile: c.after.profile,
    note: `${c.active.mode === 'override' ? 'set in .guardianrc' : 'detected at the base commit'}${changed ? `; after this change the workspace would read as ${c.after.profile}, but the base profile decides this check` : ''}`,
  };
}
