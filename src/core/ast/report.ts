import { describeHealth } from './health.js';
import type { Project } from './indexer.js';
import type { Finding, Rule } from './analysis.js';
import { safe } from '../../utils/text.js';
import { promptText, REPOSITORY_DATA_NOTICE } from '../prompt/untrusted.js';
import type { SkipReason, Validation } from '../validation/delta.js';

// How repository-derived text is written. The CLI keeps `safe` (controls and hidden characters become '?'). An MCP caller passes
// `untrusted: true` and gets the shared prompt escapes of prompt/untrusted.ts instead: the same scrub, plus `<` written as `&lt;`,
// so a path or message from the scanned repository cannot open a tag or start a line of its own in text an assistant reads.
type Clean = (value: string) => string;
const cleaner = (untrusted?: boolean): Clean => (untrusted ? promptText : safe);

const TITLES: Record<Rule, string> = {
  'duplicate-body': 'Textually identical implementations',
  'similar-structure': 'Structurally similar implementations',
  'near-duplicate': 'Near-duplicate implementations (similar, not confirmed duplicates)',
  'repeated-logic': 'Repeated logic inside different functions (a shared block, not a confirmed duplicate)',
  'redundant-wrapper': 'Redundant wrappers (forward to another function and add nothing)',
  'compat-shim': 'Compatibility layers that only re-export (importers can go direct)',
  'duplicate-symbol': 'Same name defined in several files',
  'circular-dependency': 'Circular dependencies',
  'unresolved-import': 'Imports that could not be resolved',
  'orphan-file': 'Orphan files (nothing imports them)',
  'dead-export': 'Exports nobody imports',
  'unused-import': 'Unused imports',
  suppression: 'Suppressed type/lint checks',
  'premature-abstraction': 'Abstractions the project does not need yet',
  'module-fragmentation': 'Modules too small to stand alone',
  'layer-violation': 'Imports against the direction of the layers',
  'boundary-bypass': 'Imports that bypass a module or package boundary',
  'module-cycle': 'Circular dependencies between modules',
  'package-bypass': 'Direct use of a package the project already wraps',
  'shared-bypass': 'New code that bypasses an established shared module',
  'pattern-divergence': 'New files that diverge from the surrounding conventions',
  'public-api-change': 'Changes to exported signatures other code depends on',
};

const ORDER: Rule[] = [
  'duplicate-body',
  'similar-structure',
  'near-duplicate',
  'repeated-logic',
  'redundant-wrapper',
  'compat-shim',
  'duplicate-symbol',
  'circular-dependency',
  'suppression',
  'unresolved-import',
  'orphan-file',
  'dead-export',
  'unused-import',
  'layer-violation',
  'boundary-bypass',
  'module-cycle',
  'package-bypass',
  'shared-bypass',
  'public-api-change',
  'pattern-divergence',
  'premature-abstraction',
  'module-fragmentation',
];

export function renderFindings(findings: Finding[], perRule = 15, explain = false, untrusted = false): string {
  if (findings.length === 0) return 'No issues found.';
  const clean = cleaner(untrusted);

  const sections: string[] = [];
  for (const rule of ORDER) {
    const group = findings.filter((f) => f.rule === rule);
    if (group.length === 0) continue;
    const lines = group.slice(0, perRule).map((f) => {
      const where = f.line ? `${clean(f.file)}:${f.line}` : clean(f.file);
      const label = f.classification ? `${f.severity}, ${f.confidence} confidence, ${untrusted ? clean(f.classification) : f.classification}` : `${f.severity}, ${f.confidence} confidence`;
      const head = `- [${label}] ${where}  ${clean(f.message)}`;
      if (!explain) return head;
      const why = f.evidence.map((e) => `    · ${clean(e)}`).join('\n');
      return `${head}\n${why}\n    → ${clean(f.remediation)}`;
    });
    if (group.length > perRule) lines.push(`- … and ${group.length - perRule} more`);
    sections.push(`## ${TITLES[rule]} (${group.length})\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}

export const STOP_TEXT: Record<NonNullable<Project['stopped']>, string> = {
  'entry-limit': 'file discovery stopped at maxDiscoveryEntries, so part of the workspace was never listed',
  'time-limit': 'file discovery stopped at maxDiscoveryMs, so part of the workspace was never listed',
  'memory-limit': 'file discovery stopped at its memory budget (maxDiscoveryMemoryMb), so part of the workspace was never listed',
  'index-time-limit': 'indexing stopped at maxIndexMs before every file was processed (files already processed are cached: run again to continue)',
};

type Coverage = Pick<Project, 'files' | 'eligible' | 'truncated' | 'skipped' | 'complete'> & Partial<Pick<Project, 'configProblems' | 'parseIssues' | 'stopped' | 'unindexed'>>;

export function describeCoverage(project: Coverage, maxFiles: number, options: { untrusted?: boolean } = {}): string {
  const clean = cleaner(options.untrusted);
  if (project.complete) return `Analysis is complete: all ${project.files.length} eligible files were indexed.`;

  const reasons: string[] = [];
  if (project.stopped) {
    const left = project.unindexed ?? 0;
    reasons.push(`${STOP_TEXT[project.stopped]}${left > 0 ? ` (${left} discovered file(s) not processed)` : ''}; raise the limit in .guardianrc`);
  }
  if (project.truncated) reasons.push(`only the first ${maxFiles} of ${project.eligible} eligible files (sorted by path) were indexed, raise maxFiles in .guardianrc`);
  if (project.skipped.length > 0) {
    const sample = project.skipped.slice(0, 3).map((s) => `${clean(s.path)} (${s.reason})`).join(', ');
    reasons.push(`${project.skipped.length} file(s) were skipped: ${sample}${project.skipped.length > 3 ? ', …' : ''}`);
  }
  const allIssues = project.parseIssues ?? [];
  const unanalysed = allIssues.filter((i) => i.limit);
  if (unanalysed.length > 0) {
    const sample = unanalysed.slice(0, 3).map((i) => `${clean(i.path)} (${i.limit === 'depth' ? 'nested too deeply' : 'too many syntax nodes'})`).join(', ');
    reasons.push(`${unanalysed.length} file(s) exceeded the parser's size or nesting budget and were not analysed: ${sample}${unanalysed.length > 3 ? ', …' : ''}`);
  }
  const issues = allIssues.filter((i) => !i.limit);
  if (issues.length > 0) {
    const degraded = issues.filter((i) => i.status === 'degraded').length;
    const sample = issues.slice(0, 3).map((i) => `${clean(i.path)} (${describeHealth(i)})`).join('; ');
    reasons.push(`${issues.length} file(s) have syntax errors the parser had to repair${degraded > 0 ? `, ${degraded} of them at the top level or inside an import/export` : ''}: ${sample}${issues.length > 3 ? '; …' : ''}. Their valid symbols were kept, but the extraction may be incomplete`);
  }
  const configProblems = project.configProblems ?? [];
  if (configProblems.length > 0) {
    const sample = configProblems.slice(0, 3).map(clean).join(', ');
    reasons.push(`configuration was unavailable (${sample}${configProblems.length > 3 ? ', …' : ''}), so path aliases, workspace packages, entry points or ignore rules may be missing or not applied`);
  }
  return `Analysis is PARTIAL: ${reasons.join('; ')}. Findings that depend on seeing every file are marked low confidence.`;
}

const countOf = (findings: Finding[]): number => findings.reduce((n, f) => n + f.count, 0);

const SKIP_TEXT: Record<SkipReason, string> = {
  'over-limit': 'over the comparison limit',
  'baseline-unreadable': 'base version unreadable',
  'baseline-too-large': 'base version too large',
  'baseline-unparseable': 'base version could not be parsed',
};

function partialNotice(v: Validation, clean: Clean): string {
  const lines = ['PARTIAL VALIDATION: the baseline could not be rebuilt completely, so what follows is provisional, not a definitive list of introduced or fixed problems.'];
  for (const reason of v.partialReasons) lines.push(`- ${clean(reason)}`);
  const c = v.coverage;
  if (c) {
    lines.push(`- Compared ${c.evaluated.length} of ${c.relevantChanges} changed source file(s) (limit ${c.limit}).`);
    if (c.skipped.length > 0) {
      const sample = c.skipped.slice(0, 5).map((s) => `${clean(s.path)} (${SKIP_TEXT[s.reason]})`).join(', ');
      lines.push(`- Not compared (${c.skipped.length}): ${sample}${c.skipped.length > 5 ? ', …' : ''}`);
    }
  }
  return lines.join('\n');
}

function downgradeNotice(v: Validation, clean: Clean): string {
  const lines = ['CONFIGURATION WEAKENED: this change lowers what the checks look for, so findings that disappeared are not necessarily fixes.'];
  for (const d of v.configDowngrades) lines.push(`- ${clean(d.detail)}`);
  if (v.suppressedByPolicy.length > 0) {
    const sample = v.suppressedByPolicy.slice(0, 5).map((f) => `${f.rule} in ${clean(f.file)}`).join(', ');
    lines.push(`- ${v.suppressedByPolicy.length} finding(s) reported at the base commit are no longer reported only because of this, and are not counted as fixed: ${sample}${v.suppressedByPolicy.length > 5 ? ', …' : ''}`);
  }
  return lines.join('\n');
}

export function renderValidation(v: Validation, options: { includeExisting?: boolean; scopes?: string[]; untrusted?: boolean } = {}): string {
  const scopes = options.scopes ?? [];
  const untrusted = options.untrusted === true;
  const clean = cleaner(untrusted);
  // Only an MCP caller (untrusted) cleans these; the CLI prints them as before.
  const plain = (value: string): string => (untrusted ? clean(value) : value);
  const inScope = <T extends Finding>(list: T[]): T[] =>
    scopes.length === 0 ? list : list.filter((f) => scopes.some((s) => f.file === s || f.file.startsWith(`${s}/`)));
  const out: string[] = [];

  if (v.scope === 'workspace') {
    out.push(`Scope: whole workspace. Could not isolate your changes: ${plain(String(v.fallback))}.`);
    if (v.maturity) out.push(`Workspace maturity: ${v.maturity.profile} (${plain(v.maturity.note)}; ${v.maturity.confidence} confidence).`);
    out.push(renderFindings(inScope(v.introduced), 15, false, untrusted));
    if (untrusted) out.push(REPOSITORY_DATA_NOTICE);
    return out.join('\n\n');
  }

  const kinds = new Map<string, number>();
  for (const c of v.changes) kinds.set(c.status, (kinds.get(c.status) ?? 0) + 1);
  const summary = [...kinds].map(([status, n]) => `${n} ${status}`).join(', ') || 'no source files changed';
  out.push(`Scope: changes against ${clean(v.baseLabel ?? 'HEAD')}, ${summary}.`);
  if (v.maturity) out.push(`Workspace maturity: ${v.maturity.profile} (${plain(v.maturity.note)}; ${v.maturity.confidence} confidence).`);
  if (v.partial) out.push(partialNotice(v, clean));
  for (const note of v.analysisLimits ?? []) out.push(`Duplicate search is incomplete: ${clean(note)}.`);
  if (v.configDowngrades.length > 0) out.push(downgradeNotice(v, clean));
  for (const note of v.baselineNotes) out.push(`Note: ${clean(note)}`);

  const introduced = inScope(v.introduced);
  const direct = introduced.filter((f) => f.inChangedFile);
  const indirect = introduced.filter((f) => !f.inChangedFile);
  const heading = v.partial ? 'Possibly introduced by this change (provisional)' : 'Introduced by this change';

  out.push(introduced.length === 0 ? `## ${heading} (0)\n${v.partial ? 'None found in the part that could be compared.' : 'No new problems.'}` : `## ${heading} (${introduced.length})\n${renderFindings(direct.length > 0 ? direct : introduced, 15, true, untrusted)}`);
  if (direct.length > 0 && indirect.length > 0) {
    out.push(`## Caused in files you did not edit (${indirect.length})\n${renderFindings(indirect, 15, true, untrusted)}`);
  }
  if (v.fixed.length > 0) out.push(v.partial ? `Possibly fixed by this change (provisional): ${v.fixed.length} finding(s).` : `Fixed by this change: ${v.fixed.length} finding(s).`);

  const existing = inScope(v.existing);
  if (options.includeExisting) out.push(`## Pre-existing (${existing.length})\n${renderFindings(existing, 15, false, untrusted)}`);
  else if (existing.length > 0) out.push(`Pre-existing findings not shown: ${existing.length} (${countOf(existing)} occurrences). Pass include_existing to list them.`);
  if (untrusted) out.push(REPOSITORY_DATA_NOTICE);
  return out.join('\n\n');
}
