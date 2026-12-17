import { createHash } from 'node:crypto';

// Identifiers are derived from content only (paths, rule keys, names), never from position in a list, so they survive re-ordering
// and unrelated edits. A short hash stands in where the content is long; a collision is resolved by `unique`.
export const shortHash = (text: string, length = 12): string => createHash('sha1').update(text).digest('hex').slice(0, length);

export const fileId = (path: string): string => `file:${path}`;
export const externalId = (name: string): string => `ext:${name}`;
export const unresolvedId = (file: string, spec: string): string => `unresolved:${file}::${spec}`;
export const moduleId = (key: string): string => `module:${key}`;
export const packageId = (dir: string): string => `package:${dir === '' ? '.' : dir}`;

// Gives each content-derived id a stable, collision-free form: the first holder keeps the plain id, later ones (equal ids from
// different content) get a numeric suffix in the order they are seen. Callers feed items in a sorted order, so the result is deterministic.
export function unique(): (id: string) => string {
  const seen = new Map<string, number>();
  return (id) => {
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return n === 0 ? id : `${id}~${n + 1}`;
  };
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
