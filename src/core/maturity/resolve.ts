import type { Analysis } from '../ast/analysis.js';
import type { Project } from '../ast/indexer.js';
import type { PackageInfo } from '../ast/packages.js';
import type { TsConfigInfo } from '../ast/tsconfig.js';
import type { FileInfo } from '../ast/types.js';
import type { MaturityConfig } from '../../utils/config.js';
import { classify } from './classify.js';
import { layeringFor } from './layers.js';
import { collectSignals } from './signals.js';
import { PROFILE_RANK, type ActiveMaturity, type MaturityAssessment, type MaturityProfile } from './types.js';

// A WorkspaceView is the workspace as one side of a comparison sees it: today's index, or the files rebuilt from a base commit.
export type WorkspaceView = {
  files: readonly FileInfo[];
  analysis: Analysis;
  packages: readonly PackageInfo[];
  tsconfigs: readonly TsConfigInfo[];
  markers: readonly string[];
  index: { eligible: number; complete: boolean; parseIssues: number; foreignExtensions: readonly string[] };
};

export function viewOfProject(project: Project, analysis: Analysis): WorkspaceView {
  return {
    files: project.files,
    analysis,
    packages: project.packages,
    tsconfigs: project.tsconfigs,
    markers: project.markers ?? [],
    index: { eligible: project.eligible, complete: project.complete, parseIssues: project.parseIssues.length, foreignExtensions: project.foreignExtensions },
  };
}

export const assessView = (view: WorkspaceView): MaturityAssessment => classify(collectSignals(view));

// Combines the configured setting with automatic classification. The assessment is always computed, even when the setting fixes the
// profile, so the output can say what automatic classification would have chosen.
export function resolveMaturity(assessment: MaturityAssessment, config: Pick<MaturityConfig, 'profile'>): ActiveMaturity {
  const detected = assessment.profile;
  const warnings: string[] = [];
  if (config.profile === 'auto') {
    return {
      profile: detected,
      mode: 'auto',
      configured: 'auto',
      assessment,
      explanation: [`Workspace maturity: ${detected} (detected automatically, ${assessment.confidence} confidence).`, ...assessment.reasons],
      warnings,
    };
  }
  const chosen: MaturityProfile = config.profile;
  if (chosen !== detected) {
    const looser = PROFILE_RANK[chosen] < PROFILE_RANK[detected];
    warnings.push(
      looser
        ? `maturity.profile is ${chosen}, but the evidence reads as ${detected} (${assessment.confidence} confidence): the checks for established structure that ${detected} would apply are not applied.`
        : `maturity.profile is ${chosen}, but the evidence reads as ${detected} (${assessment.confidence} confidence): expect checks and advice meant for a more mature workspace than the one that was found.`,
    );
  }
  return {
    profile: chosen,
    mode: 'override',
    configured: chosen,
    assessment,
    explanation: [
      `Workspace maturity: ${chosen} (set by maturity.profile in .guardianrc).`,
      chosen === detected ? `Automatic classification agrees (${assessment.confidence} confidence).` : `Automatic classification would say ${detected} (${assessment.confidence} confidence, score ${assessment.score}).`,
    ],
    warnings,
  };
}

export const activeFor = (view: WorkspaceView, config: Pick<MaturityConfig, 'profile'>): ActiveMaturity => resolveMaturity(assessView(view), config);

// Problems with the maturity settings that the schema cannot see because they depend on the workspace: a configured layer that no file
// belongs to is almost certainly a wrong pattern.
export function maturityConfigProblems(config: Pick<MaturityConfig, 'layers'>, sourcePaths: readonly string[]): string[] {
  if (config.layers.length === 0) return [];
  const layering = layeringFor(config, sourcePaths);
  const used = new Set(sourcePaths.map((p) => layering.layerOf(p)?.name).filter((n): n is string => n !== undefined));
  return config.layers.filter((l) => !used.has(l.name)).map((l) => `maturity.layers: layer "${l.name}" matches no source file (patterns: ${l.paths.join(', ')})`);
}
