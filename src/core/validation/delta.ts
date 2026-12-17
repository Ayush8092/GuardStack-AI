import type { Ctx } from '../../context.js';
import { analyze, analyzeProject, type Analysis, type Finding } from '../ast/analysis.js';
import { languageOf, type Project } from '../ast/indexer.js';
import { loadLanguages, parseFile } from '../ast/parser.js';
import type { FileInfo } from '../ast/types.js';
import { createPacer } from '../../utils/pace.js';
import { collectChanges, collectStagedChanges, detectRepo, readBlob, type Change } from '../git/git.js';
import { compareText } from '../../utils/text.js';
import { TSCONFIG_NAME } from '../ast/tsconfig.js';
import { configFileName, effectiveLimit } from '../../utils/config.js';
import { reconstructBaseline, type BaselineRules } from './baseline.js';
import { compareMaturity, runMaturity, summarize, type MaturitySummary } from '../maturity/assess.js';
import { viewOfProject, type WorkspaceView } from '../maturity/resolve.js';
import { assessPolicy, excludedFiles, loweredSeverities, type ConfigDowngrade } from './policy.js';

export type { ConfigDowngrade } from './policy.js';

export type Introduced = Finding & { inChangedFile: boolean };

export type SkipReason = 'over-limit' | 'baseline-unreadable' | 'baseline-too-large' | 'baseline-unparseable';
export type SkippedFile = { path: string; reason: SkipReason };

// What the comparison actually looked at. Anything in `skipped` makes the result provisional.
export type ValidationCoverage = {
  relevantChanges: number;
  evaluated: string[];
  skipped: SkippedFile[];
  limit: number;
};

export type Validation = {
  scope: 'changes' | 'workspace';
  // The commit the changes were compared against (null: no commits yet). Set for scope 'changes'.
  baseSha?: string | null;
  // Set when the tool could not isolate changes and fell back to the whole workspace.
  fallback?: string;
  baseLabel?: string;
  changes: Change[];
  introduced: Introduced[];
  // Fixed by the code: gone with no weakening of the project's own configuration to explain it.
  fixed: Finding[];
  existing: Finding[];
  // Ways this change weakened the analysis itself (rules turned off or lowered, ignore patterns, exceptions, entry points,
  // files no longer analysed), found by comparing the configuration at the base commit with the working tree.
  configDowngrades: ConfigDowngrade[];
  // Findings that were there at the base and are gone only because of a downgrade above. They are NOT fixed.
  suppressedByPolicy: Finding[];
  // True when the baseline could not be rebuilt completely. Introduced and fixed are then provisional.
  partial: boolean;
  partialReasons: string[];
  coverage?: ValidationCoverage;
  baselineNotes: string[];
  // Limits that cut the duplicate search short in the analysis of the changed tree (for example a long function that repeated-logic only
  // partly read). They do not make the validation partial, but a clean result must not be read as complete coverage of them.
  analysisLimits?: string[];
  // Present when the maturity analysis ran: the profile that governed this check.
  maturity?: MaturitySummary;
};

export const MAX_CHANGED_FILES = 400;

const FALLBACKS = {
  'git-not-found': 'git is not installed or not on PATH',
  'not-a-repository': 'this workspace is not a git repository',
} as const;

function countMap(findings: Finding[]): Map<string, Finding> {
  return new Map(findings.map((f) => [f.key, f]));
}

// A repeated-logic finding is reported at its first location by path, but it is as much the change's as the second one: it counts as
// being in a changed file when any block it names is in one.
const touchesChange = (f: Finding, changedFiles: Set<string>): boolean => changedFiles.has(f.file) || (f.duplicate?.detection === 'repeated' && f.duplicate.locations.some((l) => changedFiles.has(l.file)));

// Identity is the finding key, so line shifts caused by edits do not make old findings look new.
export function diffFindings(before: Finding[], after: Finding[], changedFiles: Set<string>): { introduced: Introduced[]; fixed: Finding[]; existing: Finding[] } {
  const was = countMap(before);
  const now = countMap(after);
  const introduced: Introduced[] = [];
  const existing: Finding[] = [];

  for (const finding of after) {
    const previous = was.get(finding.key);
    if (!previous) {
      introduced.push({ ...finding, inChangedFile: touchesChange(finding, changedFiles) });
    } else if (finding.count > previous.count) {
      const added = finding.count - previous.count;
      introduced.push({ ...finding, count: added, message: `${added} new (${previous.count} before): ${finding.message}`, inChangedFile: touchesChange(finding, changedFiles) });
    } else {
      existing.push(finding);
    }
  }

  const fixed = before.filter((f) => {
    const current = now.get(f.key);
    return !current || current.count < f.count;
  });
  return { introduced, fixed, existing };
}

type Baseline = {
  files: FileInfo[];
  known: string[];
  skipped: SkippedFile[];
  rules: BaselineRules | null;
  identify: (path: string) => string;
  notes: string[];
};

// Files that change how every other file is read: touching one invalidates the whole baseline, not just itself.
const isConfigFile = (p: string): boolean => TSCONFIG_NAME.test(p.split('/').pop() ?? '') || p === configFileName || p === '.gitignore' || ['package.json', 'pyproject.toml'].includes(p.split('/').pop() ?? '');

const basePathOf = (change: Change): string => (change.status === 'renamed' && change.oldPath ? change.oldPath : change.path);

// Rebuilds the project as it was at `sha`: the files tracked then, parsed from their content then, resolved with
// the tsconfig, ignore rules and path aliases that existed then. A renamed file comes back at its ORIGINAL path, so
// every import that pointed at it in the base still resolves, and its findings are matched to the new path by identity.
async function buildBaseline(ctx: Ctx, project: Project, evaluated: Change[], overflow: Change[], sha: string, limit: number, signal?: AbortSignal, gitRoot: string = ctx.root, external?: ReadonlyMap<string, string | null>): Promise<Baseline> {
  const pacer = createPacer({ signal });
  const maxBytes = effectiveLimit(ctx.config, 'maxFileKb') * 1024;
  const current = new Map(project.files.map((f) => [f.path, f]));
  const files = new Map<string, FileInfo>();
  const skipped: SkippedFile[] = overflow.map((c) => ({ path: c.path, reason: 'over-limit' }));
  const notes: string[] = [];
  const renames = new Map<string, string>();
  let reads = 0;

  const rules = await reconstructBaseline(ctx, sha, project, signal, gitRoot, external);
  if (rules) notes.push(...rules.notes);
  else notes.push('The file list and configuration at the base commit could not be read; they were approximated from the working tree.');

  const restore = async (rel: string): Promise<void> => {
    const lang = languageOf(rel);
    if (!lang) return;
    // Cancellation and the event loop: one file per tick, so a long baseline neither ignores a cancel nor blocks other requests.
    await pacer.tick();
    reads++;
    const blob = await readBlob(gitRoot, sha, rel, maxBytes, signal);
    if (!blob.ok) {
      skipped.push({ path: rel, reason: blob.reason === 'too-large' ? 'baseline-too-large' : 'baseline-unreadable' });
      return;
    }
    if (blob.data.length === 0) return;
    await loadLanguages([lang]);
    const info = parseFile(rel, lang, blob.data.toString('utf8').replace(/^\uFEFF/, ''));
    if (info) files.set(rel, info);
    else skipped.push({ path: rel, reason: 'baseline-unparseable' });
  };

  const evaluatedByBase = new Map<string, Change>();
  for (const change of evaluated) {
    if (change.status === 'added') continue;
    evaluatedByBase.set(basePathOf(change), change);
    if (change.status === 'renamed' && change.oldPath) renames.set(change.oldPath, change.path);
  }
  const overflowByBase = new Set(overflow.filter((c) => c.status !== 'added').map(basePathOf));

  if (rules) {
    for (const rel of rules.paths) {
      if (evaluatedByBase.has(rel)) {
        await restore(rel);
        continue;
      }
      const existing = current.get(rel);
      if (existing) {
        files.set(rel, existing);
      } else if (overflowByBase.has(rel) || reads >= limit) {
        // Tracked at the base but absent from today's index, and no budget left to read it back.
        if (!overflowByBase.has(rel)) skipped.push({ path: rel, reason: 'over-limit' });
      } else {
        await restore(rel);
      }
    }
  } else {
    for (const f of project.files) files.set(f.path, f);
    for (const change of evaluated) {
      if (change.status === 'added') files.delete(change.path);
      else if (change.status === 'renamed' && change.oldPath) {
        files.delete(change.path);
        await restore(change.oldPath);
      } else {
        files.delete(change.path);
        await restore(change.path);
      }
    }
  }

  const known = rules
    ? rules.paths
    : [...new Set([...project.knownPaths.filter((p) => !evaluated.some((c) => c.status !== 'deleted' && c.path === p && (c.status === 'added' || c.status === 'renamed'))), ...evaluated.map(basePathOf).filter((p) => files.has(p))])].sort(compareText);

  return {
    files: [...files.values()].sort((a, b) => compareText(a.path, b.path)),
    known,
    skipped: skipped.sort((a, b) => compareText(a.path, b.path) || compareText(a.reason, b.reason)),
    rules,
    identify: (p) => renames.get(p) ?? p,
    notes,
  };
}

// `staged` compares the index with HEAD instead of the working tree with a base. It is used with `gitRoot`, the real repository, because
// ctx.root is then a snapshot of the index (see staged.ts) and not a git working tree.
export type ValidateOptions = {
  base?: string;
  maxChangedFiles?: number;
  signal?: AbortSignal;
  staged?: boolean;
  gitRoot?: string;
  // Staged analysis only: the installed configuration files (reached through node_modules) the staged side read, by snapshot-relative path.
  externalConfig?: ReadonlyMap<string, string | null>;
  // Also apply the workspace maturity profile (profile-specific rules and architectural drift). Off by default so the library
  // function keeps its historical result; the CLI and the MCP tools turn it on.
  maturity?: boolean;
};

export async function validateChanges(ctx: Ctx, project: Project, current: Analysis, options: ValidateOptions = {}): Promise<Validation> {
  const limit = options.maxChangedFiles ?? MAX_CHANGED_FILES;
  const indexReasons = (): string[] => {
    if (project.complete) return [];
    const unavailable = project.configProblems.map((p) => `Configuration unavailable in the working tree: ${p}.`);
    const reasons = [...unavailable];
    if (project.stopped) reasons.push(`A resource limit stopped the scan (${project.stopped}), so the working tree was only partly indexed${project.unindexed > 0 ? ` (${project.unindexed} eligible file(s) were not processed)` : ''}; raise the matching limit in .guardianrc (maxDiscoveryEntries, maxDiscoveryMemoryMb, maxDiscoveryMs or maxIndexMs) or run again to continue from the cache.`);
    if (project.truncated) reasons.push(`Only the first ${project.files.length} of ${project.eligible} eligible files (sorted by path) were indexed; raise maxFiles in .guardianrc.`);
    if (project.skipped.length > 0) {
      const sample = project.skipped.slice(0, 3).map((s) => `${s.path} (${s.reason})`).join(', ');
      reasons.push(`${project.skipped.length} file(s) were skipped and not analysed: ${sample}${project.skipped.length > 3 ? ', ...' : ''}; raise maxFileKb or fix the file's readability.`);
    }
    if (project.parseIssues.length > 0) reasons.push(`${project.parseIssues.length} file(s) in the working tree have syntax errors, so their extraction may be incomplete.`);
    return reasons.length > 0 ? reasons : ['The working tree was only partly indexed (see the coverage notes).'];
  };

  const currentView = viewOfProject(project, current);
  // Without a base commit the workspace itself is classified; its findings are all reported as present.
  const solo = (): { findings: Finding[]; summary?: MaturitySummary } => {
    if (!options.maturity) return { findings: current.findings };
    const run = runMaturity(currentView, ctx.config);
    return { findings: run.analysis.findings, summary: { profile: run.active.profile, mode: run.active.mode, confidence: run.active.assessment.confidence, afterProfile: run.active.profile, note: run.active.mode === 'override' ? 'set in .guardianrc' : 'detected automatically' } };
  };

  const whole = (fallback: string): Validation => ({
    scope: 'workspace',
    fallback,
    changes: [],
    introduced: solo().findings.map((f) => ({ ...f, inChangedFile: false })),
    ...(options.maturity ? { maturity: solo().summary } : {}),
    fixed: [],
    existing: [],
    configDowngrades: [],
    suppressedByPolicy: [],
    partial: !project.complete,
    partialReasons: indexReasons(),
    baselineNotes: [],
    ...(current.limits.length > 0 ? { analysisLimits: current.limits } : {}),
  });

  const gitRoot = options.gitRoot ?? ctx.root;
  const repo = await detectRepo(gitRoot, options.signal);
  if (!repo.ok) return whole(`${FALLBACKS[repo.reason]}, so existing findings cannot be told apart from new ones`);

  const set = options.staged ? await collectStagedChanges(gitRoot, repo, options.signal) : await collectChanges(gitRoot, repo, options.base, options.signal);
  const relevant = set.changes.filter((c) => languageOf(c.path) || (c.oldPath && languageOf(c.oldPath)));
  const evaluated = relevant.slice(0, limit);
  const overflow = relevant.slice(limit);
  const changedFiles = new Set(evaluated.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])));

  const coverage = (skipped: SkippedFile[]): ValidationCoverage => ({
    relevantChanges: relevant.length,
    evaluated: evaluated.map((c) => c.path),
    skipped,
    limit,
  });

  const configTouched = set.changes.filter((c) => isConfigFile(c.path) || (c.oldPath !== undefined && isConfigFile(c.oldPath)));

  if (evaluated.length === 0 && configTouched.length === 0) {
    const quiet = solo();
    return { scope: 'changes', baseSha: set.baseSha, baseLabel: set.baseLabel, changes: [], introduced: [], fixed: [], existing: quiet.findings, configDowngrades: [], suppressedByPolicy: [], partial: !project.complete, partialReasons: indexReasons(), coverage: coverage([]), baselineNotes: [], ...(current.limits.length > 0 ? { analysisLimits: current.limits } : {}), ...(quiet.summary ? { maturity: quiet.summary } : {}) };
  }

  const base: Baseline = set.baseSha
    ? await buildBaseline(ctx, project, evaluated, overflow, set.baseSha, limit, options.signal, gitRoot, options.externalConfig)
    : { files: [], known: [], skipped: [], rules: null, identify: (p) => p, notes: [] };

  const before = analyze(base.files, {
    identify: base.identify,
    tsconfigs: base.rules?.tsconfigs ?? project.tsconfigs,
    packages: base.rules?.packages ?? project.packages,
    foreignExtensions: base.rules?.foreignExtensions ?? project.foreignExtensions,
    pythonRoots: base.rules?.config.pythonRoots ?? ctx.config.pythonRoots,
    known: base.known,
    complete: project.complete && base.skipped.length === 0 && (base.rules?.unreconstructable.length ?? 0) === 0,
    config: base.rules?.config ?? ctx.config,
  });

  // Maturity: the profile and settings of the base commit judge both sides, so the comparison is like for like.
  let beforeFindings = before.findings;
  let currentFindings = current.findings;
  let drift: Finding[] = [];
  let maturity: MaturitySummary | undefined;
  let loweredMaturity: string | undefined;
  if (options.maturity) {
    const baseView: WorkspaceView = {
      files: base.files,
      analysis: before,
      packages: base.rules?.packages ?? project.packages,
      tsconfigs: base.rules?.tsconfigs ?? project.tsconfigs,
      markers: base.rules?.markers ?? project.markers ?? [],
      index: { eligible: base.known.length, complete: project.complete && base.skipped.length === 0, parseIssues: base.files.filter((f) => f.parse).length, foreignExtensions: base.rules?.foreignExtensions ?? project.foreignExtensions },
    };
    const compared = compareMaturity({ before: baseView, after: currentView, baseConfig: base.rules?.config ?? ctx.config, config: ctx.config, identify: base.identify });
    beforeFindings = compared.beforeFindings;
    currentFindings = compared.afterFindings;
    drift = compared.drift;
    maturity = summarize(compared);
    loweredMaturity = compared.lowered;
  }

  const diff = diffFindings(beforeFindings, currentFindings, changedFiles);
  const { existing } = diff;
  const introduced: Introduced[] = [...diff.introduced, ...drift.map((f) => ({ ...f, inChangedFile: changedFiles.has(f.file) }))];

  // The base configuration is only known when it could be rebuilt; without it nothing can be said about a downgrade, and the
  // result is already marked partial below.
  const baseRules = base.rules;
  const policy = baseRules
    ? assessPolicy({
        before: baseRules.config,
        now: ctx.config,
        // A stopped scan has not seen every path, so an unseen file would look excluded.
        excluded: project.stopped ? undefined : excludedFiles(baseRules.paths, project.knownPaths, set.changes),
        fixed: diff.fixed,
        lowered: loweredSeverities(beforeFindings, currentFindings),
      })
    : { downgrades: [], suppressed: [], fixed: diff.fixed };
  const fixed = policy.fixed;
  if (loweredMaturity) policy.downgrades.push({ kind: 'maturity-lowered', detail: loweredMaturity });

  const reasons = indexReasons();
  if (overflow.length > 0) reasons.push(`${relevant.length} source files changed but only the first ${limit} were compared; the other ${overflow.length} were not restored from the base commit.`);
  const unreadable = base.skipped.filter((s) => s.reason !== 'over-limit');
  if (unreadable.length > 0) reasons.push(`${unreadable.length} file(s) could not be read back from the base commit.`);
  if (!base.rules && set.baseSha) reasons.push('The base commit file list could not be read.');
  for (const problem of base.rules?.unreconstructable ?? []) reasons.push(`Base configuration not reconstructed: ${problem}.`);

  return {
    scope: 'changes',
    baseSha: set.baseSha,
    baseLabel: set.baseLabel,
    changes: evaluated,
    introduced,
    fixed,
    existing,
    configDowngrades: policy.downgrades,
    suppressedByPolicy: policy.suppressed,
    partial: reasons.length > 0,
    partialReasons: reasons,
    coverage: coverage(base.skipped),
    baselineNotes: base.notes,
    ...(current.limits.length > 0 ? { analysisLimits: current.limits } : {}),
    ...(maturity ? { maturity } : {}),
  };
}

export async function validateProject(ctx: Ctx, project: Project, options: ValidateOptions = {}): Promise<{ analysis: Analysis; validation: Validation }> {
  const analysis = analyzeProject(project, ctx.config);
  return { analysis, validation: await validateChanges(ctx, project, analysis, options) };
}
