import path from 'node:path';
import { compareText } from '../../utils/text.js';
import type { Analysis, Finding } from '../ast/analysis.js';
import type { Project } from '../ast/indexer.js';
import { CERTAINTY_RANK, type Certainty, type DeadItem, type GraphGroup } from './schema.js';
import { shortHash, unique } from './ids.js';

// Maps a finding to how far it can be trusted. "Nothing imports this" is a claim of absence: it is never 'confirmed', and it is
// 'unknown' when the scan could not see everything, because then the importer may simply be somewhere the scan did not look.
export function certaintyOfFinding(f: Finding, complete: boolean): Certainty {
  if (f.rule === 'circular-dependency') return 'confirmed';
  if (f.rule === 'orphan-file' || f.rule === 'dead-export') return f.classification === 'unreferenced' || !complete ? 'unknown' : f.confidence;
  if (f.rule === 'unresolved-import') return complete ? f.confidence : 'unknown';
  return f.confidence;
}

// The one way a certainty is ever lowered. 'unknown' means the scan could not assess the claim, so it is not a point on the scale
// below 'low': it stays 'unknown' whatever cap is applied, and it is never raised.
export function capCertainty(current: Certainty, cap: Certainty): Certainty {
  if (current === 'unknown' || cap === 'unknown') return 'unknown';
  return CERTAINTY_RANK[current] <= CERTAINTY_RANK[cap] ? current : cap;
}

const LEAD_NOTE = ' (the scan was incomplete, so this is a lead, not a result)';

const posixNormalize = (dir: string, prefix: string): string => path.posix.normalize(path.posix.join(dir || '.', prefix));

const tail = (key: string, skip: number): string => key.split('|').slice(skip).join('|');

export type DeadInput = {
  project: Project;
  analysis: Analysis;
  findings: readonly Finding[];
  findingId: (f: Finding) => string;
  moduleOf: (file: string) => string;
  isTest: (file: string) => boolean;
  groups: readonly GraphGroup[];
  moduleHasEntry: ReadonlySet<string>;
};

export type DeadResult = { items: DeadItem[]; notes: string[] };

// Phase 4 leads: everything the report may call "possibly unused", built from the existing findings plus two derived views (files that
// no entry point can reach, and modules with no dependency in or out). A derived view is only as good as the entry points it starts from.
export function deriveDead(input: DeadInput): DeadResult {
  const { project, analysis, findings, findingId } = input;
  const complete = project.complete;
  const items: DeadItem[] = [];
  const notes: string[] = [];

  const lead = (message: string, certainty: Certainty): string => (certainty === 'unknown' && !complete ? `${message}${LEAD_NOTE}` : message);
  const orphanCertainty = new Map<string, Certainty>();
  for (const f of findings) {
    const certainty = certaintyOfFinding(f, complete);
    if (f.rule === 'orphan-file') {
      orphanCertainty.set(f.file, certainty);
      items.push({ id: '', category: 'orphan-file', certainty, file: f.file, module: input.moduleOf(f.file), message: lead(f.message, certainty), evidence: f.evidence.slice(0, 8), findingId: findingId(f) });
    } else if (f.rule === 'dead-export') {
      items.push({ id: '', category: 'unused-export', certainty, file: f.file, ...(f.line !== undefined ? { line: f.line } : {}), symbol: tail(f.key, 2), module: input.moduleOf(f.file), message: lead(f.message, certainty), evidence: f.evidence.slice(0, 8), findingId: findingId(f) });
    } else if (f.rule === 'unresolved-import') {
      items.push({ id: '', category: 'unresolved-import', certainty, file: f.file, ...(f.line !== undefined ? { line: f.line } : {}), symbol: tail(f.key, 2), module: input.moduleOf(f.file), message: lead(f.message, certainty), evidence: f.evidence.slice(0, 8), findingId: findingId(f) });
    }
  }

  // Imports the resolver explicitly cannot judge (bundler aliases, unmapped built packages): not broken, and any file they point at
  // may look unused. They are listed so that nothing is silent, and they are never more than 'unknown'.
  for (const u of analysis.unsupported) {
    items.push({ id: '', category: 'unsupported-import', certainty: 'unknown', file: u.file, line: u.line, symbol: u.spec, module: input.moduleOf(u.file), message: `'${u.spec}' uses an alias or built package this tool cannot resolve`, evidence: [`${u.file}:${u.line} imports '${u.spec}'`, 'the import is not counted as broken, but a file it points at may look unused'] });
  }

  // ---- reachability: files that no entry point reaches through resolved imports.
  const test = input.isTest;
  const entries = analysis.entryFiles.filter((f) => !test(f));
  if (entries.length === 0) {
    notes.push('No entry point was recognised, so which files are reachable from one was not judged. Declare entry points in .guardianrc (entryPoints) to enable this view.');
  } else {
    const out = new Map<string, string[]>();
    for (const e of analysis.edges) {
      const list = out.get(e.source) ?? [];
      list.push(e.target);
      out.set(e.source, list);
    }
    const walk = (starts: readonly string[]): Set<string> => {
      const seen = new Set<string>(starts);
      const stack = [...starts];
      for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
        for (const next of out.get(node) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            stack.push(next);
          }
        }
      }
      return seen;
    };
    const fromEntries = walk(entries);
    const fromTests = walk(project.files.filter((f) => test(f.path)).map((f) => f.path));
    const orphans = new Set(analysis.graph.nodes.filter((n) => n.orphan).map((n) => n.id));

    // How trustworthy "unreachable" is for a file that something imports: only as much as the weakest orphan that leads to it. Orphans are
    // walked from the least certain to the most certain, and a file keeps the certainty of the first walk that reached it, so each file is
    // visited once per certainty level instead of once per orphan.
    const inherited = new Map<string, Certainty>();
    for (const [orphan, certainty] of [...orphanCertainty].sort((a, b) => CERTAINTY_RANK[a[1]] - CERTAINTY_RANK[b[1]] || compareText(a[0], b[0]))) {
      const stack = [orphan];
      for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
        if (inherited.has(node)) continue;
        inherited.set(node, certainty);
        stack.push(...(out.get(node) ?? []));
      }
    }
    const importersOf = new Map<string, Set<string>>();
    for (const e of analysis.edges) importersOf.set(e.target, (importersOf.get(e.target) ?? new Set()).add(e.source));
    const foreign = project.foreignExtensions.length > 0;
    const unsupported = analysis.unsupported.length;
    // A file under a directory whose code loads modules by a computed or prefixed path can be reached without an import statement.
    const loaders = project.files.filter((f) => f.dynamicLoads.length > 0);
    const loadedAtRunTime = (file: string): string | undefined => {
      for (const loader of loaders) {
        const dir = loader.path.includes('/') ? loader.path.slice(0, loader.path.lastIndexOf('/')) : '';
        for (const load of loader.dynamicLoads) {
          if (load.prefix) {
            if (load.prefix.startsWith('.') && file.startsWith(posixNormalize(dir, load.prefix))) return `${loader.path}:${load.line} loads modules from ${load.prefix} at run time`;
          } else if (dir ? file.startsWith(`${dir}/`) : !file.includes('/')) return `${loader.path}:${load.line} loads a computed ${load.kind} path, which could reach this file`;
        }
      }
      return undefined;
    };
    for (const f of project.files) {
      const p = f.path;
      if (fromEntries.has(p) || test(p) || orphans.has(p)) continue;
      const onlyTests = fromTests.has(p);
      // Start from what the scan can claim at all, then only ever lower it; 'unknown' (an incomplete scan) is never changed.
      const viaLoader = loadedAtRunTime(p);
      let certainty: Certainty = !complete ? 'unknown' : 'medium';
      if (foreign || unsupported > 0 || viaLoader) certainty = capCertainty(certainty, 'low');
      if (inherited.has(p)) certainty = capCertainty(certainty, inherited.get(p) as Certainty);
      if (onlyTests) certainty = capCertainty(certainty, 'low');
      const importerList = [...(importersOf.get(p) ?? [])].sort(compareText);
      items.push({
        id: '',
        category: 'unreachable-module',
        certainty,
        file: p,
        module: input.moduleOf(p),
        message: lead(onlyTests ? `${p} is reached only from test files, not from any entry point` : `${p} is imported, but no entry point reaches it`, certainty),
        evidence: [
          `not reachable from any of ${entries.length} entry point(s) through resolved imports`,
          ...(onlyTests ? ['it is reachable from test files, so it may be a test helper'] : []),
          `imported by ${importerList.slice(0, 4).join(', ')}${importerList.length > 4 ? `, and ${importerList.length - 4} more` : ''}${importerList.every((u) => !fromEntries.has(u)) ? ' (none of which an entry point reaches)' : ''}`,
          'a file loaded some other way (plugin discovery, a framework convention, a script run by hand) is not seen by this analysis',
          ...(viaLoader ? [viaLoader] : []),
          ...(unsupported > 0 ? [`${unsupported} import(s) use an alias or built package this tool cannot resolve, so the file may be reached through one`] : []),
          ...(foreign ? [`the workspace has ${project.foreignExtensions.join(', ')} files, which are not analysed and may import it`] : []),
          ...(!complete ? ['the scan did not see every file, so an importer or an entry point may be missing'] : []),
        ],
      });
    }
  }

  // ---- modules with no dependency in or out, in a workspace that has other modules.
  const sources = input.groups.filter((g) => g.kind === 'module');
  if (sources.length >= 2) {
    for (const g of sources) {
      if (g.crossIn > 0 || g.crossOut > 0 || input.moduleHasEntry.has(g.id) || g.label === '(root)') continue;
      items.push({
        id: '',
        category: 'disconnected-module',
        certainty: complete ? 'low' : 'unknown',
        module: g.id,
        message: lead(`${g.label} has no dependency on, and no dependent in, the other ${sources.length - 1} module(s)`, complete ? 'low' : 'unknown'),
        evidence: [`${g.files} file(s), ${g.lines} line(s)`, 'no file of it imports another module and no other module imports it', 'it contains no recognised entry point', 'it may be a standalone tool or loaded by something this analysis cannot see'],
      });
    }
  }

  // Stable order, then ids from content (never from position): an item keeps its id when more of the repository is scanned.
  items.sort((a, b) => compareText(a.category, b.category) || compareText(a.file ?? a.module ?? '', b.file ?? b.module ?? '') || (a.line ?? 0) - (b.line ?? 0) || compareText(a.symbol ?? '', b.symbol ?? '') || CERTAINTY_RANK[b.certainty] - CERTAINTY_RANK[a.certainty]);
  const id = unique();
  for (const item of items) item.id = id(`dead:${item.category}:${shortHash([item.file ?? '', item.symbol ?? '', item.module ?? ''].join('\0'))}`);
  return { items, notes };
}
