import fs from 'node:fs';
import path from 'node:path';
import type { Confidence, Severity } from '../ast/rules.js';
import { readBlob, runGit } from '../git/git.js';
import { appendToRegularFile, createFileExclusive, regularFileIdentity } from '../security/safe-file.js';
import { configFileName, guardSchema, parseConfigText, type GuardPolicy } from '../../utils/config.js';
import { scrubRepositoryText } from '../../utils/text.js';
import type { Introduced, Validation } from './delta.js';

// The blocking policy shared by the pre-commit hook and CI. Both call `evaluateGuard` with the same inputs, so a commit is blocked
// locally exactly when the same change would be blocked in CI.

export type Tier = 'block' | 'warn' | 'ignore';
export type JudgedFinding = { finding: Introduced; tier: Tier; why: string };

export type GuardDecision = {
  blocked: boolean;
  // One sentence per cause. Empty when the commit is allowed.
  reasons: string[];
  judged: JudgedFinding[];
  notices: string[];
  policy: GuardPolicy;
  policySource: string;
};

const RANK: Record<Severity | Confidence, number> = { high: 2, medium: 1, low: 0 };
const meets = (value: Severity | Confidence, threshold: Severity | Confidence | 'never'): boolean => threshold !== 'never' && RANK[value] >= RANK[threshold];

export const defaultPolicy = (): GuardPolicy => guardSchema.parse({});

export function judgeFinding(f: Introduced, policy: GuardPolicy): { tier: Tier; why: string } {
  const pinned = policy.rules[f.rule];
  if (pinned) return { tier: pinned, why: `guard.rules["${f.rule}"] is "${pinned}"` };
  const { block, warn } = policy;
  if (meets(f.severity, block.severity) && meets(f.confidence, block.confidence)) {
    return { tier: 'block', why: `severity ${f.severity} meets guard.block.severity (${block.severity}) and confidence ${f.confidence} meets guard.block.confidence (${block.confidence})` };
  }
  if (meets(f.severity, warn.severity) && meets(f.confidence, warn.confidence)) {
    return { tier: 'warn', why: `severity ${f.severity} and confidence ${f.confidence} meet guard.warn (${warn.severity}, ${warn.confidence}) but not guard.block (${block.severity}, ${block.confidence})` };
  }
  return { tier: 'ignore', why: `below guard.warn (severity ${f.severity} vs ${warn.severity}, confidence ${f.confidence} vs ${warn.confidence})` };
}

// ---- Policy weakening ------------------------------------------------------------------------------------------------------------

const LENIENCE = {
  threshold: { low: 0, medium: 1, high: 2, never: 3 } as Record<string, number>,
  partial: { block: 0, warn: 1, ignore: 2 } as Record<string, number>,
  weakening: { block: 0, warn: 1 } as Record<string, number>,
  tier: { block: 0, warn: 1, ignore: 2 } as Record<string, number>,
};

// What the change does to the guard policy itself, as sentences. Empty when the new policy is as strict or stricter.
export function weakenedPolicy(before: GuardPolicy, after: GuardPolicy): string[] {
  const out: string[] = [];
  const check = (label: string, scale: Record<string, number>, was: string, now: string): void => {
    if ((scale[now] ?? 0) > (scale[was] ?? 0)) out.push(`${label} changed from "${was}" to "${now}"`);
  };
  check('guard.block.severity', LENIENCE.threshold, before.block.severity, after.block.severity);
  check('guard.block.confidence', LENIENCE.threshold, before.block.confidence, after.block.confidence);
  check('guard.warn.severity', LENIENCE.threshold, before.warn.severity, after.warn.severity);
  check('guard.warn.confidence', LENIENCE.threshold, before.warn.confidence, after.warn.confidence);
  check('guard.partial', LENIENCE.partial, before.partial, after.partial);
  check('guard.configWeakening', LENIENCE.weakening, before.configWeakening, after.configWeakening);
  for (const [rule, tier] of Object.entries(after.rules)) {
    const was = (before.rules as Record<string, string | undefined>)[rule];
    // A rule with no pin before could have blocked; any pin to a lower tier may stop it, so it counts.
    if (tier !== 'block' && (was === undefined || (LENIENCE.tier[tier] ?? 0) > (LENIENCE.tier[was] ?? 0))) out.push(`guard.rules["${rule}"] set to "${tier}"${was ? ` (was "${was}")` : ''}`);
  }
  for (const [rule, was] of Object.entries(before.rules)) {
    if (was === 'block' && (after.rules as Record<string, string | undefined>)[rule] === undefined) out.push(`guard.rules["${rule}"] no longer pinned to "block"`);
  }
  return out;
}

// The policy that existed BEFORE the change decides it. A commit that edits .guardianrc therefore cannot loosen the gate it is judged
// by; the new policy applies from the next commit, and loosening it is reported as a weakening of the validation.
export async function loadBasePolicy(gitRoot: string, baseSha: string | null | undefined, signal?: AbortSignal): Promise<{ policy: GuardPolicy; source: string }> {
  if (!baseSha) return { policy: defaultPolicy(), source: 'built-in defaults (there is no commit to read a policy from)' };
  const blob = await readBlob(gitRoot, baseSha, configFileName, 64 * 1024, signal);
  if (!blob.ok) return { policy: defaultPolicy(), source: `built-in defaults (${configFileName} is not readable at ${baseSha.slice(0, 7)})` };
  try {
    return { policy: parseConfigText(blob.data.toString('utf8')).guard, source: `${configFileName} at ${baseSha.slice(0, 7)}` };
  } catch {
    return { policy: defaultPolicy(), source: `built-in defaults (${configFileName} at ${baseSha.slice(0, 7)} is invalid)` };
  }
}

// ---- Decision --------------------------------------------------------------------------------------------------------------------

export function evaluateGuard(validation: Validation, policy: GuardPolicy, policySource: string, current?: GuardPolicy, baseline?: GuardPolicy): GuardDecision {
  if (current && baseline) {
    for (const detail of weakenedPolicy(baseline, current)) validation.configDowngrades.push({ kind: 'guard-policy-weakened', detail });
  }

  const judged: JudgedFinding[] = validation.introduced.map((finding) => ({ finding, ...judgeFinding(finding, policy) }));
  const reasons: string[] = [];
  const notices: string[] = [];

  const blocking = judged.filter((j) => j.tier === 'block');
  if (blocking.length > 0) reasons.push(`${blocking.length} new finding${blocking.length === 1 ? '' : 's'} at the block tier of the policy`);

  if (validation.partial) {
    const why = validation.partialReasons[0] ?? 'the comparison was incomplete';
    if (policy.partial === 'block') reasons.push(`the analysis is partial and guard.partial is "block": ${why}`);
    else if (policy.partial === 'warn') notices.push(`The analysis is partial, so the result is provisional: ${why}`);
  }

  if (validation.configDowngrades.length > 0) {
    const details = validation.configDowngrades.map((d) => d.detail).join('; ');
    if (policy.configWeakening === 'block') reasons.push(`this change weakens the validation and guard.configWeakening is "block": ${details}`);
    else notices.push(`This change weakens the validation: ${details}`);
  }
  return { blocked: reasons.length > 0, reasons, judged, notices, policy, policySource };
}

// ---- Bypass ----------------------------------------------------------------------------------------------------------------------

export const BYPASS_VARIABLE = 'GUARDIAN_BYPASS';
const OFF = new Set(['0', 'false', 'no', 'off']);

// The reason given for skipping the guard for this one commit, or undefined. An empty value or 0/false/no/off is not a bypass.
export function bypassReason(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[BYPASS_VARIABLE]?.trim();
  return value && !OFF.has(value.toLowerCase()) ? scrubRepositoryText(value).slice(0, 200) : undefined;
}

export const BYPASS_LOG = 'guardian-bypass.log';
// One line is a few hundred bytes at most, so this is thousands of bypasses. Past it the log refuses to grow (the bypass itself still
// proceeds and says it could not be recorded) rather than growing without limit inside the git directory.
export const MAX_BYPASS_LOG_BYTES = 1024 * 1024;

// Every bypass is written to a log inside the git directory (local, never committed), so skipping the guard is visible afterwards.
//
// The git directory is not assumed to hold only what GuardStack put there, so the log is never opened by a plain path write: it is
// created exclusively (mode 0600) when missing and appended to through a descriptor that was checked to be a regular file with a single
// link, not reached through a symbolic link, and still the file the path names (src/core/security/safe-file.ts). A symbolic link (also a
// dangling one), a hard link, a directory or another non-regular file at that name is refused: nothing is written through or over it,
// and the caller is told, so the commit is still allowed (the documented way out) with a visible warning that nothing was recorded.
export async function recordBypass(gitRoot: string, reason: string, now: Date = new Date()): Promise<{ file?: string; problem?: string }> {
  try {
    const gitDir = (await runGit(gitRoot, ['rev-parse', '--absolute-git-dir'])).trim();
    const head = (await runGit(gitRoot, ['rev-parse', '--short', 'HEAD']).catch(() => 'no-commits')).trim();
    const line = `${JSON.stringify({ at: now.toISOString(), head, reason })}\n`;
    createFileExclusive(gitDir, BYPASS_LOG, '', 0o600);
    appendToRegularFile(gitDir, BYPASS_LOG, MAX_BYPASS_LOG_BYTES, () => line);
    return { file: path.join(gitDir, BYPASS_LOG) };
  } catch (err) {
    return { problem: err instanceof Error ? err.message : String(err) };
  }
}

// `problem` is set when the log exists but is not a plain regular file (or is too large to read safely); its lines are then not counted.
// The check and the read are two steps, which is acceptable for a status display that writes nothing.
export async function readBypasses(gitRoot: string): Promise<{ file: string; count: number; problem?: string } | undefined> {
  let file: string;
  try {
    const gitDir = (await runGit(gitRoot, ['rev-parse', '--absolute-git-dir'])).trim();
    file = path.join(gitDir, BYPASS_LOG);
  } catch {
    return undefined;
  }
  try {
    if (regularFileIdentity(file) === null) return undefined;
    if (fs.statSync(file).size > MAX_BYPASS_LOG_BYTES * 2) return { file, count: 0, problem: `${BYPASS_LOG} is too large to read safely` };
    return { file, count: fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length };
  } catch (err) {
    return { file, count: 0, problem: err instanceof Error ? err.message : String(err) };
  }
}

// ---- Rendering -------------------------------------------------------------------------------------------------------------------

const place = (f: Introduced): string => (f.line ? `${f.file}:${f.line}` : f.file);

function describe(j: JudgedFinding, marker: string): string[] {
  const f = j.finding;
  const lines = [
    `${marker} ${f.rule}  [severity ${f.severity} · confidence ${f.confidence} · ${f.inChangedFile ? 'NEW in this change' : 'NEW, caused by this change, reported in an unchanged file'}]`,
    `    ${place(f)}`,
    `    Why detected: ${f.message}`,
    ...f.evidence.slice(0, 3).map((e) => `      · ${e}`),
    `    Policy: ${j.tier === 'block' ? 'blocks because ' : j.tier === 'warn' ? 'warning only: ' : ''}${j.why}`,
    `    Fix: ${f.remediation}`,
  ];
  return lines;
}

export type RenderOptions = { verbose?: boolean; hook?: boolean; label: string; changes: number };

export function renderDecision(decision: GuardDecision, validation: Validation, options: RenderOptions): string {
  const { policy } = decision;
  const lines: string[] = [];
  lines.push(`GuardStack guard: ${options.label}, ${options.changes} source file change${options.changes === 1 ? '' : 's'} compared`);
  if (validation.maturity) lines.push(`Workspace maturity: ${validation.maturity.profile} (${validation.maturity.note}; ${validation.maturity.confidence} confidence)`);
  lines.push(`Policy (${decision.policySource}): block new findings with severity >= ${policy.block.severity} and confidence >= ${policy.block.confidence}; warn from ${policy.warn.severity}/${policy.warn.confidence}; partial analysis: ${policy.partial}; weakened validation: ${policy.configWeakening}`);
  lines.push('');

  const blocking = decision.judged.filter((j) => j.tier === 'block');
  const warnings = decision.judged.filter((j) => j.tier === 'warn');
  const ignored = decision.judged.filter((j) => j.tier === 'ignore');

  if (decision.blocked) {
    lines.push(`BLOCKED. ${decision.reasons.length === 1 ? 'Reason' : 'Reasons'}:`);
    for (const r of decision.reasons) lines.push(`  - ${r}`);
    lines.push('');
  } else {
    lines.push('PASSED. No new finding reaches the block tier.');
    lines.push('');
  }
  for (const j of blocking) lines.push(...describe(j, 'x'), '');
  if (warnings.length > 0) {
    lines.push(`Warnings (${warnings.length}, not blocking):`);
    for (const j of warnings) lines.push(...describe(j, '!'), '');
  }
  for (const n of decision.notices) lines.push(`! ${n}`);
  if (validation.configDowngrades.length > 0) {
    lines.push('Validation weakened by this change:');
    for (const d of validation.configDowngrades) lines.push(`  - ${d.detail}`);
  }
  for (const note of validation.analysisLimits ?? []) lines.push(`! Duplicate search is incomplete: ${note}.`);
  if (validation.partial) {
    lines.push('Why the analysis is partial:');
    for (const r of validation.partialReasons.slice(0, 5)) lines.push(`  - ${r}`);
  }
  if (options.verbose && ignored.length > 0) {
    lines.push(`Ignored by policy (${ignored.length}):`);
    for (const j of ignored) lines.push(...describe(j, '.'), '');
  }
  const facts = [`${validation.existing.length} existing finding${validation.existing.length === 1 ? '' : 's'} not counted (not introduced by this change)`, `${validation.fixed.length} fixed by this change`];
  if (!options.verbose && ignored.length > 0) facts.push(`${ignored.length} new finding${ignored.length === 1 ? '' : 's'} ignored by policy (--verbose lists them)`);
  lines.push(facts.join('; ') + '.');
  lines.push(`Validation: ${validation.partial ? 'PARTIAL (provisional)' : 'COMPLETE'}.`);
  if (decision.blocked && options.hook) {
    lines.push('');
    lines.push(`To commit anyway, on purpose and for this commit only:  ${BYPASS_VARIABLE}="<reason>" git commit ...`);
    lines.push('The reason is recorded in .git/guardian-bypass.log and the next commit is checked normally. (git commit --no-verify skips every hook and records nothing.)');
  }
  return lines.join('\n');
}
