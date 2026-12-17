import path from 'node:path';
import { estimateTokens, tokensFromBytes } from '../../utils/tokens.js';
import { compareText } from '../../utils/text.js';
import { isTest, type Graph } from '../ast/analysis.js';
import type { Project } from '../ast/indexer.js';
import type { FileInfo, Sym } from '../ast/types.js';
import { maskSecrets } from '../security/masker.js';
import { makeAccount } from '../context/account.js';
import { symbolKey, nameOfKey } from '../context/identity.js';
import { DuplicateTracker, describeBarrel, rulesOf, type Entry, type EntryRole } from '../context/compress.js';
import { selectDependencies, type Dependency, type SelectedCaller } from '../context/deps.js';
import { retrieveRanked, type RankedSymbol } from '../context/ranking.js';
import {
  CONTEXT_SCHEMA_VERSION,
  coverageWarnings,
  emptyDependencyOmissions,
  indexCoverage,
  type ContextReport,
  type DependencyInfo,
  type SelectedSymbolInfo,
} from '../context/report.js';
import { projectUsage } from '../context/project-usage.js';
import { DAY_ONE_RULES } from './guidelines.js';
import { promptLine, promptText, REPOSITORY_DATA_NOTICE } from './untrusted.js';

export type BuiltContext = {
  text: string;
  sentTokens: number;
  // Reading every file that appears in the map, in full.
  baselineTokens: number;
  includedFiles: number;
  omittedFiles: number;
  symbolsDropped: number;
  truncated: boolean;
  day1: boolean;
  redactions: number;
  // The same facts as structured data, with the token account and the compression and omission reports.
  report: ContextReport;
};

const DAY_ONE_MAX_FILES = 4;
const OMITTED_RESERVE = 60;
const MIN_PARTIAL_BLOCK = 60;
// Share of the room left after the header that the ranked matches, their dependencies and callers may use.
const FOCUS_SHARE = 0.6;
const MAX_MATCHES = 8;
const MAX_NAMES_PER_LINE = 14;

export function isDayOne(files: FileInfo[]): boolean {
  return files.filter((f) => !isTest(f.path)).length < DAY_ONE_MAX_FILES;
}

export function describeSymbol(file: FileInfo, signature: string, exportName?: string): string {
  return `${promptLine(file.path)}: ${exportName === 'default' ? 'default ' : ''}${promptText(signature)}`;
}

const cost = (text: string): number => estimateTokens(text) + 1;
const exportedSymbols = (file: FileInfo): Sym[] => file.symbols.filter((s) => s.exportName && s.kind !== 'reexport');

function entryOf(file: FileInfo, sym: Sym, role: EntryRole, order: number): Entry {
  return {
    key: symbolKey(file, sym),
    file: file.path,
    name: sym.name,
    line: sym.line,
    kind: sym.kind,
    signature: sym.signature,
    exported: Boolean(sym.exportName),
    role,
    ...(sym.doc ? { doc: sym.doc } : {}),
    notes: sym.notes ?? [],
    ...(sym.bodyHash ? { bodyHash: sym.bodyHash } : {}),
    ...(sym.structHash ? { structHash: sym.structHash } : {}),
    ...(sym.params ? { params: sym.params } : {}),
    ...(sym.returns ? { returns: sym.returns } : {}),
    ...(sym.async ? { async: true } : {}),
    order,
  };
}

// Rules (safety and business notes) are written under their symbol every time the symbol is listed. The doc line already shows the
// doc comment, so a rule that is the doc comment itself is not repeated.
const ruleLines = (entry: Entry, indent: string, withDoc: boolean): string[] =>
  rulesOf(entry)
    .filter((r) => !(withDoc && r === entry.doc))
    .map((r) => `${indent}rule: ${promptText(r)}`);

function languageCounts(files: FileInfo[]): string {
  const counts = new Map<string, number>();
  for (const f of files) {
    const lang = f.lang === 'tsx' ? 'typescript' : f.lang;
    counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return [...counts].map(([lang, n]) => `${lang} ${n}`).join(', ');
}

function summarizeOmitted(files: FileInfo[]): string {
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const dir = path.posix.dirname(f.path);
    byDir.set(dir, [...(byDir.get(dir) ?? []), path.posix.basename(f.path)]);
  }
  return [...byDir]
    .slice(0, 8)
    .map(([dir, names]) => `${promptLine(dir)}/: ${names.slice(0, 3).map(promptText).join(', ')}${names.length > 3 ? ` (+${names.length - 3})` : ''}`)
    .join('\n');
}

// `day1` overrides the file-count test for the new-workspace header: the maturity profile passes false when the workspace is not bootstrap.
type Options = { query?: string; paths?: string[]; budgetTokens: number; pythonRoots?: string[]; depth?: number; day1?: boolean };

// ---- Focus section: ranked matches, what they need, who calls them ---------------------------------------------------------------

function matchBlock(hit: RankedSymbol, entry: Entry, alsoIn: { file: string; line: number; match: string }[]): string {
  const flags = [hit.strength, hit.internal ? 'not exported: export it to reuse' : 'exported'];
  const lines = [`- ${promptLine(hit.file.path)}:${hit.sym.line}  ${hit.sym.exportName === 'default' ? 'default ' : ''}${promptText(hit.sym.signature)}  [${flags.join(', ')}]`];
  lines.push(`    why: ${promptText(hit.reasons.slice(0, 4).join('; '))}`);
  if (hit.sym.doc) lines.push(`    doc: ${promptText(hit.sym.doc)}`);
  lines.push(...ruleLines(entry, '    ', true));
  if (hit.callers.length > 0) {
    const shownCallers = hit.callers.slice(0, 3).map((c) => `${promptText(c.file)}${c.symbols.length > 0 ? ` (${c.symbols.map(promptText).join(', ')})` : ''}`);
    lines.push(`    used by: ${shownCallers.join('; ')}${hit.callers.length > 3 ? ` (+${hit.callers.length - 3} more)` : ''}`);
  }
  if (alsoIn.length > 0) lines.push(`    same code also in: ${alsoIn.slice(0, 4).map((d) => `${promptText(d.file)}:${d.line} (${d.match === 'identical-body' ? 'identical body' : 'same name and structure'})`).join('; ')}`);
  return lines.join('\n');
}

function dependencyBlock(dep: Dependency, alsoIn: { file: string; line: number }[]): string {
  const entry: Entry = { key: dep.key, file: dep.file, name: dep.name, line: dep.line, kind: dep.symbolKind, signature: dep.signature, exported: dep.exported, role: dep.kind === 'type' ? 'type' : 'helper', notes: dep.notes, ...(dep.doc ? { doc: dep.doc } : {}), order: 0 };
  const flag = dep.exported ? '' : '  [not exported]';
  const lines = [`- ${dep.kind} ${promptText(dep.file)}:${dep.line}  ${promptText(dep.signature)}${flag}  (${promptText(dep.reason)})`];
  if (dep.doc) lines.push(`    doc: ${promptText(dep.doc)}`);
  lines.push(...ruleLines(entry, '    ', true));
  if (alsoIn.length > 0) lines.push(`    same code also in: ${alsoIn.slice(0, 3).map((d) => `${promptText(d.file)}:${d.line}`).join('; ')}`);
  return lines.join('\n');
}

const callerBlock = (caller: SelectedCaller, rootName: string): string =>
  `- ${promptLine(caller.file)}${caller.symbols.length > 0 ? `: ${caller.symbols.map(promptText).join(', ')}` : ''}  (uses ${promptText(rootName)})${caller.signature ? `  ${promptText(caller.signature)}` : ''}`;

export function buildContext(project: Project, graph: Graph, options: Options): BuiltContext {
  const scopes = (options.paths ?? []).filter(Boolean);
  const files = project.files.filter(
    (f) => !isTest(f.path) && (scopes.length === 0 || scopes.some((p) => f.path === p || f.path.startsWith(`${p}/`))),
  );
  const day1 = options.day1 ?? isDayOne(project.files);
  const query = (options.query ?? '').trim();
  const budget = options.budgetTokens;

  const popularity = new Map(graph.nodes.map((n) => [n.id, n.importedBy]));
  const usage = projectUsage(project, options.pythonRoots);
  const retrieval = query ? retrieveRanked(files, graph, usage, query, MAX_MATCHES) : null;
  const ordered = retrieval ? retrieval.files.map((r) => r.file) : [...files].sort((a, b) => (popularity.get(b.path) ?? 0) - (popularity.get(a.path) ?? 0) || compareText(a.path, b.path));
  const relevantPaths = retrieval ? new Set(retrieval.files.filter((r) => r.relevant).map((r) => r.file.path)) : null;

  const head: string[] = [];
  if (day1) head.push('# New workspace\n' + DAY_ONE_RULES.map((rule) => `- ${rule}`).join('\n'));
  else head.push(`# Codebase map: ${files.length} files (${languageCounts(files)}). Exported symbols only. ${REPOSITORY_DATA_NOTICE}`);

  const headCost = estimateTokens(head.join('\n\n'));
  const limit = Math.max(budget - OMITTED_RESERVE, headCost);
  let used = headCost;

  const tracker = new DuplicateTracker();
  const shown = new Set<string>();
  // Symbols already counted as duplicates of a listed one: they are skipped silently if the map meets them again.
  const suppressedKeys = new Set<string>();
  const touched = new Set<FileInfo>();
  const focusFiles = new Set<FileInfo>();
  const byPath = new Map(project.files.map((f) => [f.path, f]));
  let duplicateTokens = 0;
  let repeatedRemoved = 0;
  let trimmedTokens = 0;
  let omittedTokens = 0;
  let rulesShown = 0;
  let rulesOmitted = 0;
  let candidatesNotShown = retrieval?.omitted ?? 0;

  // ---- Focus ---------------------------------------------------------------------------------------------------------------
  const focusParts: string[] = [];
  const selectedInfo: SelectedSymbolInfo[] = [];
  const dependencyInfo: DependencyInfo[] = [];
  const callerInfo: ContextReport['callers'] = [];
  let depOmissions = emptyDependencyOmissions();
  let unresolved: ContextReport['omissions']['unresolvedReferences'] = [];

  if (retrieval && retrieval.symbols.length > 0) {
    const focusLimit = used + Math.floor((limit - used) * FOCUS_SHARE);

    // Copies of the same code among the matches are listed once; the other places are named under the kept one.
    const candidates = retrieval.symbols.map((hit, i) => ({ hit, entry: entryOf(hit.file, hit.sym, 'match', i) }));
    const keptMatches = candidates.filter(({ hit, entry }) => {
      if (!tracker.isDuplicate(entry)) return true;
      suppressedKeys.add(entry.key);
      duplicateTokens += cost(matchBlock(hit, entry, []));
      return false;
    });

    // The best match is always listed; the rest only while they fit.
    const included: typeof keptMatches = [];
    let focusCost = cost('## Best matches for this request (ranked; why each was selected)');
    for (const item of keptMatches) {
      const c = cost(matchBlock(item.hit, item.entry, tracker.alsoIn(item.entry.key)));
      if (included.length === 0 || used + focusCost + c <= focusLimit) {
        included.push(item);
        focusCost += c;
      } else {
        candidatesNotShown++;
        omittedTokens += c;
      }
    }

    const dep = selectDependencies(included.map((i) => i.hit), files, usage, graph, { budgetTokens: Math.max(0, focusLimit - used - focusCost), depth: options.depth });
    depOmissions = dep.omitted;
    unresolved = dep.unresolved;

    const depItems: { dep: Dependency; entry: Entry }[] = [];
    for (const d of dep.dependencies) {
      const entry: Entry = { key: d.key, file: d.file, name: d.name, line: d.line, kind: d.symbolKind, signature: d.signature, exported: d.exported, role: d.kind === 'type' ? 'type' : 'helper', notes: d.notes, ...(d.doc ? { doc: d.doc } : {}), ...(d.bodyHash ? { bodyHash: d.bodyHash } : {}), ...(d.structHash ? { structHash: d.structHash } : {}), ...(d.params ? { params: d.params } : {}), ...(d.returns ? { returns: d.returns } : {}), ...(d.async ? { async: true } : {}), order: 1 };
      if (tracker.isDuplicate(entry)) {
        suppressedKeys.add(entry.key);
        duplicateTokens += cost(dependencyBlock(d, []));
        continue;
      }
      depItems.push({ dep: d, entry });
    }

    const matchLines = included.map((i) => matchBlock(i.hit, i.entry, tracker.alsoIn(i.entry.key)));
    const header = '## Best matches for this request (ranked; why each was selected)';
    focusParts.push([header, ...matchLines].join('\n'));
    used += cost(focusParts[0]);
    for (const item of included) {
      shown.add(item.entry.key);
      touched.add(item.hit.file);
      focusFiles.add(item.hit.file);
      rulesShown += rulesOf(item.entry).length;
      selectedInfo.push({
        name: item.hit.sym.name,
        file: item.hit.file.path,
        line: item.hit.sym.line,
        signature: item.hit.sym.signature,
        exported: !item.hit.internal,
        strength: item.hit.strength,
        matchedIn: item.hit.via,
        score: Math.round(item.hit.finalScore * 10) / 10,
        reasons: item.hit.reasons,
        ...(item.hit.sym.doc ? { doc: item.hit.sym.doc } : {}),
        rules: rulesOf(item.entry),
        callerCount: item.hit.callers.length,
        callers: item.hit.callers.slice(0, 5).map((c) => ({ file: c.file, symbols: c.symbols })),
        duplicates: tracker.alsoIn(item.entry.key),
      });
    }

    const depLines: string[] = [];
    for (const item of depItems) {
      const block = dependencyBlock(item.dep, tracker.alsoIn(item.entry.key));
      const c = cost(block);
      if (used + c + (depLines.length === 0 ? cost('## Types and helpers these depend on') : 0) > limit) {
        depOmissions = { ...depOmissions, overBudget: depOmissions.overBudget + 1 };
        omittedTokens += c;
        continue;
      }
      depLines.push(block);
      used += c;
      shown.add(item.dep.key);
      const depFile = byPath.get(item.dep.file);
      if (depFile) {
        touched.add(depFile);
        focusFiles.add(depFile);
      }
      rulesShown += rulesOf(item.entry).length;
      dependencyInfo.push({
        kind: item.dep.kind,
        name: item.dep.name,
        file: item.dep.file,
        line: item.dep.line,
        signature: item.dep.signature,
        exported: item.dep.exported,
        requiredBy: item.dep.requiredBy,
        reason: item.dep.reason,
        depth: item.dep.depth,
        ...(item.dep.doc ? { doc: item.dep.doc } : {}),
        rules: rulesOf(item.entry),
      });
    }
    if (depLines.length > 0) {
      focusParts.push(['## Types and helpers these depend on (reuse them; do not redefine)', ...depLines].join('\n'));
      used += cost('## Types and helpers these depend on');
    }

    const callerLines: string[] = [];
    for (const caller of dep.callers) {
      const rootName = nameOfKey(caller.of);
      const block = callerBlock(caller, rootName);
      const c = cost(block);
      if (used + c + (callerLines.length === 0 ? cost('## Callers') : 0) > limit) {
        depOmissions = { ...depOmissions, callers: depOmissions.callers + 1 };
        continue;
      }
      callerLines.push(block);
      used += c;
      if (caller.key && caller.signature) shown.add(caller.key);
      callerInfo.push({ of: caller.of, file: caller.file, symbols: caller.symbols });
    }
    if (callerLines.length > 0) {
      focusParts.push(['## Callers (changing a signature means updating these)', ...callerLines].join('\n'));
      used += cost('## Callers');
    }
  } else if (retrieval) {
    const none = '## No confident match\nNothing in the indexed code matches this request strongly. Search the project yourself before writing new code, and do not assume a helper exists.';
    focusParts.push(none);
    used += cost(none);
  }

  // ---- Map: remaining files -----------------------------------------------------------------------------------------------------
  const MAP_HEADER = '# Other files (exported signatures)';
  if (focusParts.length > 0) used += cost(MAP_HEADER);

  const mapParts: string[] = [];
  const included: FileInfo[] = [];
  const omitted: FileInfo[] = [];
  const barrels: { file: FileInfo; line: string }[] = [];
  let symbolsDropped = 0;
  let namesOnlyFiles = 0;
  let listedWithSignatures = 0;
  let docsNotShown = 0;
  let exportsToNames = 0;

  for (const [order, file] of ordered.entries()) {
    const symbols = exportedSymbols(file);
    if (symbols.length === 0) {
      const barrel = describeBarrel(file);
      if (barrel) barrels.push({ file, line: `${promptLine(file.path)}: ${promptText(barrel)}` });
      continue;
    }

    type Unit = { text: string; entry: Entry; names: boolean };
    const trimToNames = relevantPaths !== null && !relevantPaths.has(file.path);
    const units: Unit[] = [];
    for (const sym of symbols) {
      const entry = entryOf(file, sym, 'export', order + 2);
      const line = `  ${sym.exportName === 'default' ? 'default ' : ''}${promptLine(sym.signature)}`;
      const asNames = trimToNames && rulesOf(entry).length === 0;
      const text = [line, ...ruleLines(entry, '    ', false)].join('\n');
      if (suppressedKeys.has(entry.key)) continue;
      if (shown.has(entry.key)) {
        repeatedRemoved++;
        duplicateTokens += cost(text);
        continue;
      }
      if (tracker.isDuplicate(entry)) {
        suppressedKeys.add(entry.key);
        duplicateTokens += cost(text);
        continue;
      }
      units.push({ text: asNames ? sym.name : text, entry, names: asNames });
    }
    if (units.length === 0) continue;

    const signatureUnits = units.filter((u) => !u.names);
    const nameUnits = units.filter((u) => u.names);
    const full = (list: Unit[]): string => list.map((u) => u.text).join('\n');
    const blockOf = (sig: Unit[], names: Unit[]): string =>
      [
        names.length > 0 ? `${promptLine(file.path)}: ${names.slice(0, MAX_NAMES_PER_LINE).map((u) => promptText(u.text)).join(', ')}${names.length > MAX_NAMES_PER_LINE ? `, +${names.length - MAX_NAMES_PER_LINE} more` : ''}` : promptLine(file.path),
        ...(sig.length > 0 ? [full(sig)] : []),
      ].join('\n');

    const block = blockOf(signatureUnits, nameUnits);
    const c = cost(block);
    // What the block would have cost with every signature spelled out.
    const uncompressed = cost([promptLine(file.path), ...units.map((u) => (u.names ? `  ${promptLine(u.entry.signature)}` : u.text))].join('\n'));
    if (used + c <= limit) {
      mapParts.push(block);
      used += c;
      included.push(file);
      touched.add(file);
      if (nameUnits.length > 0) {
        namesOnlyFiles++;
        exportsToNames += nameUnits.length;
        trimmedTokens += Math.max(0, uncompressed - c);
      }
      if (signatureUnits.length > 0) listedWithSignatures++;
      rulesShown += signatureUnits.reduce((n, u) => n + rulesOf(u.entry).length, 0);
      docsNotShown += units.filter((u) => u.entry.doc && !rulesOf(u.entry).includes(u.entry.doc)).length;
      continue;
    }

    const room = limit - used;
    if (room >= MIN_PARTIAL_BLOCK && signatureUnits.length > 0) {
      const kept: Unit[] = [];
      let spent = estimateTokens(promptLine(file.path)) + 8;
      for (const unit of signatureUnits) {
        const next = cost(unit.text);
        if (spent + next > room) break;
        kept.push(unit);
        spent += next;
      }
      if (kept.length > 0) {
        const dropped = units.length - kept.length;
        mapParts.push([blockOf(kept, []), `  … +${dropped} more exports`].join('\n'));
        used += spent;
        included.push(file);
        touched.add(file);
        listedWithSignatures++;
        symbolsDropped += dropped;
        const droppedUnits = units.filter((u) => !kept.includes(u));
        rulesOmitted += droppedUnits.reduce((n, u) => n + rulesOf(u.entry).length, 0);
        omittedTokens += droppedUnits.reduce((n, u) => n + cost(u.text), 0);
        continue;
      }
    }
    omittedTokens += uncompressed;
    rulesOmitted += units.reduce((n, u) => n + rulesOf(u.entry).length, 0);
    omitted.push(file);
  }

  // Re-export modules: one line each, only where room is left.
  const barrelLines: string[] = [];
  for (const barrel of barrels) {
    const c = cost(barrel.line) + (barrelLines.length === 0 ? cost('# Re-export modules') : 0);
    if (used + c > limit) continue;
    barrelLines.push(barrel.line);
    used += c;
    touched.add(barrel.file);
  }

  const parts = [...head, ...focusParts];
  if (mapParts.length > 0) {
    if (focusParts.length > 0) parts.push(`${MAP_HEADER}\n${mapParts.join('\n')}`);
    else parts.push(day1 ? `# Existing code (${REPOSITORY_DATA_NOTICE})\n${mapParts.join('\n')}` : mapParts.join('\n'));
  }
  if (barrelLines.length > 0) parts.push(`# Re-export modules\n${barrelLines.join('\n')}`);
  if (omitted.length > 0) {
    const detail = summarizeOmitted(omitted);
    const withDetail = `# ${omitted.length} more files left out to stay within budget\n${detail}`;
    const summary = used + estimateTokens(withDetail) <= budget ? withDetail : `# ${omitted.length} more files left out to stay within budget`;
    parts.push(summary);
  }
  // A safety rule that lives in code the budget left out must not vanish without a trace in the text itself (the report counts it too).
  if (rulesOmitted > 0) parts.push(`# ${rulesOmitted} comment rule(s) (never / must / warning notes) belong to code left out of this map; open those files before changing them.`);

  const masked = maskSecrets(parts.join('\n\n'));
  const compressedTokens = estimateTokens(masked.text);
  const baselineTokens = tokensFromBytes([...touched].reduce((total, f) => total + f.bytes, 0));
  const scopeTokens = tokensFromBytes(files.reduce((total, f) => total + f.bytes, 0));
  const tokens = makeAccount({
    originalTokens: baselineTokens,
    scopeTokens,
    compressedTokens,
    duplicateTokensRemoved: duplicateTokens,
    trimmedTokens,
    omittedTokens,
    finalTokens: compressedTokens,
    budgetTokens: budget,
  });
  const includedFiles = new Set([...included, ...focusFiles]).size;

  const report: ContextReport = {
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    query: query || null,
    status: retrieval ? retrieval.status : 'no-query',
    confident: retrieval ? retrieval.confident : false,
    selected: selectedInfo,
    dependencies: dependencyInfo,
    callers: callerInfo,
    files: { inScope: files.length, listedWithSignatures, listedAsNames: namesOnlyFiles, omitted: omitted.length },
    omissions: {
      filesOmittedForBudget: omitted.length,
      filePaths: omitted.slice(0, 20).map((f) => f.path),
      exportsCutFromListedFiles: symbolsDropped,
      candidatesNotShown,
      dependencies: depOmissions,
      unresolvedReferences: unresolved,
    },
    compression: {
      duplicatesSuppressed: tracker.allGroups(),
      repeatedRepresentationsRemoved: repeatedRemoved,
      barrelModulesCollapsed: barrelLines.length,
      exportsTrimmedToNames: exportsToNames,
      docCommentsNotShown: docsNotShown,
      rulesShown,
      rulesNotShownBecauseSymbolOmitted: rulesOmitted,
      sourceFilesModified: 0,
    },
    tokens,
    index: indexCoverage(project),
    redactions: masked.count,
    warnings: coverageWarnings(project),
  };

  return {
    text: masked.text,
    sentTokens: compressedTokens,
    baselineTokens,
    includedFiles,
    omittedFiles: omitted.length,
    symbolsDropped,
    truncated: omitted.length > 0 || symbolsDropped > 0,
    day1,
    redactions: masked.count,
    report,
  };
}
