import type { Project } from '../ast/indexer.js';
import type { MatchStatus } from '../prompt/relevance.js';
import type { TokenAccount } from './account.js';
import type { DuplicateGroup } from './compress.js';
import type { DependencyOmissions, UnresolvedRef } from './deps.js';

// The structured result of context preparation. The shape is versioned: fields are only added, never renamed or repurposed,
// within a schema version. The MCP tools publish this as their outputSchema.

export const CONTEXT_SCHEMA_VERSION = 1;

export type SelectedSymbolInfo = {
  name: string;
  file: string;
  line: number;
  signature: string;
  exported: boolean;
  strength: 'strong' | 'weak';
  matchedIn: ('name' | 'signature' | 'description')[];
  score: number;
  // Why it was selected: lexical reasons first, then the project signals (usage, architecture, location).
  reasons: string[];
  doc?: string;
  // Safety, security and business rules from its doc comment, verbatim.
  rules: string[];
  callerCount: number;
  callers: { file: string; symbols: string[] }[];
  // Other places that hold the same code and were therefore not listed separately.
  duplicates: { file: string; name: string; line: number; match: 'identical-body' | 'same-name-same-structure' }[];
};

export type DependencyInfo = {
  kind: 'type' | 'helper';
  name: string;
  file: string;
  line: number;
  signature: string;
  exported: boolean;
  requiredBy: string;
  reason: string;
  depth: number;
  doc?: string;
  rules: string[];
};

export type IndexCoverage = {
  complete: boolean;
  indexedFiles: number;
  eligibleFiles: number;
  unindexedFiles: number;
  stoppedBecause?: string;
  filesWithParseProblems: number;
};

export type CompressionReport = {
  duplicatesSuppressed: DuplicateGroup[];
  repeatedRepresentationsRemoved: number;
  barrelModulesCollapsed: number;
  exportsTrimmedToNames: number;
  // Doc comments of symbols that are not part of the selection and so are not shown. Rules are never counted here.
  docCommentsNotShown: number;
  rulesShown: number;
  // Rules whose symbol was left out by the budget (the symbol is listed under omissions).
  rulesNotShownBecauseSymbolOmitted: number;
  // Always 0: compression only changes the text prepared for the assistant.
  sourceFilesModified: 0;
};

export type OmissionReport = {
  filesOmittedForBudget: number;
  filePaths: string[];
  exportsCutFromListedFiles: number;
  candidatesNotShown: number;
  dependencies: DependencyOmissions;
  unresolvedReferences: UnresolvedRef[];
};

export type ContextReport = {
  schemaVersion: typeof CONTEXT_SCHEMA_VERSION;
  query: string | null;
  status: MatchStatus | 'no-query';
  confident: boolean;
  selected: SelectedSymbolInfo[];
  dependencies: DependencyInfo[];
  callers: { of: string; file: string; symbols: string[] }[];
  files: { inScope: number; listedWithSignatures: number; listedAsNames: number; omitted: number };
  omissions: OmissionReport;
  compression: CompressionReport;
  tokens: TokenAccount;
  index: IndexCoverage;
  redactions: number;
  warnings: string[];
};

export const emptyDependencyOmissions = (): DependencyOmissions => ({ overBudget: 0, depthLimit: 0, perRootCap: 0, alreadyIncluded: 0, callers: 0 });

// Partial indexing is reported, never hidden: a result built from a partial index says so.
export function indexCoverage(project: Pick<Project, 'files' | 'eligible' | 'unindexed' | 'stopped' | 'complete' | 'parseIssues'>): IndexCoverage {
  return {
    complete: project.complete,
    indexedFiles: project.files.length,
    eligibleFiles: project.eligible,
    unindexedFiles: project.unindexed,
    ...(project.stopped ? { stoppedBecause: project.stopped } : {}),
    filesWithParseProblems: project.parseIssues.length,
  };
}

export function coverageWarnings(project: Pick<Project, 'complete' | 'unindexed' | 'stopped' | 'eligible' | 'files' | 'parseIssues'>): string[] {
  const warnings: string[] = [];
  if (!project.complete) {
    warnings.push(
      `The index is partial (${project.files.length} of ${project.eligible} eligible files indexed${project.stopped ? `; stopped: ${project.stopped}` : ''}). A symbol that is not listed may exist in a file that was not read.`,
    );
  }
  if (project.parseIssues.length > 0) warnings.push(`${project.parseIssues.length} indexed file(s) had syntax problems; their signatures may be incomplete.`);
  return warnings;
}
