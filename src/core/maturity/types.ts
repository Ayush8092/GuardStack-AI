import type { Confidence } from '../ast/rules.js';

// Workspace maturity: how much architecture a repository has actually shown, so that guidance can fit it.
//
//   bootstrap    new or nearly empty: keep it simple, do not abstract ahead of need
//   growth       several modules and a structure that is emerging: stay consistent, keep modularity controlled
//   established  boundaries, shared modules, tests and public interfaces exist: preserve them, prevent drift
//
// The profile never says a repository is good or bad. It selects which advice and which checks are appropriate.
export const MATURITY_PROFILES = ['bootstrap', 'growth', 'established'] as const;
export type MaturityProfile = (typeof MATURITY_PROFILES)[number];

// What .guardianrc may hold in maturity.profile: a fixed profile, or automatic classification.
export const MATURITY_SETTINGS = ['auto', ...MATURITY_PROFILES] as const;
export type MaturitySetting = (typeof MATURITY_SETTINGS)[number];

export const PROFILE_RANK: Record<MaturityProfile, number> = { bootstrap: 0, growth: 1, established: 2 };

// One measured fact and what it contributed to the score. `max` is the most the dimension can ever add, so a reader can see how
// much room a signal had and that no single signal can decide the result alone.
export type EvidenceItem = { dimension: Dimension; detail: string; points: number; max: number };

export type Dimension = 'scale' | 'structure' | 'dependencies' | 'tests' | 'configuration' | 'interfaces';

// Everything the classifier looks at. It is computed from the index and the import graph only, so the same workspace always
// produces the same signals. Repository age and commit history are deliberately absent.
export type MaturitySignals = {
  sourceFiles: number;
  sourceLines: number;
  testFiles: number;
  languages: string[];
  // Directories (after removing src/ and a monorepo package prefix) that hold source files, and how many hold at least two.
  modules: number;
  modulesWithSeveralFiles: number;
  maxDepth: number;
  // Resolved import links between source files, and the part of them that crosses a module boundary.
  edges: number;
  crossModuleEdges: number;
  // Files imported by at least three others, and how many modules those importers span.
  sharedModules: number;
  // The dependency graph between modules: how many modules depend on another, and whether that graph has no cycle.
  moduleDependencies: number;
  moduleGraphAcyclic: boolean;
  // Directory names recognised as layers (routes, services, models, utils and similar), and index files that re-export.
  layerDirectories: string[];
  barrels: number;
  manifests: number;
  tsconfigs: number;
  // Files a package manifest exposes (main, module, types, exports, bin).
  publicEntries: number;
  workspace: boolean;
  // Names of repository-level files that show tooling (CI, lint config, lockfile, test runner config, monorepo tool).
  markers: string[];
  // How much of the repository the signals describe.
  indexedFiles: number;
  eligibleFiles: number;
  complete: boolean;
  parseIssues: number;
  foreignExtensions: string[];
  unsupportedImports: number;
};

export type Gate = { name: string; passed: boolean; detail: string };

export type MaturityAssessment = {
  profile: MaturityProfile;
  confidence: Confidence;
  // 0 to 100. See classify.ts for how each dimension adds to it.
  score: number;
  // The score at which growth and established begin.
  bands: { growthFrom: number; establishedFrom: number };
  // Set when the score is close to a boundary: the neighbouring profile that could also fit.
  alternative?: MaturityProfile;
  evidence: EvidenceItem[];
  // Gates are conditions a profile needs beyond its score (an established profile needs visible boundaries, not just size).
  gates: Gate[];
  reasons: string[];
  limitations: string[];
  signals: MaturitySignals;
};

export type MaturityMode = 'auto' | 'override';

// The profile in force for an analysis, and how it was chosen.
export type ActiveMaturity = {
  profile: MaturityProfile;
  mode: MaturityMode;
  // What .guardianrc says (maturity.profile).
  configured: MaturitySetting;
  // Always computed, so an override still shows what automatic classification would have said.
  assessment: MaturityAssessment;
  explanation: string[];
  warnings: string[];
};

export const isMaturityProfile = (value: unknown): value is MaturityProfile => typeof value === 'string' && (MATURITY_PROFILES as readonly string[]).includes(value);
