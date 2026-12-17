import path from 'node:path';

// Files and directories the request itself says must not be changed ("do not modify src/users/profile.ts", "leave src/legacy/ alone",
// "keep billing.ts unchanged"). The refined prompt must never list such a file as one to change, because that would contradict the
// developer's own constraint. The match is deliberately generous (a prohibition cue and an indexed path in the same sentence or
// bullet): wrongly treating a file as off-limits only removes it from the "files likely to change" list, and the request, which stays
// verbatim in the output, still decides what is allowed.

const CUE = /\b(?:do not|don't|dont|must not|mustn't|never|should not|shouldn't|cannot|can't|without|leave|keep|untouched|unchanged|off[- ]limits|read[- ]only|frozen|no changes? to|not to)\b/i;
const ACTION = /\b(?:modify|modifying|change|changing|edit|editing|touch|touching|alter|altering|rewrite|rewriting|delete|deleting|remove|removing|rename|renaming|refactor|refactoring|update|updating|move|moving|untouched|unchanged|alone|as is|off[- ]limits|read[- ]only|frozen|no changes? to)\b/i;
// "leave" and "keep" are not prohibitions on their own: they need one of the phrases that say the file stays as it is.
const WEAK_CUE = /^(?:leave|keep)$/i;
const TOKEN = /[\w@./\\-]+/g;

export type OffLimits = { path: string; why: string };

export function extractOffLimits(request: string, indexedPaths: string[]): OffLimits[] {
  const found = new Map<string, OffLimits>();
  const byBase = new Map<string, string[]>();
  for (const p of indexedPaths) {
    const base = path.posix.basename(p);
    byBase.set(base, [...(byBase.get(base) ?? []), p]);
  }
  const known = new Set(indexedPaths);

  const sentences = request.split(/\r?\n|(?<=[.!?;])\s+(?=[A-Z])/);
  for (const sentence of sentences) {
    const cue = CUE.exec(sentence);
    if (!cue || !ACTION.test(sentence)) continue;
    if (WEAK_CUE.test(cue[0]) && !/\b(?:unchanged|untouched|alone|as is|read[- ]only|frozen)\b/i.test(sentence)) continue;
    for (const raw of sentence.match(TOKEN) ?? []) {
      const token = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/[.,:;)]+$/, '');
      if (!token.includes('/') && !/\.[a-z0-9]+$/i.test(token)) continue;
      const why = `the request says not to change it ("${sentence.trim().slice(0, 120)}")`;
      if (known.has(token)) found.set(token, { path: token, why });
      else if (token.endsWith('/') || indexedPaths.some((p) => p.startsWith(`${token}/`))) {
        const dir = token.replace(/\/+$/, '');
        for (const p of indexedPaths) if (p.startsWith(`${dir}/`)) found.set(p, { path: p, why });
      } else if (!token.includes('/') && (byBase.get(token)?.length ?? 0) === 1) {
        const only = (byBase.get(token) as string[])[0];
        found.set(only, { path: only, why });
      }
    }
  }
  return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}
