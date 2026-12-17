// Pure string helpers for reading and comparing SDDL strings, used by test/cache-state-dir-windows-acl.test.ts (Windows only) and unit-tested on every platform
// by test/acl-sddl.test.ts. Nothing here touches the file system or runs a Windows tool, so it proves how SDDL text is READ and COMPARED, not what Windows
// does to a security descriptor: that is what the Windows-only test observes.

// An SDDL string is "O:<owner>G:<group>D:<dacl flags>(ace)(ace)...S:<sacl flags>(ace)...". The sections can appear in any order. They are found by walking the
// string once, outside every parenthesis and quoted string, so that a trustee, an ACE or a conditional expression can never be mistaken for a section marker.
type Section = { tag: 'O' | 'G' | 'D' | 'S'; start: number };
const sections = (sddl: string): Section[] => {
  const found: Section[] = [];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < sddl.length; i++) {
    const c = sddl[i] as string;
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === 'O' || c === 'G' || c === 'D' || c === 'S') && sddl[i + 1] === ':') found.push({ tag: c, start: i + 2 });
  }
  return found;
};
// The text of the DACL section only (control flags and ACEs): it ends where the next section (the SACL, the owner or the group) begins, so the SACL is never
// read as part of the DACL, including when the DACL has no ACEs at all ("D:AIS:AI(AU;SA;FA;;;WD)" has an empty DACL). null when there is no DACL section.
export const daclSection = (sddl: string): string | null => {
  const all = sections(sddl);
  const at = all.findIndex((s) => s.tag === 'D');
  if (at < 0) return null;
  const next = all[at + 1];
  return sddl.slice((all[at] as Section).start, next === undefined ? undefined : next.start - 2);
};
// The ACEs of a section body in order. Parentheses are balanced, so a conditional ACE with parentheses inside its expression is one entry.
const parenGroups = (text: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let from = -1;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '(') {
      if (depth === 0) from = i;
      depth++;
    } else if (c === ')' && depth > 0 && --depth === 0) out.push(text.slice(from, i + 1));
  }
  return out;
};

// The ACEs of the DACL in their order (never those of the SACL).
export const aceList = (sddl: string): string[] => parenGroups(daclSection(sddl) ?? '');
// The same ACEs without their order, for the comparisons that do not depend on it (allow entries do not).
export const aces = (sddl: string): string[] => [...aceList(sddl)].sort();
// A deny entry: D (access denied), OD (object), XD (callback) or ZD (callback object).
export const isDeny = (ace: string): boolean => /^\((D|OD|XD|ZD);/.test(ace);
export const denyAces = (sddl: string): string[] => aceList(sddl).filter(isDeny).sort();

// The DACL control flags, in the order they are written. P = protected (inheritance from the parent is blocked); AI = auto-inherited (set by the Windows
// security APIs, and so by icacls, whenever they write a DACL); AR = auto-inherit required; NO_ACCESS_CONTROL = null DACL. Access checks evaluate the ACEs only.
export const daclFlags = (sddl: string): string[] => {
  const dacl = daclSection(sddl);
  if (dacl === null) return [];
  const open = dacl.indexOf('(');
  return dacl.slice(0, open < 0 ? undefined : open).match(/NO_ACCESS_CONTROL|AI|AR|P/g) ?? [];
};

// The entries of `a` that `b` does not account for, counting duplicates: a multiset difference. ['x','x'] minus ['x'] is ['x'].
export const addedAces = (a: string[], b: string[]): string[] => {
  const left = [...b];
  const added: string[] = [];
  for (const ace of a) {
    const at = left.indexOf(ace);
    if (at >= 0) left.splice(at, 1);
    else added.push(ace);
  }
  return added;
};

// SDDL writes a few well-known trustees as two letters. The tests use these SIDs; every other trustee is compared as the SID string.
const SDDL_ALIAS: Record<string, string> = { 'S-1-5-18': 'SY', 'S-1-5-32-544': 'BA', 'S-1-5-4': 'IU' };
const trusteeNames = (sid: string): string[] => [sid, ...(SDDL_ALIAS[sid] ? [SDDL_ALIAS[sid] as string] : [])];
// An ACE is "(type;flags;rights;object-guid;inherit-object-guid;trustee[;resource attribute])". Splitting on ';' is safe for the ACE types icacls writes.
const aceParts = (ace: string): { type: string; flags: string; trustee: string } => {
  const [type = '', flags = '', , , , trustee = ''] = ace.slice(1, -1).split(';');
  return { type, flags, trustee };
};
// ACEs that are set directly on the object (not inherited: the inherited-ACE flag "ID" is absent) for one of the given trustees, and optionally of one type.
export const explicitAcesFor = (sddl: string, sids: string[], type?: 'allow' | 'deny'): string[] => {
  const names = new Set(sids.flatMap(trusteeNames));
  return aceList(sddl).filter((ace) => {
    const { flags, trustee } = aceParts(ace);
    if (flags.includes('ID') || !names.has(trustee)) return false;
    return type === undefined || (type === 'deny') === isDeny(ace);
  });
};
// ACEs that were INHERITED from a parent (the inherited-ACE flag "ID" is present) for one of the given trustees. Seeing one on a child is how a test observes that a
// change made on a parent reached that child.
export const inheritedAcesFor = (sddl: string, sids: string[]): string[] => {
  const names = new Set(sids.flatMap(trusteeNames));
  return aceList(sddl).filter((ace) => {
    const { flags, trustee } = aceParts(ace);
    return flags.includes('ID') && names.has(trustee);
  });
};
// A deny entry for the given trustee that was not in the original DACL: what a restriction added.
export const addedDenyFor = (originalSddl: string, changedSddl: string, sid: string): string[] =>
  addedAces(denyAces(changedSddl), denyAces(originalSddl)).filter((ace) => trusteeNames(sid).includes(aceParts(ace).trustee));

// Everything the restore of the test directory must satisfy, as a list of problems (empty: the restore is acceptable). It compares the DACL read BEFORE the
// restriction with the one read AFTER the restore:
//  1. the entries are the same, as a multiset; when the original has a deny entry their ORDER must be the same too (a deny entry changes the result of an
//     access check when it comes first or last);
//  2. the deny entries are the same, so a deny entry that was there before survives and none was introduced (a legitimate original deny entry is allowed);
//  3. protection is unchanged, no control flag is lost, and the only flag the restore may add is AI (auto-inherited; it takes no part in an access check).
export const restoreProblems = (originalSddl: string, restoredSddl: string): string[] => {
  const problems: string[] = [];
  const before = aceList(originalSddl);
  const after = aceList(restoredSddl);
  const lost = addedAces(before, after);
  const gained = addedAces(after, before);
  if (lost.length || gained.length) problems.push(`the entries differ from the original (lost: ${lost.join(' ') || 'none'}; added: ${gained.join(' ') || 'none'})`);
  else if (before.some(isDeny) && before.join('') !== after.join('')) problems.push('the original has a deny entry, so the order of the entries must be unchanged too');
  const denyLost = addedAces(denyAces(originalSddl), denyAces(restoredSddl));
  const denyGained = addedAces(denyAces(restoredSddl), denyAces(originalSddl));
  if (denyGained.length) problems.push(`a deny entry the original did not have remains: ${denyGained.join(' ')}`);
  if (denyLost.length) problems.push(`a deny entry the original had is gone: ${denyLost.join(' ')}`);
  const flagsBefore = daclFlags(originalSddl);
  const flagsAfter = daclFlags(restoredSddl);
  if (flagsAfter.includes('P') !== flagsBefore.includes('P')) problems.push(`the protected-DACL flag changed (before [${flagsBefore.join(',')}], after [${flagsAfter.join(',')}])`);
  const flagsLost = flagsBefore.filter((f) => !flagsAfter.includes(f));
  if (flagsLost.length) problems.push(`control flag lost: ${flagsLost.join(',')}`);
  const flagsAdded = flagsAfter.filter((f) => !flagsBefore.includes(f) && f !== 'AI');
  if (flagsAdded.length) problems.push(`control flag added (only AI may be): ${flagsAdded.join(',')}`);
  return problems;
};

// What a file or directory CREATED inside a restored directory must look like next to its counterpart created inside an untouched sibling: the same ACEs (as a
// multiset) and the same DACL protection. A child that is protected ('P') does not inherit from its parent at all, so a difference in that flag is a difference
// in inheritance even when the entries happen to be equal today. Only 'P' is compared as a flag here: 'AI' is a marker of how the descriptor was written
// (see restoreProblems) and is reported by the Windows test as a diagnostic instead. Empty list: acceptable.
export const inheritanceProblems = (untouchedSddl: string, actualSddl: string): string[] => {
  const problems: string[] = [];
  const lost = addedAces(aceList(untouchedSddl), aceList(actualSddl));
  const gained = addedAces(aceList(actualSddl), aceList(untouchedSddl));
  if (lost.length || gained.length) problems.push(`the entries differ from the untouched one (missing: ${lost.join(' ') || 'none'}; extra: ${gained.join(' ') || 'none'})`);
  const protectedBefore = daclFlags(untouchedSddl).includes('P');
  const protectedAfter = daclFlags(actualSddl).includes('P');
  if (protectedBefore !== protectedAfter) problems.push(`the DACL protection differs (untouched ${protectedBefore ? 'protected' : 'not protected'}, this one ${protectedAfter ? 'protected' : 'not protected'})`);
  return problems;
};

// The complete repair for a directory that restrict() changed, for an elevated prompt: it removes the deny entry of the current user (/remove:d) and the two grants
// (/remove:g, SYSTEM and Administrators) that restrict() added, and nothing else. Pure text, so that the exact command is unit-tested on every platform.
export const repairCommand = (dir: string, sid: string): string => `icacls "${dir}" /remove:d *${sid} /remove:g *S-1-5-18 /remove:g *S-1-5-32-544`;

// What a test that could not put an ACL back must say: the directory, why, the complete repair command, and (when there is one) the failure the test had
// already had, so that neither hides the other.
export const restoreFailureReport = (dir: string, sid: string, detail: string, earlierFailure?: string): string =>
  `COULD NOT RESTORE the ACL of ${dir} (${detail}). Repair it from an elevated prompt: ${repairCommand(dir, sid)}${earlierFailure === undefined ? '' : `; the test had already failed with: ${earlierFailure}`}`;
