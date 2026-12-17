import { estimateTokens } from '../../utils/tokens.js';

// A transparent token account for one piece of prepared context. Every number is an ESTIMATE from a bytes-per-token heuristic
// (see utils/tokens.ts). None of it is a count from a model's tokenizer and none of it is what a provider billed.

export type TokenAccount = {
  estimate: true;
  method: 'bytes/4 heuristic';
  // No tokenizer is used, so no exact count is claimed.
  tokenizer: null;
  // The files that contributed to the output, read in full: what an assistant would otherwise open.
  originalTokens: number;
  // Every file in scope read in full (informational: it is the reading an assistant would face without any map).
  scopeTokens: number;
  // What GuardStack selected before compression: the final body plus everything the transforms removed from it.
  selectedTokens: number;
  // The body after compression.
  compressedTokens: number;
  // Removed by suppressing duplicate implementations, and repeated representations of the same symbol.
  duplicateTokensRemoved: number;
  // Removed by showing exports of unrelated files as names only.
  trimmedTokens: number;
  // Not included because of the budget (listing size of the files and exports that did not fit).
  omittedTokens: number;
  // Everything returned as text, including the report that explains the omissions.
  finalTokens: number;
  savedTokens: number;
  percentReduction: number;
  budgetTokens: number | null;
  // Compressed body as a share of the budget. Above 100 only when rules that must be kept do not fit.
  budgetUtilizationPercent: number | null;
  overBudget: boolean;
};

export type AccountInput = {
  originalTokens: number;
  scopeTokens: number;
  compressedTokens: number;
  duplicateTokensRemoved: number;
  trimmedTokens: number;
  omittedTokens: number;
  finalTokens: number;
  budgetTokens: number | null;
};

export function makeAccount(input: AccountInput): TokenAccount {
  const saved = Math.max(0, input.originalTokens - input.finalTokens);
  return {
    estimate: true,
    method: 'bytes/4 heuristic',
    tokenizer: null,
    originalTokens: input.originalTokens,
    scopeTokens: input.scopeTokens,
    selectedTokens: input.compressedTokens + input.duplicateTokensRemoved + input.trimmedTokens,
    compressedTokens: input.compressedTokens,
    duplicateTokensRemoved: input.duplicateTokensRemoved,
    trimmedTokens: input.trimmedTokens,
    omittedTokens: input.omittedTokens,
    finalTokens: input.finalTokens,
    savedTokens: saved,
    percentReduction: input.originalTokens > 0 ? Math.round((saved / input.originalTokens) * 100) : 0,
    budgetTokens: input.budgetTokens,
    budgetUtilizationPercent: input.budgetTokens && input.budgetTokens > 0 ? Math.round((input.compressedTokens / input.budgetTokens) * 100) : null,
    overBudget: input.budgetTokens !== null && input.compressedTokens > input.budgetTokens,
  };
}

// The final size is only known once the whole reply text exists.
export const withFinalText = (account: TokenAccount, replyText: string): TokenAccount =>
  makeAccount({
    originalTokens: account.originalTokens,
    scopeTokens: account.scopeTokens,
    compressedTokens: account.compressedTokens,
    duplicateTokensRemoved: account.duplicateTokensRemoved,
    trimmedTokens: account.trimmedTokens,
    omittedTokens: account.omittedTokens,
    finalTokens: estimateTokens(replyText),
    budgetTokens: account.budgetTokens,
  });

export const ESTIMATE_NOTICE = 'All token figures are estimates from a bytes-per-token heuristic, not tokenizer counts and not provider-reported usage.';

export function describeAccount(a: TokenAccount): string {
  const parts: string[] = [];
  if (a.originalTokens === 0) parts.push(`~${a.finalTokens} estimated tokens (no referenced files to compare against).`);
  else if (a.savedTokens === 0) parts.push(`~${a.finalTokens} estimated tokens, no saving compared with reading the referenced files in full (~${a.originalTokens}).`);
  else parts.push(`~${a.finalTokens} estimated tokens instead of ~${a.originalTokens} for reading the referenced files in full (${a.percentReduction}% fewer).`);
  const removed: string[] = [];
  if (a.duplicateTokensRemoved > 0) removed.push(`~${a.duplicateTokensRemoved} duplicate`);
  if (a.trimmedTokens > 0) removed.push(`~${a.trimmedTokens} trimmed to names`);
  if (a.omittedTokens > 0) removed.push(`~${a.omittedTokens} left out for the budget`);
  if (removed.length > 0) parts.push(`Not shown: ${removed.join(', ')} (estimated tokens).`);
  if (a.budgetTokens !== null && a.budgetUtilizationPercent !== null) {
    parts.push(`Budget use: ${a.budgetUtilizationPercent}% of ${a.budgetTokens}${a.overBudget ? ' (over: rules that must be kept did not fit)' : ''}.`);
  }
  parts.push('Estimated, not provider usage.');
  return parts.join(' ');
}
