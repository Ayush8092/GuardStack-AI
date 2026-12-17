import { compareText } from '../../utils/text.js';
import { REMEDIATION, type Confidence, type Method, type Rule, type Severity } from './rules.js';
import { compareFacts, compareParameters, describeContractSplit, describeDifferences, sketchSimilarity, type DuplicateEvidence, type DuplicateKind, type DuplicateLocation, type SimilarityMethod } from './similarity.js';
import type { FileInfo, ImportRef, Member, Sym } from './types.js';
import { MAX_WINDOWS, WINDOW_STATEMENTS, type BlockWindow } from './util.js';

// The duplicate family of rules: duplicate-body, similar-structure, near-duplicate, redundant-wrapper and duplicate-symbol.
// Everything works from the facts the extractors stored on symbols (hashes, parameters, called names, token sketch), so it
// runs on cached results without re-reading any source.

export type DuplicateInput = {
  files: FileInfo[];
  id: (path: string) => string;
  isTest: (path: string) => boolean;
  isFrameworkFile: (path: string) => boolean;
  isRuntimeDir: (path: string) => boolean;
  genericNames: ReadonlySet<string>;
  exportUsed: (file: string, name: string) => boolean;
  importTargets: (file: FileInfo, imp: ImportRef) => string[];
  nearThreshold: number;
  // Called once for each limit that cut the duplicate search short, so the caller can report the analysis as incomplete.
  onLimit?: (note: string) => void;
};

export type DuplicateDraft = {
  rule: Rule;
  severity: Severity;
  file: string;
  line?: number;
  message: string;
  key: string;
  confidence: Confidence;
  method: Method;
  evidence: string[];
  remediation: string;
  duplicate?: DuplicateEvidence;
};

type Entry = {
  uid: string;
  key: string;
  file: string;
  line: number;
  name: string;
  base: string;
  kind: Sym['kind'] | 'method';
  exported: boolean;
  exportName?: string;
  facts: Member & Pick<Sym, 'members'>;
  parent?: string;
  heritage: boolean;
  info: FileInfo;
  signature?: string;
};

const MAX_SIMILAR_GROUP = 8;
// Mixed-origin evidence (originConflicts): names described in full, distinct origins spelled out per name, files named per origin.
// Everything beyond these is COUNTED in the same line, never silently dropped.
export const MAX_ORIGIN_NAMES = 5;
export const MAX_ORIGINS_PER_NAME = 25;
const MAX_NEAR_FINDINGS = 50;
const MAX_PER_ENTRY = 2;
const MAX_ENTRIES_FOR_NEAR = 6000;
const COMMON_SHINGLE = 40;
const NEAR_MIN_TOKENS = 40;
// repeated-logic: a block shared by more functions than this is a convention or an idiom, not a copy; the total is capped like the near-duplicate one.
const MAX_BLOCK_GROUP = 8;
const MAX_REPEATED_FINDINGS = 60;
const MAX_REPEATED_PAIRS = 50_000;
const SHARED_DIR = /(^|\/)(?:utils?|lib|libs|common|shared|core|helpers?)\//i;
// A class with no comparable method is a data holder (fields, accessors, a constructor): equal text there is declaration boilerplate.
const comparableClass = (e: { kind: string; facts: { members?: unknown[] } }): boolean => e.kind !== 'class' || (e.facts.members?.length ?? 0) > 0;
// Members a subclass of a builtin really overrides; a heritage name that is not declared in the project declares only what is listed here.
const BUILTIN_MEMBERS: Record<string, string[]> = { Error: ['toString'], Object: ['toString', 'valueOf', 'toJSON'] };
const HERITAGE = /\b(?:extends|implements)\b|^class\s+\w+\s*\(\s*[^)\s]/;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

const place = (e: Entry): string => `${e.name} (${e.file}:${e.line})`;
const locationOf = (e: Entry): DuplicateLocation => ({ file: e.file, line: e.line, name: e.name, exported: e.exported });
// A declared return type that says the function returns no value (TypeScript void/undefined/never, Promise<void>, Python None).
const returnsNothing = (returns: string | undefined): boolean => returns !== undefined && /^(?:Promise\s*<\s*)?(?:void|undefined|never|None)\s*>?$/.test(returns.trim());
const round = (n: number): number => Math.round(n * 100) / 100;
const pairKey = (a: { uid: string }, b: { uid: string }): string => (compareText(a.uid, b.uid) <= 0 ? `${a.uid}\0${b.uid}` : `${b.uid}\0${a.uid}`);

export function findDuplicates(input: DuplicateInput): DuplicateDraft[] {
  const drafts: DuplicateDraft[] = [];

  // ---- Entries. Identity is file, name and the occurrence number of that name in the file, so two functions with one name in one
  // file stay distinct, and the number is the same after lines move. The first occurrence has no suffix, which keeps the keys of
  // the common case what they always were.
  const entries: Entry[] = [];
  const seen = new Map<string, number>();
  const identify = (file: string, name: string): { uid: string; key: string } => {
    const slot = `${file}\0${name}`;
    const n = seen.get(slot) ?? 0;
    seen.set(slot, n + 1);
    return { uid: n === 0 ? `${file}:${name}` : `${file}:${name}#${n}`, key: n === 0 ? `${input.id(file)}:${name}` : `${input.id(file)}:${name}#${n}` };
  };

  for (const info of input.files) {
    if (input.isTest(info.path)) continue;
    for (const s of info.symbols) {
      const ids = identify(info.path, s.name);
      const heritage = s.kind === 'class' && HERITAGE.test(s.signature);
      entries.push({ ...ids, file: info.path, line: s.line, name: s.name, base: s.name, kind: s.kind, exported: Boolean(s.exportName), ...(s.exportName ? { exportName: s.exportName } : {}), facts: s, heritage, info, ...(s.kind === 'class' ? { signature: s.signature } : {}) });
      for (const m of s.members ?? []) {
        const name = `${s.name}.${m.name}`;
        entries.push({ ...identify(info.path, name), file: info.path, line: m.line, name, base: m.name, kind: 'method', exported: Boolean(s.exportName), ...(s.exportName ? { exportName: s.exportName } : {}), facts: m, parent: ids.uid, heritage, info });
      }
    }
  }

  // ---- Which implementation the others could reuse: exported, imported elsewhere, living in a shared directory.
  const pickReuse = (group: Entry[]): { entry: Entry; reasons: string[] } => {
    let best: { entry: Entry; score: number; reasons: string[] } | undefined;
    for (const e of [...group].sort((a, b) => compareText(a.file, b.file) || a.line - b.line)) {
      const reasons: string[] = [];
      let score = 0;
      if (e.exported) {
        score += 3;
        reasons.push('exported');
        if (e.exportName && input.exportUsed(e.file, e.exportName)) {
          score += 3;
          reasons.push('imported by other files');
        }
      }
      if (SHARED_DIR.test(e.file)) {
        score += 2;
        reasons.push('in a shared utility directory');
      }
      if (!best || score > best.score) best = { entry: e, score, reasons };
    }
    const chosen = best as NonNullable<typeof best>;
    return { entry: chosen.entry, reasons: chosen.reasons.length > 0 ? chosen.reasons : ['no copy is exported or imported elsewhere, so the first in path order is suggested'] };
  };

  // ---- What the imported names a function uses stand for. Two bodies can be the same text and still call different functions: `load(p)`
  // with `load` imported from './json' in one file and from './yaml' in the other. Every name a body uses that the file binds by an
  // import is compared by where it comes from: the files it resolves to, or (for a package, or a relative path that matched no
  // indexed file) the specifier, qualified by the importing file's directory when it is relative.
  type Origin = { key: string; label: string };
  const originsByFile = new Map<string, Map<string, Origin>>();
  const dirOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const importOrigins = (info: FileInfo): Map<string, Origin> => {
    const known = originsByFile.get(info.path);
    if (known) return known;
    const bound = new Map<string, Origin>();
    for (const imp of info.imports) {
      if (imp.typeOnly) continue;
      // An import from an older result has no bindings: the bare imported names stand in, as in resolveCallee.
      const bindings = imp.bindings ?? imp.names.map((n) => ({ local: n, imported: n }));
      if (bindings.length === 0) continue;
      const targets = [...input.importTargets(info, imp)].sort(compareText);
      const relative = imp.source.startsWith('.');
      const where = targets.length > 0 ? targets.join('|') : relative ? `unresolved:${dirOf(info.path)}${imp.source}` : `package:${imp.source}`;
      const label = targets.length > 0 ? `'${imp.source}' (${targets.join(', ')})` : `'${imp.source}'${relative ? '' : ' (a package)'}`;
      for (const b of bindings) bound.set(b.local, { key: `${where}#${b.imported}`, label: `${b.imported === b.local ? '' : `${b.imported} from `}${label}` });
    }
    originsByFile.set(info.path, bound);
    return bound;
  };

  const IDENT = /[A-Za-z_$][\w$]*/g;
  const namesUsed = (e: Entry): Set<string> => {
    const used = new Set<string>(e.facts.free ?? []);
    if (e.kind === 'class') {
      // A class has no walk of its own: what its methods use, plus the names in its header (`extends Base`).
      for (const m of e.facts.members ?? []) for (const n of m.free ?? []) used.add(n);
      for (const n of e.signature?.match(IDENT) ?? []) used.add(n);
    }
    return used;
  };

  // The names for which the entries do not agree on where they come from, described for the evidence. Empty when they all agree.
  const originConflicts = (group: Entry[]): string[] => {
    const perEntry = group.map((e) => {
      const bound = importOrigins(e.info);
      const mine = new Map<string, Origin>();
      for (const n of namesUsed(e)) {
        const origin = bound.get(n);
        if (origin) mine.set(n, origin);
      }
      return mine;
    });
    const names = new Set<string>();
    for (const m of perEntry) for (const n of m.keys()) names.add(n);
    const out: string[] = [];
    const differing: string[] = [];
    for (const n of [...names].sort(compareText)) {
      if (new Set(perEntry.map((m) => m.get(n)?.key ?? 'not imported')).size >= 2) differing.push(n);
    }
    for (const n of differing.slice(0, MAX_ORIGIN_NAMES)) {
      // Every distinct origin of this name, each with the files that use it (at most 4 files per origin are named).
      const byOrigin = new Map<string, string[]>();
      group.forEach((e, i) => {
        const label = perEntry[i].get(n)?.label ?? 'not an import';
        byOrigin.set(label, [...(byOrigin.get(label) ?? []), e.file]);
      });
      // Bounded on purpose: at most MAX_ORIGINS_PER_NAME distinct origins are spelled out (every origin when there are that few, which is the
      // realistic case), and the rest are counted, so a group of hundreds of copies cannot make one evidence line unbounded.
      const listed = [...byOrigin].slice(0, MAX_ORIGINS_PER_NAME);
      const parts = listed.map(([label, files]) => `${label} in ${files.slice(0, 4).join(', ')}${files.length > 4 ? ` and ${files.length - 4} more` : ''}`);
      out.push(`'${n}' is ${parts.join('; ')}${byOrigin.size > listed.length ? `; and ${byOrigin.size - listed.length} more origin${byOrigin.size - listed.length === 1 ? '' : 's'} not listed` : ''}`);
    }
    if (differing.length > MAX_ORIGIN_NAMES) out.push(`and ${differing.length - MAX_ORIGIN_NAMES} more imported names that differ`);
    return out;
  };

  const conventional = (e: Entry): boolean => Boolean(e.facts.jsx || e.facts.registered || input.genericNames.has(e.base) || input.isFrameworkFile(e.file));

  const evidenceOf = (detection: DuplicateKind, group: Entry[], similarity: number, similarityMethod: SimilarityMethod, confidence: Confidence, caveats: string[], scores?: Map<string, number>): DuplicateEvidence => {
    const reuse = pickReuse(group);
    const comparisons = group
      .filter((e) => e !== reuse.entry)
      .slice(0, 6)
      .map((e) => compareFacts(reuse.entry.facts, e.facts, scores?.get(e.uid) ?? similarity, locationOf(e)));
    return { detection, similarity, similarityMethod, confidence, locations: group.slice(0, 8).map(locationOf), reuse: { location: locationOf(reuse.entry), reasons: reuse.reasons }, comparisons, caveats };
  };

  const reuseLine = (ev: DuplicateEvidence): string => {
    const r = ev.reuse as NonNullable<DuplicateEvidence['reuse']>;
    return `suggested implementation to reuse: ${r.location.name} (${r.location.file}:${r.location.line}), because ${r.reasons.join(', ')}`;
  };

  const covered = new Set<string>();
  const coveredClasses = new Set<string>();
  const insideCoveredClass = (e: Entry): boolean => e.parent !== undefined && coveredClasses.has(e.parent);
  const markCovered = (group: Entry[]): void => {
    for (const e of group) {
      covered.add(e.uid);
      if (e.kind === 'class') {
        coveredClasses.add(e.uid);
        for (const m of entries) if (m.parent === e.uid) covered.add(m.uid);
      }
    }
  };

  // Classes first, so a duplicated class is one finding and not one for the class plus one per method.
  const classFirst = (groups: Entry[][]): Entry[][] => [...groups.filter((g) => g[0].kind === 'class'), ...groups.filter((g) => g[0].kind !== 'class')];

  // ---- duplicate-body: the same normalized text. Parameter count is part of identity: the same body under another parameter list is another contract.
  const byHash = new Map<string, Entry[]>();
  for (const e of entries) if (e.facts.bodyHash && comparableClass(e)) push(byHash, `${e.facts.bodyHash}|${e.facts.params ? e.facts.params.length : '?'}`, e);

  for (const group of classFirst([...byHash.values()])) {
    if (group.length < 2 || group.every(insideCoveredClass)) continue;
    markCovered(group);
    // The same text under a different signature (parameter types, return type, async) is another contract for the callers, so the
    // claim is weaker: it stays a finding, but not a high-confidence one.
    const split = describeContractSplit(group.map((e) => e.facts));
    // The same text where a name stands for different imports is not the same code: the report stays, but not as a high-confidence one.
    const origins = originConflicts(group);
    const exactConfidence: Confidence = split || origins.length > 0 ? 'medium' : 'high';
    const ev = evidenceOf('exact', group, 1, 'identical-text', exactConfidence, [
      'text comparison with whitespace and comments ignored (not inside strings, templates or regular expressions): the code is the same, whether it behaves the same depends on what the names refer to',
      ...(split ? [`${split}, so they are not interchangeable without checking the types`] : []),
      ...(origins.length > 0 ? [`an imported name refers to a different module in some copies (${origins.join('; ')}), so the copies may call different functions`] : []),
    ]);
    const reuse = ev.reuse as NonNullable<DuplicateEvidence['reuse']>;
    drafts.push({
      rule: 'duplicate-body',
      severity: split || origins.length > 0 ? 'medium' : 'high',
      file: group[0].file,
      line: group[0].line,
      message: origins.length > 0
        ? `Textually identical implementation, but imported names refer to different modules, so it may not behave the same (whitespace- and comment-normalized text match, not a semantic comparison): ${group.slice(0, 4).map(place).join(', ')}`
        : `Textually identical implementation (whitespace- and comment-normalized text match, not a semantic comparison): ${group.slice(0, 4).map(place).join(', ')}`,
      key: `duplicate-body|${group.map((e) => e.key).sort(compareText).join(',')}`,
      confidence: exactConfidence,
      method: 'exact-text-match',
      evidence: [`${group.length} functions have the same body once whitespace and comments are ignored`, ...(split ? [`confidence lowered: ${split}`] : []), ...origins.map((o) => `confidence lowered: ${o.startsWith("'") ? 'imported name ' : ''}${o}`), ...group.slice(0, 6).map(place), reuseLine(ev)],
      remediation: origins.length > 0
        ? `Check what the imported names refer to in each copy before consolidating; if they are the same function, keep ${reuse.location.name} (${reuse.location.file}:${reuse.location.line}; ${reuse.reasons.join(', ')}) and import it from the other places.`
        : `Keep ${reuse.location.name} (${reuse.location.file}:${reuse.location.line}; ${reuse.reasons.join(', ')}) and import it from the other places.`,
      duplicate: ev,
    });
  }

  // ---- Inheritance between the entries of a group. A subclass and its base, or two implementations of one interface, share a shape on
  // purpose (the shared shape is the contract), so such a pair is expected to match. It takes the declared heritage of both classes:
  // two classes that merely both extend something are not related unless they share an ancestor.
  const infoByPath = new Map(input.files.map((f) => [f.path, f]));
  type TypeDecl = { info: FileInfo; signature: string; members: string[] };
  const typeDecls = new Map<string, TypeDecl>();
  for (const info of input.files) {
    for (const sym of info.symbols) {
      if (sym.kind !== 'class' && sym.kind !== 'interface') continue;
      for (const name of new Set([sym.name, sym.exportName])) if (name) typeDecls.set(`${info.path}#${name}`, { info, signature: sym.signature, members: (sym.members ?? []).map((m) => m.name) });
    }
  }

  // The names in the `extends` and `implements` clauses (TypeScript) or the base list (Python), without type arguments.
  const stripAngles = (text: string): string => {
    let depth = 0;
    let out = '';
    for (const ch of text) {
      if (ch === '<') depth++;
      else if (ch === '>' && depth > 0) depth--;
      else if (depth === 0) out += ch;
    }
    return out;
  };
  const heritageRefs = (info: FileInfo, signature: string): string[] => {
    const refs: string[] = [];
    if (info.lang === 'python') {
      const bases = /^class\s+[A-Za-z_]\w*\s*\(([^)]*)\)/.exec(signature)?.[1] ?? '';
      for (const part of bases.split(',')) if (!part.includes('=')) refs.push(part.trim());
    } else {
      const header = stripAngles(signature).split('{')[0];
      for (const clause of header.split(/\b(?:extends|implements)\b/).slice(1)) for (const part of clause.split(',')) refs.push(part.trim());
    }
    return refs.map((r) => /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/.exec(r)?.[0] ?? '').filter(Boolean);
  };

  // Follow `name` exported by `file` through re-exports to the file that declares it, so `import { Base } from './index'` and
  // `import { Base } from './base'` name the same class.
  const declaredAt = (file: string, name: string, seenPairs: Set<string>, depth: number): string | undefined => {
    if (typeDecls.has(`${file}#${name}`)) return `${file}#${name}`;
    const marker = `${file}\0${name}`;
    if (seenPairs.has(marker) || depth > 24) return undefined;
    seenPairs.add(marker);
    const info = infoByPath.get(file);
    for (const re of info?.reexports ?? []) {
      const star = re.exported === '*';
      if (!(re.exported === name || (star && name !== 'default')) || (re.imported === '*' && !star)) continue;
      const next = star ? name : re.imported;
      for (const target of input.importTargets(info as FileInfo, { source: re.source, names: [next], line: 0, kind: 'reexport', typeOnly: false })) {
        const found = target === file ? undefined : declaredAt(target, next, seenPairs, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };

  // A name in a heritage clause as an identity that two files agree on. Type-only imports count: `import type { Shape }` is the usual
  // way an interface is imported. A name that is neither imported nor declared in the file is taken as written (a global such as Error).
  const refKey = (info: FileInfo, ref: string): string => {
    const dot = ref.indexOf('.');
    const first = dot === -1 ? ref : ref.slice(0, dot);
    const member = dot === -1 ? undefined : ref.slice(dot + 1);
    for (const imp of info.imports) {
      const bindings = imp.bindings ?? imp.names.map((n) => ({ local: n, imported: n }));
      const binding = bindings.find((b) => b.local === first);
      if (!binding) continue;
      const wanted = member !== undefined && binding.imported !== '*' ? `${binding.imported}.${member}` : (member ?? binding.imported);
      const targets = [...input.importTargets(info, imp)].sort(compareText);
      if (targets.length === 1) return declaredAt(targets[0], wanted, new Set(), 0) ?? `${targets[0]}#${wanted}`;
      return `${imp.source.startsWith('.') ? `unresolved:${dirOf(info.path)}` : 'package:'}${imp.source}#${wanted}`;
    }
    return member === undefined && typeDecls.has(`${info.path}#${ref}`) ? `${info.path}#${ref}` : `global:${ref}`;
  };

  // Everything a class or interface inherits from, directly or through other declarations in the project, as identities.
  const ancestorMemo = new Map<string, Set<string>>();
  const ancestorsOf = (key: string, decl: TypeDecl | undefined, stack: Set<string>): Set<string> => {
    const known = ancestorMemo.get(key);
    if (known) return known;
    const out = new Set<string>();
    if (decl && !stack.has(key) && stack.size < 32) {
      stack.add(key);
      for (const ref of heritageRefs(decl.info, decl.signature)) {
        const parent = refKey(decl.info, ref);
        out.add(parent);
        for (const up of ancestorsOf(parent, typeDecls.get(parent), stack)) out.add(up);
      }
      stack.delete(key);
      if (stack.size === 0) ancestorMemo.set(key, out);
    }
    return out;
  };
  const classByUid = new Map<string, Entry>();
  for (const e of entries) if (e.kind === 'class') classByUid.set(e.uid, e);
  const selfKeys = (c: Entry): string[] => [...new Set([`${c.file}#${c.name}`, ...(c.exportName ? [`${c.file}#${c.exportName}`] : [])])];
  const ancestorsOfClass = (c: Entry): Set<string> => {
    const decl = typeDecls.get(selfKeys(c)[0]);
    return ancestorsOf(selfKeys(c)[0], decl ?? (c.signature ? { info: c.info, signature: c.signature, members: (c.facts.members ?? []).map((m) => m.name) } : undefined), new Set());
  };
  // What a type declares, as far as the extractors recorded it: the methods with bodies (`members`) and the names listed in the
  // signature (`class X extends Y { a, b }`, `interface X { a, b }`), which covers interface and abstract members. A list that the
  // extractor cut short (it ends in an ellipsis) cannot rule a name out, so a name missing from a cut list counts as declared.
  const declaredMemo = new Map<string, { names: Set<string>; cut: boolean }>();
  const declaredBy = (key: string): { names: Set<string>; cut: boolean } => {
    const known = declaredMemo.get(key);
    if (known) return known;
    const decl = typeDecls.get(key);
    const names = new Set<string>(decl?.members ?? []);
    let cut = false;
    if (decl) {
      const open = decl.signature.indexOf('{');
      const close = decl.signature.lastIndexOf('}');
      if (open !== -1 && close > open) {
        for (const part of decl.signature.slice(open + 1, close).split(',')) {
          const name = part.trim();
          if (name === '…') cut = true;
          else if (name) names.add(name);
        }
      }
    }
    // The TypeScript extractor does not record `abstract total(): number;` (no body, no entry in the signature list), so what an
    // abstract class declares is not fully known: it is treated like a cut list.
    if (decl && /(?:^|\s)abstract\s+class\b/.test(decl.signature)) cut = true;
    // Members of well-known builtin bases that a subclass really overrides. Any other unresolved name declares nothing we can see.
    for (const name of BUILTIN_MEMBERS[key.replace(/^global:/, '')] ?? []) if (!decl && key.startsWith('global:')) names.add(name);
    const out = { names, cut };
    declaredMemo.set(key, out);
    return out;
  };
  const declares = (key: string, name: string): boolean => {
    const d = declaredBy(key);
    return d.names.has(name) || d.cut;
  };
  const typeName = (key: string): string => key.slice(Math.max(key.lastIndexOf('#'), key.indexOf(':')) + 1);
  const isInterface = (key: string): boolean => {
    const decl = typeDecls.get(key);
    return decl !== undefined && /^(?:export\s+)?(?:declare\s+)?interface\b/.test(decl.signature);
  };
  const commonAncestors = (a: Entry, b: Entry): string[] => {
    const up = ancestorsOfClass(a);
    const down = ancestorsOfClass(b);
    return [...up].filter((k) => down.has(k)).sort(compareText);
  };
  // `a` is declared in a subclass of `b`'s class (or the reverse): the descendant's member is an override of the ancestor's one.
  const isDescendant = (sub: Entry, base: Entry): boolean => selfKeys(base).some((k) => ancestorsOfClass(sub).has(k));
  // Whether a class declares a method of that name itself: a member with a body, or a name its signature lists (an abstract member).
  const classDeclares = (c: Entry, name: string): boolean => (c.facts.members ?? []).some((m) => m.name === name) || selfKeys(c).some((k) => declares(k, name));
  // Why two classes, or two same-named methods of two classes, match by design; undefined when nothing in the inheritance says so.
  // A shared ancestor is not enough: it has to declare the member (a method, or for whole classes at least one method both have).
  const inheritanceReason = (a: Entry, b: Entry): string | undefined => {
    if (a.uid === b.uid) return undefined;
    if (a.kind === 'class' && b.kind === 'class') {
      const mine = new Set((b.facts.members ?? []).map((m) => m.name));
      const shared = (a.facts.members ?? []).map((m) => m.name).filter((n) => mine.has(n));
      // A subclass that has the same shape as its base is an override only through the methods the base declares and the subclass redefines;
      // a base that declares nothing the subclass has (an empty base, or different methods) gives no reason for the match.
      const overridden = (sub: Entry, base: Entry): string | undefined => (isDescendant(sub, base) ? shared.find((n) => classDeclares(base, n)) : undefined);
      const downA = overridden(a, b);
      if (downA) return `${a.name} extends ${b.name} and overrides ${downA}`;
      const downB = overridden(b, a);
      if (downB) return `${b.name} extends ${a.name} and overrides ${downB}`;
      for (const k of commonAncestors(a, b)) {
        const hit = shared.find((n) => declares(k, n));
        if (hit) return `${a.name} and ${b.name} both ${isInterface(k) ? 'implement' : 'inherit'} ${typeName(k)}, which declares ${hit}`;
      }
      return undefined;
    }
    if (a.kind !== 'method' || b.kind !== 'method' || a.base !== b.base || !a.parent || !b.parent || a.parent === b.parent) return undefined;
    const ca = classByUid.get(a.parent);
    const cb = classByUid.get(b.parent);
    if (!ca || !cb) return undefined;
    // A direct or multi-level override needs the ancestor to declare the method; an ancestor that does not is no reason for the match.
    if (isDescendant(ca, cb) && classDeclares(cb, a.base)) return `${a.name} overrides ${b.name}`;
    if (isDescendant(cb, ca) && classDeclares(ca, a.base)) return `${b.name} overrides ${a.name}`;
    for (const k of commonAncestors(ca, cb)) {
      if (declares(k, a.base)) return `${ca.name} and ${cb.name} both ${isInterface(k) ? 'implement' : 'override'} ${a.base} declared by ${typeName(k)}`;
    }
    return undefined;
  };
  // The members of a group that match at least one member they are not related to, and the related pairs that were set aside (with why).
  const unrelatedMembers = (group: Entry[]): { members: Entry[]; related: [Entry, Entry, string][] } => {
    if (!group.some((e) => e.heritage)) return { members: group, related: [] };
    const keep = new Set<string>();
    const pairs: [Entry, Entry, string][] = [];
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const why = inheritanceReason(group[i], group[j]);
        if (why) pairs.push([group[i], group[j], why]);
        else {
          keep.add(group[i].uid);
          keep.add(group[j].uid);
        }
      }
    }
    return { members: group.filter((e) => keep.has(e.uid)), related: pairs };
  };

  // ---- similar-structure: the same syntax tree after renaming locals and normalizing literals. Parameters are part of the tree.
  const byStruct = new Map<string, Entry[]>();
  for (const e of entries) if (e.facts.structHash && comparableClass(e)) push(byStruct, e.facts.structHash, e);

  for (const whole of classFirst([...byStruct.values()])) {
    if (whole.length < 2 || whole.every((e) => covered.has(e.uid)) || whole.every(insideCoveredClass)) continue;
    // Subclasses and implementations of one base type, and their overriding methods, share a shape by design (the same shape is the contract).
    // That holds for a pair that is related by inheritance, not for any two classes that happen to have a heritage clause: the members
    // left are the ones that match something they are not related to, and a group with fewer than two of them is not reported.
    const { members: group, related: setAside } = unrelatedMembers(whole);
    if (group.length < 2) continue;
    markCovered(group);
    const reasons: string[] = [];
    if (group.length > MAX_SIMILAR_GROUP) reasons.push(`${group.length} functions share this shape, which is more often a convention or generated boilerplate than a mistake`);
    if (group.some((e) => e.facts.jsx)) reasons.push('UI components are often deliberately parallel');
    if (group.some((e) => e.facts.registered)) reasons.push('a decorator registers it with a framework');
    if (group.some((e) => input.genericNames.has(e.base) || input.isFrameworkFile(e.file))) reasons.push('framework entry points share a shape by convention');
    if (group.some((e) => input.isRuntimeDir(e.file))) reasons.push('adapters, handlers and strategies are often deliberately parallel');
    // Type annotations are not part of the shape, so a different contract has to be checked separately.
    const contractSplit = describeContractSplit(group.map((e) => e.facts));
    if (contractSplit) reasons.push(contractSplit);
    const origins = originConflicts(group);
    if (origins.length > 0) reasons.push(`an imported name refers to a different module in some copies (${origins.join('; ')})`);
    const confidence: Confidence = reasons.length > 0 ? 'low' : 'medium';
    const inherited = setAside.length > 0 ? `${setAside.length} pair(s) in this group are related by inheritance and match by design, so the finding is about the others: ${setAside.slice(0, 3).map(([x, y, why]) => `${x.name} and ${y.name} (${why})`).join('; ')}` : undefined;
    const ev = evidenceOf('structural', group, 1, 'identical-structure', confidence, ['same syntax tree is not the same behaviour: literal values, local names and type annotations were ignored', ...reasons, ...(inherited ? [inherited] : [])]);
    const reuse = ev.reuse as NonNullable<DuplicateEvidence['reuse']>;
    drafts.push({
      rule: 'similar-structure',
      severity: confidence === 'low' ? 'low' : 'medium',
      file: group[0].file,
      line: group[0].line,
      message: `Structurally similar implementation (same syntax tree after renaming local variables and normalizing literals; not a semantic comparison): ${group.slice(0, 4).map(place).join(', ')}`,
      key: `similar-structure|${group.map((e) => e.key).sort(compareText).join(',')}`,
      confidence,
      method: 'normalized-structure-match',
      evidence: [
        `${group.length} functions have the same syntax tree shape (at least 40 tokens)`,
        'local names, literal values and type annotations were ignored; called functions and property names were not',
        ...group.slice(0, 6).map(place),
        ...reasons.map((r) => `confidence lowered: ${r}`),
        ...(inherited ? [inherited] : []),
        reuseLine(ev),
      ],
      remediation: `Compare the listed functions; if they do the same job, keep ${reuse.location.name} (${reuse.location.file}:${reuse.location.line}; ${reuse.reasons.join(', ')}) and call it from the others, parameterizing what differs.`,
      duplicate: ev,
    });
  }

  // ---- near-duplicate: overlap of normalized token shingles. Weaker evidence than a shape match, so it is always low confidence.
  const candidates = entries.filter((e) => e.facts.sketch && (e.facts.tokens ?? 0) >= NEAR_MIN_TOKENS && !conventional(e) && e.kind !== 'class');
  if (candidates.length > MAX_ENTRIES_FOR_NEAR) {
    input.onLimit?.(`near-duplicate detection was skipped: ${candidates.length} comparable functions exceed the limit of ${MAX_ENTRIES_FOR_NEAR}; exact and structural duplicates were still checked`);
  }
  // Pairs the near-duplicate rule judged similar enough, reported or cut by a limit: repeated-logic leaves them to it.
  const nearPairs = new Set<string>();
  if (candidates.length >= 2 && candidates.length <= MAX_ENTRIES_FOR_NEAR) {
    const index = new Map<number, number[]>();
    candidates.forEach((e, i) => {
      for (const v of e.facts.sketch as number[]) {
        const list = index.get(v);
        if (list) list.push(i);
        else index.set(v, [i]);
      }
    });
    const shared = new Map<number, number>();
    for (const list of index.values()) {
      if (list.length < 2 || list.length > COMMON_SHINGLE) continue;
      for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) shared.set(list[x] * MAX_ENTRIES_FOR_NEAR + list[y], (shared.get(list[x] * MAX_ENTRIES_FOR_NEAR + list[y]) ?? 0) + 1);
    }

    type Pair = { a: Entry; b: Entry; score: number; estimated: boolean };
    const pairs: Pair[] = [];
    for (const code of shared.keys()) {
      const a = candidates[Math.floor(code / MAX_ENTRIES_FOR_NEAR)];
      const b = candidates[code % MAX_ENTRIES_FOR_NEAR];
      if (a.uid === b.uid || (covered.has(a.uid) && covered.has(b.uid))) continue;
      if (a.facts.structHash && a.facts.structHash === b.facts.structHash) continue;
      if (a.facts.bodyHash && a.facts.bodyHash === b.facts.bodyHash) continue;
      // A method and the class it belongs to, or two methods that override or implement one declared method, are polymorphism and overrides.
      if (a.parent && a.parent === b.parent) continue;
      if (a.kind === 'method' && b.kind === 'method' && a.base === b.base && (a.heritage || b.heritage) && inheritanceReason(a, b)) continue;
      // Another number of parameters is another contract.
      const params = compareParameters(a.facts.params, b.facts.params);
      if (params.verdict === 'count-differs' || params.verdict === 'unknown') continue;
      const { score, estimated } = sketchSimilarity(a.facts.sketch as number[], b.facts.sketch as number[]);
      if (score >= input.nearThreshold) pairs.push({ a, b, score, estimated });
    }
    for (const p of pairs) nearPairs.add(pairKey(p.a, p.b));
    pairs.sort((p, q) => q.score - p.score || compareText(p.a.uid, q.a.uid) || compareText(p.b.uid, q.b.uid));

    const used = new Map<string, number>();
    let emitted = 0;
    let beyondTotal = 0;
    let beyondPerEntry = 0;
    for (const { a, b, score, estimated } of pairs) {
      if (emitted >= MAX_NEAR_FINDINGS) {
        beyondTotal++;
        continue;
      }
      if ((used.get(a.uid) ?? 0) >= MAX_PER_ENTRY || (used.get(b.uid) ?? 0) >= MAX_PER_ENTRY) {
        beyondPerEntry++;
        continue;
      }
      used.set(a.uid, (used.get(a.uid) ?? 0) + 1);
      used.set(b.uid, (used.get(b.uid) ?? 0) + 1);
      emitted++;
      const group = [a, b].sort((p, q) => compareText(p.file, q.file) || p.line - q.line);
      const ev = evidenceOf('near', group, round(score), estimated ? 'token-overlap-estimated' : 'token-overlap-exact', 'low', [
        'similar is not equivalent: the overlap is measured on normalized syntax, and the differences below may be exactly what each function is for',
        ...(estimated ? ['the score is an estimate from a sampled sketch of the larger function, accurate to a few hundredths'] : []),
        ...(group.some((e) => input.isRuntimeDir(e.file)) ? ['one of them is in a directory where parallel implementations are common (adapters, handlers, strategies)'] : []),
      ]);
      const difference = describeDifferences(ev.comparisons[0]);
      drafts.push({
        rule: 'near-duplicate',
        severity: 'low',
        file: group[0].file,
        line: group[0].line,
        message: `Near-duplicate, not a confirmed duplicate (similarity ${score.toFixed(2)}, ${estimated ? 'estimated ' : ''}overlap of normalized syntax): ${group.map(place).join(', ')}`,
        key: `near-duplicate|${group.map((e) => e.key).sort(compareText).join(',')}`,
        confidence: 'low',
        method: 'token-similarity',
        evidence: [`similarity ${score.toFixed(2)} (threshold ${input.nearThreshold}) between ${place(group[0])} and ${place(group[1])}`, ...difference.map((d) => `difference: ${d}`), reuseLine(ev)],
        remediation: REMEDIATION['near-duplicate'],
        duplicate: ev,
      });
    }
    if (beyondTotal > 0) input.onLimit?.(`near-duplicate results were cut at ${MAX_NEAR_FINDINGS} findings: ${beyondTotal} further similar pair(s) above the threshold are not listed`);
    if (beyondPerEntry > 0) input.onLimit?.(`near-duplicate results list at most ${MAX_PER_ENTRY} pairs per function: ${beyondPerEntry} further similar pair(s) are not listed`);
  }

  // ---- repeated-logic: the same run of consecutive statements inside two different functions that are not duplicates of each other.
  // Works only from the window hashes the extractors stored (see blockWindows in util.ts): a window is a run of WINDOW_STATEMENTS
  // statements with every name the function declares (parameters and variables) renamed by order of use, literals normalized and every other name kept. Only a hint:
  // it never says the functions behave alike, and it never names an implementation to reuse.
  const repeatable = entries.filter((e) => e.kind !== 'class' && !conventional(e));
  const withWindows = repeatable.filter((e) => (e.facts.windows?.length ?? 0) > 0);
  const truncated = repeatable.filter((e) => e.facts.windowsTruncated);
  if (truncated.length > 0) {
    input.onLimit?.(`repeated-logic looked only at the first statements of ${truncated.length} long function(s) (more than the ${MAX_WINDOWS} runs or the statements read per function), so repeated logic later in them was not searched for`);
  }

  type Occurrence = { e: Entry; w: BlockWindow };
  const byWindow = new Map<string, Occurrence[]>();
  for (const e of withWindows) for (const w of e.facts.windows as BlockWindow[]) push(byWindow, w.h, { e, w });

  type Match = { a: Occurrence; b: Occurrence };
  type PairMatches = { a: Entry; b: Entry; matches: Match[] };
  const pairMatches = new Map<string, PairMatches>();
  const alreadyReported = (a: Entry, b: Entry): boolean =>
    Boolean(a.facts.bodyHash && a.facts.bodyHash === b.facts.bodyHash) || Boolean(a.facts.structHash && a.facts.structHash === b.facts.structHash) || nearPairs.has(pairKey(a, b));
  const comparable = (a: Entry, b: Entry): boolean => {
    if (a.uid === b.uid) return false;
    // Another language family shares no code; the hashes cannot meet by accident except through node names the grammars happen to share.
    if ((a.info.lang === 'python') !== (b.info.lang === 'python')) return false;
    // Overrides of one declared method are the same operation on purpose.
    if (a.kind === 'method' && b.kind === 'method' && a.base === b.base && (a.heritage || b.heritage) && inheritanceReason(a, b)) return false;
    return !alreadyReported(a, b);
  };

  let crowded = 0;
  let pairBudgetHit = false;
  for (const h of [...byWindow.keys()].sort(compareText)) {
    const occurrences = byWindow.get(h) as Occurrence[];
    const perEntry = new Map<string, Occurrence[]>();
    for (const o of occurrences) push(perEntry, o.e.uid, o);
    if (perEntry.size < 2) continue;
    if (perEntry.size > MAX_BLOCK_GROUP) {
      crowded++;
      continue;
    }
    const owners = [...perEntry.values()].sort((p, q) => compareText(p[0].e.uid, q[0].e.uid));
    for (let x = 0; x < owners.length; x++) {
      for (let y = x + 1; y < owners.length; y++) {
        const a = owners[x][0].e;
        const b = owners[y][0].e;
        if (!comparable(a, b)) continue;
        const key = pairKey(a, b);
        let record = pairMatches.get(key);
        if (!record) {
          if (pairMatches.size >= MAX_REPEATED_PAIRS) {
            pairBudgetHit = true;
            continue;
          }
          record = { a, b, matches: [] };
          pairMatches.set(key, record);
        }
        // The n-th occurrence of a window in one function is matched with the n-th in the other.
        for (let i = 0; i < Math.min(owners[x].length, owners[y].length); i++) record.matches.push({ a: owners[x][i], b: owners[y][i] });
      }
    }
  }
  if (crowded > 0) input.onLimit?.(`repeated-logic did not report ${crowded} block(s) shared by more than ${MAX_BLOCK_GROUP} functions, which is more often a convention or an idiom than a copy`);
  if (pairBudgetHit) input.onLimit?.(`repeated-logic stopped collecting function pairs at ${MAX_REPEATED_PAIRS}; further pairs that share a block are not listed`);

  type Block = { a: Entry; b: Entry; aFrom: number; aTo: number; bFrom: number; bTo: number; hashes: string[] };
  const blocks: Block[] = [];
  for (const record of [...pairMatches.values()].sort((p, q) => compareText(p.a.uid, q.a.uid) || compareText(p.b.uid, q.b.uid))) {
    // Orient the pair the way findings are listed: by file and line, then by identity.
    const swap = compareText(record.a.file, record.b.file) > 0 || (record.a.file === record.b.file && (record.a.line > record.b.line || (record.a.line === record.b.line && compareText(record.a.uid, record.b.uid) > 0)));
    const [first, second] = swap ? [record.b, record.a] : [record.a, record.b];
    const matches = record.matches.map((m) => (swap ? { a: m.b, b: m.a } : m)).sort((p, q) => p.a.w.line - q.a.w.line || p.b.w.line - q.b.w.line || compareText(p.a.w.h, q.a.w.h));
    let current: Block | undefined;
    for (const { a, b } of matches) {
      // Windows of consecutive statements overlap; windows that overlap on both sides are one repeated run.
      if (current && a.w.line <= current.aTo && b.w.line <= current.bTo && b.w.line >= current.bFrom) {
        current.aTo = Math.max(current.aTo, a.w.end);
        current.bTo = Math.max(current.bTo, b.w.end);
        current.hashes.push(a.w.h);
        continue;
      }
      current = { a: first, b: second, aFrom: a.w.line, aTo: a.w.end, bFrom: b.w.line, bTo: b.w.end, hashes: [a.w.h] };
      blocks.push(current);
    }
  }

  // The longest runs first, so the cap keeps the strongest hints; ties are broken by identity, never by hash-map order.
  blocks.sort((p, q) => q.hashes.length - p.hashes.length || (q.aTo - q.aFrom) - (p.aTo - p.aFrom) || compareText(p.a.uid, q.a.uid) || compareText(p.b.uid, q.b.uid) || p.aFrom - q.aFrom);
  const seenIdentity = new Map<string, number>();
  let beyondRepeated = 0;
  let emittedRepeated = 0;
  for (const block of blocks) {
    if (emittedRepeated >= MAX_REPEATED_FINDINGS) {
      beyondRepeated++;
      continue;
    }
    emittedRepeated++;
    const { a, b } = block;
    const signature = block.hashes.join('+');
    const base = `repeated-logic|${[a.key, b.key].sort(compareText).join(',')}|${signature}`;
    const n = seenIdentity.get(base) ?? 0;
    seenIdentity.set(base, n + 1);
    const span = (e: Entry, from: number, to: number): string => `${e.name} (${e.file}:${from}-${to})`;
    const locations: DuplicateLocation[] = [
      { ...locationOf(a), line: block.aFrom, end: block.aTo },
      { ...locationOf(b), line: block.bFrom, end: block.bTo },
    ];
    const caveats = [
      'a run of consecutive statements was compared after every name the function declares (parameters and variables, inside or outside the run) was renamed by order of use and literal values were normalized: behaviour was not compared',
      'called functions, imported and global names and member names were compared as written; renamed variables were matched by where they are used, not by what they hold, so a different value, message or argument order can hide behind the same shape',
      'the functions differ outside the block, so this is a shared fragment and not a duplicate function',
      ...[a, b].filter((e) => e.facts.windowsTruncated).map((e) => `${e.name} is long: only part of it was searched for repeated logic, so more shared blocks may exist`),
      ...[a, b].filter((e) => e.info.parse).map((e) => `${e.file} has syntax errors, so the statements read from it may be incomplete`),
      ...([a, b].some((e) => input.isRuntimeDir(e.file)) ? ['one of them is in a directory where parallel implementations are common (adapters, handlers, strategies)'] : []),
    ];
    const ev: DuplicateEvidence = { detection: 'repeated', similarity: 1, similarityMethod: 'identical-block', confidence: 'low', locations, comparisons: [], caveats };
    drafts.push({
      rule: 'repeated-logic',
      severity: 'low',
      file: a.file,
      line: block.aFrom,
      message: `Repeated logic, not a confirmed duplicate (the same run of consecutive statements after renaming local variables and normalizing literals; the rest of each function differs): ${span(a, block.aFrom, block.aTo)}, ${span(b, block.bFrom, block.bTo)}`,
      key: n === 0 ? base : `${base}#${n}`,
      confidence: 'low',
      method: 'normalized-structure-match',
      evidence: [
        `${a.name} and ${b.name} contain the same run of statements (${block.hashes.length} overlapping window${block.hashes.length === 1 ? '' : 's'} of ${WINDOW_STATEMENTS} statements match)`,
        `${place(a)}: lines ${block.aFrom}-${block.aTo}`,
        `${place(b)}: lines ${block.bFrom}-${block.bTo}`,
        'names the function declares (parameters and variables), literal values and type annotations were ignored; called functions, imported and global names and member names were not',
        'the functions are not exact, structural or near duplicates of each other, so no whole-function reuse is suggested',
      ],
      remediation: REMEDIATION['repeated-logic'],
      duplicate: ev,
    });
  }
  if (beyondRepeated > 0) input.onLimit?.(`repeated-logic results were cut at ${MAX_REPEATED_FINDINGS} findings: ${beyondRepeated} further shared block(s) are not listed`);

  // ---- redundant-wrapper: the whole body forwards the function's own parameters, unchanged, to one other function.
  const functions = new Map<string, Map<string, Entry[]>>();
  for (const e of entries) {
    if (e.kind !== 'function') continue;
    const perFile = functions.get(e.file) ?? new Map<string, Entry[]>();
    push(perFile, e.name, e);
    functions.set(e.file, perFile);
  }

  type Resolved = { entry?: Entry; how: string; global?: true };
  const fileByPath = new Map(input.files.map((f) => [f.path, f]));
  const MAX_REEXPORT_DEPTH = 24;

  // Follow `name` as exported by `file` to the function that defines it: the file's own export (a declaration, an `export { a as b }`
  // alias or a default export), then re-exports (`export { a as b } from`, `export * from`, a Python `__init__` import), through as many
  // barrels as there are. A visited set stops cycles, a depth limit stops chains that are not cycles but are absurdly long.
  type Found = { entries: Entry[]; via: string[]; incomplete?: string };
  const defineExport = (file: string, name: string, seenPairs: Set<string>, depth: number, via: string[]): Found => {
    const marker = `${file}\0${name}`;
    if (seenPairs.has(marker)) return { entries: [], via };
    if (depth > MAX_REEXPORT_DEPTH) return { entries: [], via, incomplete: `the re-export chain is longer than ${MAX_REEXPORT_DEPTH} files` };
    seenPairs.add(marker);
    const own = [...(functions.get(file)?.values() ?? [])].flat().filter((e) => e.exportName === name);
    if (own.length > 0) return { entries: own, via };
    const info = fileByPath.get(file);
    const result: Found = { entries: [], via };
    for (const re of info?.reexports ?? []) {
      const star = re.exported === '*';
      if (!(re.exported === name || (star && name !== 'default'))) continue;
      const next = star || re.imported === '*' ? name : re.imported;
      if (re.imported === '*' && !star) continue; // `export * as ns from`: a namespace object, not a function
      const targets = input.importTargets(info as FileInfo, { source: re.source, names: [next], line: 0, kind: 'reexport', typeOnly: false });
      for (const target of targets) {
        if (target === file) continue;
        const sub = defineExport(target, next, seenPairs, depth + 1, [...via, target]);
        result.entries.push(...sub.entries);
        if (sub.entries.length > 0 && sub.via.length > result.via.length) result.via = sub.via;
        if (sub.incomplete) result.incomplete = sub.incomplete;
      }
    }
    return result;
  };

  const resolveCallee = (wrapper: Entry, callee: string): Resolved => {
    const dot = callee.indexOf('.');
    // `ns.fn`: only a namespace (JS) or module (Python) import can be matched to a function; any other object is a method call.
    const localName = dot === -1 ? callee : callee.slice(0, dot);
    const member = dot === -1 ? undefined : callee.slice(dot + 1);
    const local = member === undefined ? (functions.get(wrapper.file)?.get(callee) ?? []) : [];
    if (local.length === 1 && local[0] !== wrapper) return { entry: local[0], how: 'defined in the same file' };
    if (local.length > 1) return { how: `${callee} is declared more than once in the file, so the call cannot be matched to one of them` };

    let anyBinding = false;
    for (const imp of wrapper.info.imports) {
      if (imp.typeOnly) continue;
      // Bindings say which local name is which import. An import from an older result has none, so the bare imported names stand in.
      const bound = imp.bindings ?? (member === undefined && imp.names.includes(callee) ? [{ local: callee, imported: callee }] : []);
      const binding = bound.find((b) => b.local === localName);
      if (!binding) continue;
      anyBinding = true;
      if (member === undefined && binding.imported === '*') return { how: `${callee} is a namespace import called directly, not a function this scan indexed` };
      if (member !== undefined && binding.imported !== '*') return { global: true, how: `${localName} is imported by name, so ${callee} is a method call on an imported value, not on a module` };
      const wanted = member ?? binding.imported;
      const targets = input.importTargets(wrapper.info, imp);
      const found: Entry[] = [];
      let incomplete: string | undefined;
      let via: string[] = [];
      for (const target of targets) {
        const f = defineExport(target, wanted, new Set(), 0, [target]);
        found.push(...f.entries);
        if (f.entries.length > 0) via = f.via;
        if (f.incomplete) incomplete = f.incomplete;
      }
      const distinct = [...new Set(found)];
      const alias = binding.imported !== localName && binding.imported !== '*' ? ` as '${localName}'` : '';
      if (distinct.length === 1 && distinct[0] !== wrapper) {
        const chain = via.length > 1 ? `, through ${via.slice(0, -1).join(' → ')}` : '';
        return { entry: distinct[0], how: `imported${member !== undefined ? ` as ${callee} from the module` : alias ? ` as '${binding.imported}'${alias}` : ''} from ${distinct[0].file}${chain}` };
      }
      if (distinct.length > 1) return { how: `${wanted} is exported by more than one file reachable from '${imp.source}', so the call cannot be matched to one of them` };
      return { how: incomplete ?? `${wanted} is imported from '${imp.source}', which is a package, a re-export that could not be followed or something this scan did not index as a function` };
    }
    if (member !== undefined && !anyBinding) return { global: true, how: `${localName} is not an imported module, so ${callee} is a method call and not a plain forward` };
    return { global: true, how: `${callee} is not defined in the file or imported by name (a global or builtin such as String or parseInt is usually a conversion, not a redundant call)` };
  };

  for (const w of entries) {
    const callee = w.facts.forwards?.callee;
    if (!callee || conventional(w) || input.isRuntimeDir(w.file)) continue;
    const resolved = resolveCallee(w, callee);
    // A global or builtin (String, Number, parseInt, ...) changes the type of its argument: that is an adapter, and there is nothing indexed to compare.
    if (resolved.global) continue;
    const target = resolved.entry;
    // What was compared and found equal, and what could not be compared because a fact is missing. Only the first list may be
    // stated as a match; the second is reported as a gap and lowers the confidence.
    const adapterNotes: string[] = [];
    const contractGaps: string[] = [];
    let paramsUnknown = false;
    let returnsUnverified = false;
    // A bare statement call (`g(a);`) hands back nothing. It forwards only if the wrapped function returns nothing too, and that has to be
    // visible (a void, None or never return type); an unresolved callee or one with no declared return type is not enough to call it a wrapper.
    if (w.facts.forwards?.discards && !(target && returnsNothing(target.facts.returns))) continue;

    if (target) {
      const params = compareParameters(w.facts.params, target.facts.params);
      if (params.verdict === 'count-differs') continue;
      // The wrapper narrows or widens the accepted types: it enforces a contract the wrapped function does not.
      if (params.verdict === 'types-differ') continue;
      if (w.facts.returns && target.facts.returns && w.facts.returns !== target.facts.returns) continue;
      if (w.facts.async && !target.facts.async) continue;
      // 'unknown' means one side recorded no parameter facts (an older cache, a construct that records none): that proves nothing.
      if (params.verdict === 'unknown') {
        paramsUnknown = true;
        contractGaps.push(`parameter facts are missing for ${[w, target].filter((e) => !e.facts.params).map((e) => e.name).join(' and ')}, so the parameter count and types were not compared`);
      } else {
        adapterNotes.push(`parameter count and parameter annotations match the wrapped function${params.verdict === 'renamed' ? ' (only the parameter names differ)' : ''}`);
      }
      if (w.facts.returns && target.facts.returns) {
        adapterNotes.push('declared return type matches the wrapped function');
      } else {
        returnsUnverified = true;
        const missing = [w, target].filter((e) => !e.facts.returns).map((e) => e.name);
        contractGaps.push(`return types were not compared: ${missing.join(' and ')} ${missing.length === 1 ? 'has' : 'have'} no declared return type`);
      }
    }

    const publicName = w.exported && w.kind === 'function';
    let confidence: Confidence;
    if (target && !publicName && target.file === w.file) confidence = 'high';
    else if (target && !publicName) confidence = 'medium';
    else confidence = 'low';
    // An uncompared contract is not a matching one. High confidence needs the whole contract compared: without parameter facts the
    // claim is only a possibility (low), and with a return type missing on either side the callers may see a different type, so it
    // cannot be high (medium at most). A resolved callee with its parameters compared still ranks above an unresolved one.
    const base = confidence;
    if (paramsUnknown) confidence = 'low';
    else if (returnsUnverified && confidence === 'high') confidence = 'medium';

    const evidence: string[] = [
      `the whole body is one call to ${callee} with the function's own ${w.facts.params?.length ?? 'listed'} parameter(s) in the same order`,
      'no default value, destructuring, reordering, added or dropped argument, explicit type argument, error handling or second statement (any of those would make it an adapter)',
      ...adapterNotes,
      ...contractGaps.map((g) => `not verified: ${g}`),
      ...(confidence !== base ? [`confidence lowered: ${contractGaps.join('; ')}`] : []),
      target ? `${callee} resolves to ${place(target)} (${resolved.how})` : `${callee} could not be resolved to an indexed function: ${resolved.how}`,
    ];
    if (publicName) evidence.push('the wrapper is exported: it may be a deliberate public alias that has to stay stable');
    if (target && target.file !== w.file && !publicName) evidence.push('the wrapped function is in another file');
    if (!target) evidence.push('the wrapped function was not compared, so types, arity and async behaviour could differ from the wrapper');

    const locations = [locationOf(w), ...(target ? [locationOf(target)] : [])];
    const ev: DuplicateEvidence = {
      detection: 'wrapper',
      similarity: 1,
      similarityMethod: 'forwarding-shape',
      confidence,
      locations,
      ...(target ? { reuse: { location: locationOf(target), reasons: [`${w.name} only calls it`] }, comparisons: [compareFacts(target.facts, w.facts, 1, locationOf(w))] } : { comparisons: [] }),
      caveats: [
        'the shape of the code was checked, not its behaviour: a wrapper can still give a stable name, a different stack trace or a deprecation path',
        ...(target ? [] : ['the callee was not resolved']),
        ...contractGaps,
      ],
    };
    drafts.push({
      rule: 'redundant-wrapper',
      severity: confidence === 'high' ? 'medium' : 'low',
      file: w.file,
      line: w.line,
      message: `${confidence === 'low' ? 'Possible redundant wrapper' : 'Redundant wrapper'}: ${w.name} only forwards its parameters to ${callee}${target ? ` (${target.file}:${target.line})` : ' (not resolved to an indexed function)'}`,
      key: `redundant-wrapper|${w.key}`,
      confidence,
      method: 'forwarding-shape',
      evidence,
      remediation: target ? `Call ${callee} (${target.file}:${target.line}) directly and delete ${w.name}, unless ${w.name} is a public name that must stay stable.` : REMEDIATION['redundant-wrapper'],
      duplicate: ev,
    });
  }

  // ---- duplicate-symbol: the same exported-or-not function or class name in several files. Said plainly as a name match only.
  const byName = new Map<string, Entry[]>();
  for (const e of entries) if ((e.kind === 'function' || e.kind === 'class') && !input.genericNames.has(e.name) && !e.name.startsWith('_')) push(byName, e.name, e);
  for (const [name, group] of byName) {
    const files = new Set(group.map((w) => w.file));
    if (files.size < 2 || !group.some((w) => w.exported) || group.every((w) => covered.has(w.uid))) continue;
    drafts.push({
      rule: 'duplicate-symbol',
      severity: 'low',
      file: group[0].file,
      line: group[0].line,
      message: `${name} is defined in ${files.size} files: ${group.slice(0, 4).map((w) => `${w.file}:${w.line}`).join(', ')} (same name only; the bodies were not found to match)`,
      key: `duplicate-symbol|${name}|${[...files].map(input.id).sort(compareText).join(',')}`,
      confidence: 'low',
      method: 'name-match',
      evidence: [`the name ${name} is declared in ${files.size} files`, 'a shared name says nothing about shared behaviour'],
      remediation: REMEDIATION['duplicate-symbol'],
    });
  }

  return drafts;
}
