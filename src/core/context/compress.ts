import { compareText } from '../../utils/text.js';
import { isRuleText } from '../ast/util.js';
import { contractOf } from '../ast/similarity.js';
import type { FileInfo, SymbolKind } from '../ast/types.js';

// Representation-only transforms for the context GuardStack prepares for an AI assistant. Everything here works on the index
// (names, signatures, doc comments and hashes) and returns new data: no function takes a path to read or write, and source files
// are never touched. Each transform reports what it removed, so the output can say what was left out and why.

export type EntryRole = 'match' | 'type' | 'helper' | 'export';

export type Entry = {
  key: string;
  file: string;
  name: string;
  line: number;
  kind: SymbolKind;
  signature: string;
  exported: boolean;
  role: EntryRole;
  doc?: string;
  notes: string[];
  bodyHash?: string;
  structHash?: string;
  // Contract facts (see contractOf): two entries with one body but another signature are different symbols, never one copy.
  params?: string[];
  returns?: string;
  async?: boolean;
  // Lower is earlier: used to prefer the copy that is listed first.
  order: number;
};

export const ROLE_RANK: Record<EntryRole, number> = { match: 0, type: 1, helper: 2, export: 3 };

// The comment text that states a safety, security or business rule, verbatim. These are never dropped by any transform.
export function rulesOf(entry: Pick<Entry, 'doc' | 'notes'>): string[] {
  const rules = [...entry.notes];
  if (entry.doc && isRuleText(entry.doc) && !rules.includes(entry.doc)) rules.unshift(entry.doc);
  return rules;
}

export type Ref = { file: string; name: string; line: number };
export type DuplicateMatch = 'identical-body' | 'same-name-same-structure';
export type DuplicateRef = Ref & { match: DuplicateMatch };
export type DuplicateGroup = { kept: Ref; suppressed: DuplicateRef[] };

const ref = (e: Pick<Entry, 'file' | 'name' | 'line'>): Ref => ({ file: e.file, name: e.name, line: e.line });
// Merging two entries because their bodies match is only safe when what callers see is the same too: the kind of symbol and its
// parameter list, parameter types, return type and async-ness. Overloads and same-bodied functions with other types stay separate.
const sameContract = (a: Entry, b: Entry): boolean => a.kind === b.kind && contractOf(a) === contractOf(b);
const sameRules = (a: Entry, b: Entry): boolean => {
  const left = rulesOf(a);
  const right = new Set(rulesOf(b));
  return left.length === right.size && left.every((r) => right.has(r));
};

// Remembers the first entry seen for every body text and every (name, syntax-tree shape), and says whether a later entry is a copy.
// Entries must be offered best first: the first one is the one that is kept. A copy is suppressed only when it carries exactly the
// rules of the kept one, because a duplicate may not be the only place a safety note is written.
export class DuplicateTracker {
  private readonly bodies = new Map<string, Entry>();
  private readonly shapes = new Map<string, Entry>();
  private readonly groups = new Map<string, DuplicateGroup>();
  private readonly also = new Map<string, DuplicateRef[]>();

  // True when `entry` is a duplicate of one already admitted; it is then recorded and must not be shown again.
  isDuplicate(entry: Entry): boolean {
    const byBody = entry.bodyHash ? this.bodies.get(entry.bodyHash) : undefined;
    const byShape = entry.structHash ? this.shapes.get(`${entry.name}\u0000${entry.structHash}`) : undefined;
    const keeper = byBody ?? byShape;
    const match: DuplicateMatch = byBody ? 'identical-body' : 'same-name-same-structure';
    if (keeper && keeper.key !== entry.key && sameContract(keeper, entry) && sameRules(keeper, entry)) {
      const item: DuplicateRef = { ...ref(entry), match };
      this.also.set(keeper.key, [...(this.also.get(keeper.key) ?? []), item]);
      const group = this.groups.get(keeper.key) ?? { kept: ref(keeper), suppressed: [] };
      group.suppressed.push(item);
      this.groups.set(keeper.key, group);
      return true;
    }
    if (entry.bodyHash && !this.bodies.has(entry.bodyHash)) this.bodies.set(entry.bodyHash, entry);
    if (entry.structHash && !this.shapes.has(`${entry.name}\u0000${entry.structHash}`)) this.shapes.set(`${entry.name}\u0000${entry.structHash}`, entry);
    return false;
  }

  alsoIn(key: string): DuplicateRef[] {
    return this.also.get(key) ?? [];
  }

  allGroups(): DuplicateGroup[] {
    return [...this.groups.values()];
  }
}

export type DuplicateResult<T extends Entry> = {
  kept: T[];
  suppressed: T[];
  groups: DuplicateGroup[];
  alsoIn: Map<string, DuplicateRef[]>;
  // Entries that are structurally similar under a different name. They stay; this is a pointer, not a removal.
  similar: Map<string, Ref[]>;
};

// Batch form: the kept entry is the match over the helper over the plain export, then the one listed first.
export function suppressDuplicates<T extends Entry>(entries: T[]): DuplicateResult<T> {
  const better = (a: T, b: T): number => ROLE_RANK[a.role] - ROLE_RANK[b.role] || a.order - b.order || compareText(a.file, b.file) || a.line - b.line;
  const tracker = new DuplicateTracker();
  const dropped = new Set<string>();
  for (const entry of [...entries].sort(better)) if (tracker.isDuplicate(entry)) dropped.add(entry.key);

  const similar = new Map<string, Ref[]>();
  const byShape = new Map<string, T[]>();
  for (const entry of entries) {
    if (entry.structHash && !dropped.has(entry.key)) byShape.set(entry.structHash, [...(byShape.get(entry.structHash) ?? []), entry]);
  }
  for (const bucket of byShape.values()) {
    if (bucket.length < 2) continue;
    for (const entry of bucket) {
      const others = bucket.filter((o) => o !== entry && o.name !== entry.name).map(ref);
      if (others.length > 0) similar.set(entry.key, others.slice(0, 3));
    }
  }

  return {
    kept: entries.filter((e) => !dropped.has(e.key)),
    suppressed: entries.filter((e) => dropped.has(e.key)),
    groups: tracker.allGroups(),
    alsoIn: new Map(entries.map((e) => [e.key, tracker.alsoIn(e.key)] as const).filter(([, v]) => v.length > 0)),
    similar,
  };
}

// A module made only of re-exports says where names are re-exported from; its own symbol list is empty, so it is shown as one line.
export function describeBarrel(file: FileInfo, maxSources = 4): string | undefined {
  if (file.reexports.length === 0 || file.symbols.some((s) => s.kind !== 'reexport')) return undefined;
  const bySource = new Map<string, string[]>();
  for (const r of file.reexports) bySource.set(r.source, [...(bySource.get(r.source) ?? []), r.imported === '*' && r.exported === '*' ? '*' : r.exported]);
  const parts = [...bySource]
    .sort((a, b) => compareText(a[0], b[0]))
    .slice(0, maxSources)
    .map(([source, names]) => `${source} (${names.slice(0, 6).join(', ')}${names.length > 6 ? `, +${names.length - 6}` : ''})`);
  const more = bySource.size - parts.length;
  return `re-exports ${parts.join(', ')}${more > 0 ? `, +${more} more modules` : ''}`;
}
