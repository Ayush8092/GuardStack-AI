import { isTest } from '../ast/analysis.js';
import type { MaturityConfig } from '../../utils/config.js';
import { layeringFor } from './layers.js';
import { promptText } from '../prompt/untrusted.js';
import { dirOf, moduleKey } from './modules.js';
import type { WorkspaceView } from './resolve.js';
import type { ActiveMaturity, MaturityProfile } from './types.js';

// What the active profile asks of new code, as short imperative lines. They are the same text in `guardian optimize`, optimize_prompt
// and get_codebase_context, so the profile influences all of them alike. Everything stated about the repository (layers, barrels,
// shared modules) is read from the index; nothing is added when the index shows nothing.

export const PROFILE_GUIDANCE: Record<MaturityProfile, string[]> = {
  bootstrap: [
    'Keep the structure simple: one folder per responsibility, small files, no premature abstraction.',
    'Do not add factories, service layers, base classes or interfaces until a second concrete use exists.',
    'Prefer the standard library and existing dependencies; add a package only when it clearly pays for itself.',
    'Add basic tests for new behaviour and keep clear boundaries between the parts of the program.',
  ],
  growth: [
    'Reuse the existing utilities and modules listed above before writing new ones; do not copy business logic into a second module.',
    'Follow the structure that is emerging: put new code in the module it belongs to and keep naming and layout consistent.',
    'Split a module only when it is reused or has grown hard to read; do not create many tiny single-use files.',
    'Avoid new dependency cycles between modules and keep imports running in one direction.',
  ],
  established: [
    'Preserve the existing architecture and conventions; do not introduce a new pattern next to an established one.',
    'Reuse the established shared modules and import across modules only through their public entry points.',
    'Keep exported signatures of existing modules compatible; if one must change, update every importer in the same change.',
    'Do not add imports that cross a layer or package boundary, create a dependency cycle, or bypass a module that already wraps a dependency.',
  ],
};

export type Architecture = { lines: string[] };

// `untrusted` is for MCP callers: layer names (from .guardianrc), barrel directories and shared-module paths come from the repository,
// so they are written through the shared prompt escapes. The CLI passes nothing and prints them as before.
export type GuidanceOptions = { untrusted?: boolean };

// Facts about the existing structure that the profile asks the change to respect.
export function architectureNotes(view: WorkspaceView, profile: MaturityProfile, config: Pick<MaturityConfig, 'layers'>, options: GuidanceOptions = {}): string[] {
  if (profile === 'bootstrap') return [];
  const text = (value: string): string => (options.untrusted ? promptText(value) : value);
  const notes: string[] = [];
  const source = view.files.filter((f) => !isTest(f.path));
  const layering = layeringFor(config, source.map((f) => f.path));
  if (layering.source !== 'none') {
    notes.push(`Layers (${layering.source === 'configured' ? 'set in .guardianrc' : 'inferred from directory names'}), highest first: ${layering.layers.map((l) => text(l.name)).join(' → ')}. Import only from the same layer or a lower one.`);
  }
  const barrels = source.filter((f) => /^(?:index|__init__)\.[a-z]+$/.test(f.path.split('/').pop() ?? '') && f.reexports.length > 0 && dirOf(f.path) !== '').map((f) => dirOf(f.path)).sort();
  if (barrels.length > 0) notes.push(`These directories expose a public entry point (an index file that re-exports): ${barrels.slice(0, 5).map(text).join(', ')}${barrels.length > 5 ? ', …' : ''}. Import from the entry point, not from files inside.`);
  const importers = new Map<string, Set<string>>();
  for (const l of view.analysis.graph.links) if (!isTest(l.source) && !isTest(l.target)) importers.set(l.target, (importers.get(l.target) ?? new Set()).add(l.source));
  const shared = [...importers].filter(([, who]) => new Set([...who].map(moduleKey)).size >= 2).sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1)).slice(0, 5);
  if (shared.length > 0) notes.push(`Shared modules used across modules: ${shared.map(([f, who]) => `${text(f)} (${who.size} importers)`).join(', ')}. Reuse them instead of writing parallel versions.`);
  return notes;
}

export function guidanceLines(active: ActiveMaturity, view?: WorkspaceView, config?: Pick<MaturityConfig, 'layers'>, options: GuidanceOptions = {}): string[] {
  const head = `Workspace maturity is ${active.profile} (${active.mode === 'override' ? 'set in .guardianrc' : `detected, ${active.assessment.confidence} confidence`}).`;
  return [head, ...PROFILE_GUIDANCE[active.profile], ...(view && config ? architectureNotes(view, active.profile, config, options) : [])];
}

// A short structured form for tool results.
export function maturityData(active: ActiveMaturity): { profile: MaturityProfile; mode: 'auto' | 'override'; confidence: 'high' | 'medium' | 'low'; detected: MaturityProfile; score: number; reasons: string[]; limitations: string[]; warnings: string[] } {
  return { profile: active.profile, mode: active.mode, confidence: active.assessment.confidence, detected: active.assessment.profile, score: active.assessment.score, reasons: active.explanation, limitations: active.assessment.limitations, warnings: active.warnings };
}
