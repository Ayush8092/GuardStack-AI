import { safe } from '../../utils/text.js';
import type { ActiveMaturity } from './types.js';

export function renderMaturity(active: ActiveMaturity, options: { evidence?: boolean } = {}): string {
  const a = active.assessment;
  const out: string[] = [];
  out.push(`Workspace maturity: ${active.profile.toUpperCase()} (${active.mode === 'override' ? 'set in .guardianrc' : 'detected automatically'})`);
  if (active.mode === 'override') out.push(`Automatic classification: ${a.profile} (${a.confidence} confidence, score ${a.score}/100)`);
  else out.push(`Confidence: ${a.confidence}; score ${a.score}/100 (growth from ${a.bands.growthFrom}, established from ${a.bands.establishedFrom})`);
  if (a.alternative) out.push(`Close to: ${a.alternative}`);
  out.push('', 'Why:');
  for (const line of active.mode === 'override' ? [...a.reasons] : a.reasons) out.push(`  - ${safe(line)}`);
  for (const w of active.warnings) out.push(`! ${safe(w)}`);
  if (options.evidence) {
    out.push('', 'Evidence (points added to the score):');
    for (const e of a.evidence) out.push(`  ${String(e.points).padStart(2)}/${String(e.max).padEnd(2)} ${e.dimension.padEnd(13)} ${safe(e.detail)}`);
    if (a.gates.length > 0) {
      out.push('', 'Conditions:');
      for (const g of a.gates) out.push(`  ${g.passed ? 'met    ' : 'not met'} ${safe(g.name)}: ${safe(g.detail)}`);
    }
  }
  out.push('', 'Limits of this classification:');
  for (const l of a.limitations) out.push(`  - ${safe(l)}`);
  return out.join('\n');
}
