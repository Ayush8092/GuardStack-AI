import { REMEDIATION, type Confidence, type Method, type Rule, type Severity } from '../ast/rules.js';
import type { Finding } from '../ast/analysis.js';

export type Draft = {
  rule: Rule;
  severity: Severity;
  confidence: Confidence;
  method: Method;
  file: string;
  line?: number;
  message: string;
  key: string;
  evidence: string[];
  count?: number;
  remediation?: string;
};

export function finding(draft: Draft): Finding {
  const { count, remediation, line, ...rest } = draft;
  return { ...rest, ...(line !== undefined ? { line } : {}), count: count ?? 1, remediation: remediation ?? REMEDIATION[draft.rule] };
}

const STEP: Record<Confidence, Confidence> = { high: 'medium', medium: 'low', low: 'low' };
export const lower = (confidence: Confidence): Confidence => STEP[confidence];

export const sample = (items: readonly string[], max = 3): string => `${items.slice(0, max).join(', ')}${items.length > max ? `, and ${items.length - max} more` : ''}`;
