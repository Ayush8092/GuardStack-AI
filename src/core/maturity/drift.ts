import { isTest, type Finding } from '../ast/analysis.js';
import type { Confidence } from '../ast/rules.js';
import { compareText } from '../../utils/text.js';
import { finding, lower, sample } from './make.js';
import { baseName, dirOf, moduleKey } from './modules.js';
import type { WorkspaceView } from './resolve.js';
import type { MaturityProfile } from './types.js';

// Architectural drift: changes that diverge from conventions the BASE workspace already showed. Conventions are learned from the
// base side only (a violation cannot weaken the convention it violates), and only what the change adds or alters is reported.
// Drift is not "any architectural change": each check names the convention, the evidence for it, and how sure the tool is.
//
//   growth       shared-bypass, pattern-divergence
//   established  package-bypass, shared-bypass, pattern-divergence, public-api-change
//
// Explicit exceptions use the existing `exceptions` list of .guardianrc (rule, path, optional symbol, optional reason).

export type DriftInput = {
  before: WorkspaceView;
  after: WorkspaceView;
  profile: MaturityProfile;
  // Maps a base path to its path now (a renamed file), as the baseline comparison does.
  identify?: (path: string) => string;
};

const WRAPPER_NAME = /(?:client|http|api|logger|log|db|database|adapter|wrapper|gateway|fetch|request|storage|cache|queue|mail|config)/i;
const ROLE = /^[^.]+\.([a-z][\w-]*)\.[a-z]+$/;

type Style = 'kebab-case' | 'snake_case' | 'PascalCase' | 'camelCase';
const styleOf = (base: string): Style | undefined => {
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(base)) return 'kebab-case';
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(base)) return 'snake_case';
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)*$/.test(base)) return 'PascalCase';
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(base)) return 'camelCase';
  return undefined;
};

export function detectDrift(input: DriftInput): Finding[] {
  const { before, after, profile } = input;
  if (profile === 'bootstrap') return [];
  const id = input.identify ?? ((p: string): string => p);
  const complete = before.index.complete && after.index.complete;
  const cap = (c: Confidence): Confidence => (complete ? c : lower(c));
  const out: Finding[] = [];

  const beforePaths = new Set(before.files.map((f) => id(f.path)));
  const added = after.files.filter((f) => !beforePaths.has(f.path) && !isTest(f.path));

  out.push(...sharedBypass(input, cap));
  out.push(...patternDivergence(before, added, id));
  if (profile === 'established') {
    out.push(...packageBypass(input, cap));
    out.push(...publicApiChange(input, cap));
  }
  return out.sort((a, b) => compareText(a.rule, b.rule) || compareText(a.key, b.key));
}

// A package that only one wrapper module imported at the base, now imported directly by another file.
function packageBypass({ before, after, identify }: DriftInput, cap: (c: Confidence) => Confidence): Finding[] {
  // Everything the base side knows is keyed by base paths; the current side uses current paths. A renamed wrapper or importer must
  // compare equal to itself, or the wrapper would be reported as bypassing itself and a moved importer as a new bypass.
  const id = identify ?? ((p: string): string => p);
  const baseOf = new Map(before.files.map((f) => [id(f.path), f.path]));
  const importersBefore = new Map<string, Set<string>>();
  for (const [file, pkgs] of before.analysis.externals) {
    if (isTest(file)) continue;
    for (const [pkg, info] of pkgs) if (!info.typeOnly) importersBefore.set(pkg, (importersBefore.get(pkg) ?? new Set()).add(id(file)));
  }
  const importedBy = new Map(before.analysis.graph.nodes.map((n) => [n.id, n.importedBy]));
  const out: Finding[] = [];
  for (const [pkg, who] of importersBefore) {
    if (who.size !== 1 || pkg.startsWith('@types/')) continue;
    const [wrapper] = [...who];
    const users = importedBy.get(baseOf.get(wrapper) ?? wrapper) ?? 0;
    if (users < 2) continue;
    for (const [file, pkgs] of after.analysis.externals) {
      const info = pkgs.get(pkg);
      if (!info || info.typeOnly || isTest(file) || file === wrapper || importersBefore.get(pkg)?.has(file)) continue;
      const looksLikeWrapper = WRAPPER_NAME.test(baseName(wrapper)) || WRAPPER_NAME.test(dirOf(wrapper));
      out.push(
        finding({
          rule: 'package-bypass',
          severity: looksLikeWrapper ? 'medium' : 'low',
          confidence: cap(looksLikeWrapper ? 'medium' : 'low'),
          method: 'baseline-comparison',
          file,
          line: info.line,
          message: `${file} imports ${pkg} directly; until now only ${wrapper} did`,
          key: `package-bypass|${file}|${pkg}`,
          evidence: [`at the base commit ${pkg} was imported by one file, ${wrapper}, which ${users} other files import`, looksLikeWrapper ? `${wrapper} is named like a wrapper, so it is probably the intended access point` : `${wrapper} is not named like a wrapper, so this may simply be the only place ${pkg} was needed so far`, ...(complete(before, after) ? [] : ['the scan was partial, so another importer may have been missed'])],
        }),
      );
    }
  }
  return out;
}

const complete = (a: WorkspaceView, b: WorkspaceView): boolean => a.index.complete && b.index.complete;

// New code that repeats an implementation of a module the base workspace already shares, without importing it.
function sharedBypass({ before, after, identify }: DriftInput, cap: (c: Confidence) => Confidence): Finding[] {
  const id = identify ?? ((p: string): string => p);
  const baseOf = new Map(before.files.map((f) => [id(f.path), f.path]));
  const known = new Set(before.analysis.findings.map((f) => f.key));
  // Who uses a file, including through a barrel: the names imported from it, wherever the import went through.
  const usersOf = (view: WorkspaceView, file: string): Set<string> => {
    const users = new Set<string>();
    for (const who of view.analysis.consumers.get(file)?.values() ?? []) for (const u of who) if (!isTest(u)) users.add(u);
    for (const l of view.analysis.graph.links) if (l.target === file && !isTest(l.source)) users.add(l.source);
    return users;
  };
  const out: Finding[] = [];
  for (const f of after.analysis.findings) {
    if (!['duplicate-body', 'similar-structure', 'near-duplicate'].includes(f.rule) || known.has(f.key) || !f.duplicate) continue;
    const locations = f.duplicate.locations;
    for (const shared of locations) {
      // The base side is asked by the file's base path, and the answer is mapped to current paths so renamed users still count.
      const who = [...usersOf(before, baseOf.get(shared.file) ?? shared.file)].map(id).filter((u) => u !== shared.file);
      const modules = new Set(who.map(moduleKey));
      if (modules.size < 2) continue;
      for (const copy of locations) {
        if (copy.file === shared.file || isTest(copy.file)) continue;
        if (usersOf(after, shared.file).has(copy.file)) continue;
        // The copy has to be new code: it did not exist at the base, or this is the first time this pair was reported.
        out.push(
          finding({
            rule: 'shared-bypass',
            severity: f.duplicate.detection === 'near' ? 'low' : 'medium',
            confidence: cap(f.duplicate.confidence === 'high' ? 'medium' : 'low'),
            method: 'baseline-comparison',
            file: copy.file,
            line: copy.line,
            message: `${copy.name} in ${copy.file} repeats ${shared.name} from ${shared.file}, which other modules already share`,
            key: `shared-bypass|${copy.file}|${shared.file}|${copy.name}`,
            evidence: [`${shared.file} was imported by ${who.length} file(s) in ${modules.size} modules at the base commit`, `${copy.file} does not import ${shared.file}`, `${f.rule}: ${f.message}`, ...f.duplicate.caveats.slice(0, 1)],
          }),
        );
      }
    }
  }
  return out;
}

// A new file that breaks a naming convention all its siblings share.
function patternDivergence(before: WorkspaceView, added: WorkspaceView['files'], id: (p: string) => string): Finding[] {
  const siblings = new Map<string, string[]>();
  for (const f of before.files) if (!isTest(f.path)) siblings.set(dirOf(id(f.path)), [...(siblings.get(dirOf(id(f.path))) ?? []), id(f.path)]);
  const out: Finding[] = [];
  for (const file of added) {
    const group = (siblings.get(dirOf(file.path)) ?? []).filter((p) => !/^(?:index|__init__)\./.test(p.split('/').pop() ?? ''));
    if (group.length < 3) continue;
    const name = file.path.split('/').pop() ?? file.path;
    const roles = group.map((p) => ROLE.exec(p.split('/').pop() ?? '')?.[1]);
    const role = roles[0];
    if (role && roles.every((r) => r === role) && ROLE.exec(name)?.[1] !== role) {
      out.push(
        finding({
          rule: 'pattern-divergence',
          severity: 'low',
          confidence: 'low',
          method: 'convention-analysis',
          file: file.path,
          message: `${name} does not follow the ".${role}" naming used by every other file in ${dirOf(file.path) || '(root)'}`,
          key: `pattern-divergence|${file.path}|role`,
          evidence: [`${group.length} sibling files at the base commit all end in .${role}.*`, `examples: ${sample(group.map((p) => p.split('/').pop() ?? p), 3)}`],
        }),
      );
      continue;
    }
    const styles = group.map((p) => styleOf(baseName(p))).filter((s): s is Style => s !== undefined);
    const style = styles[0];
    const mine = styleOf(baseName(file.path));
    if (style && styles.length >= 3 && styles.every((s) => s === style) && mine && mine !== style) {
      out.push(
        finding({
          rule: 'pattern-divergence',
          severity: 'low',
          confidence: 'low',
          method: 'convention-analysis',
          file: file.path,
          message: `${name} is ${mine}; every multi-word file in ${dirOf(file.path) || '(root)'} is ${style}`,
          key: `pattern-divergence|${file.path}|style`,
          evidence: [`${styles.length} sibling files at the base commit are all ${style}`, `examples: ${sample(group.map((p) => p.split('/').pop() ?? p), 3)}`],
        }),
      );
    }
  }
  return out;
}

// Exports that other files imported at the base and that were removed or given another signature.
function publicApiChange({ before, after, identify }: DriftInput, cap: (c: Confidence) => Confidence): Finding[] {
  const id = identify ?? ((p: string): string => p);
  const now = new Map(after.files.map((f) => [f.path, f]));
  const entries = new Set(before.analysis.publicEntries);
  const norm = (s: string): string => s.replace(/\s+/g, '');
  const out: Finding[] = [];
  for (const file of before.files) {
    if (isTest(file.path)) continue;
    const users = before.analysis.consumers.get(file.path);
    if (!users) continue;
    const target = now.get(id(file.path));
    const removed: string[] = [];
    const changed: string[] = [];
    let importers = 0;
    for (const sym of file.symbols) {
      if (!sym.exportName || sym.kind === 'reexport') continue;
      const who = [...(users.get(sym.exportName) ?? [])].filter((u) => u !== file.path);
      if (who.length === 0) continue;
      const next = target?.symbols.find((s) => s.exportName === sym.exportName && s.kind !== 'reexport');
      if (!next) removed.push(sym.exportName);
      else if (norm(next.signature) !== norm(sym.signature)) changed.push(sym.exportName);
      else continue;
      importers = Math.max(importers, who.length);
    }
    const publicEntry = entries.has(file.path);
    for (const [kind, names] of [['removed', removed], ['changed', changed]] as const) {
      if (names.length === 0) continue;
      const path = target?.path ?? id(file.path);
      out.push(
        finding({
          rule: 'public-api-change',
          severity: publicEntry || importers >= 3 ? 'medium' : 'low',
          confidence: cap(target?.parse ? 'low' : kind === 'removed' ? 'high' : 'medium'),
          method: 'baseline-comparison',
          file: path,
          message: `${kind === 'removed' ? 'Removed' : 'Changed the signature of'} ${sample(names, 4)} in ${path}, which other files import`,
          key: `public-api-change|${path}|${kind}`,
          count: names.length,
          evidence: [`at the base commit ${names.length} of its exports ${kind === 'removed' ? 'had importers and no longer exist' : 'had importers and now have a different declaration'}`, `up to ${importers} file(s) import one of them`, publicEntry ? `${file.path} is exposed as a package entry point` : `${file.path} is not a package entry point; the API is internal to the workspace`, 'signatures are compared as text, so a formatting-only change in a type is reported too'],
        }),
      );
    }
  }
  return out;
}
