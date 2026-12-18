import { maskSecrets } from '../security/masker.js';
import { readInside } from '../security/sandbox.js';
import { scrubRepositoryText } from '../../utils/text.js';
import type { GraphDocument } from './schema.js';

// Source excerpts for the report, only when asked for (--snippets). They are read from the workspace at report time through the same
// sandboxed reader the indexer uses, masked like every other output, scrubbed of invisible characters, and bounded. They are written
// into the report file only: never into graph JSON, never anywhere else.
export const SNIPPET_LIMITS = { maxSnippets: 400, maxLines: 40, maxChars: 3000, maxFileBytes: 1024 * 1024 } as const;

export function collectSnippets(root: string, doc: GraphDocument): Record<string, string> {
  const wanted: { file: string; line: number; end?: number }[] = [];
  for (const c of doc.duplicates.slice(0, 150)) for (const m of c.members.slice(0, 6)) wanted.push({ file: m.file, line: m.line, ...(m.end !== undefined ? { end: m.end } : {}) });
  for (const f of doc.complexity.functions.slice(0, 100)) wanted.push({ file: f.file, line: f.line, end: f.end });

  const cache = new Map<string, string[] | null>();
  const out: Record<string, string> = {};
  let count = 0;
  for (const w of wanted) {
    const key = `${w.file}:${w.line}`;
    if (key in out) continue;
    if (count >= SNIPPET_LIMITS.maxSnippets) break;
    let lines = cache.get(w.file);
    if (lines === undefined) {
      try {
        lines = readInside(root, w.file, SNIPPET_LIMITS.maxFileBytes).toString('utf8').split(/\r?\n/);
      } catch {
        lines = null;
      }
      cache.set(w.file, lines);
    }
    if (!lines) continue;
    const last = Math.min(w.end ?? w.line + SNIPPET_LIMITS.maxLines - 1, w.line + SNIPPET_LIMITS.maxLines - 1, lines.length);
    let text = lines.slice(w.line - 1, last).join('\n');
    if (text.length > SNIPPET_LIMITS.maxChars) text = `${text.slice(0, SNIPPET_LIMITS.maxChars)}\n…`;
    // Line breaks and tabs are kept (the scrub would turn them into '?'); every other control or invisible character is replaced.
    out[key] = maskSecrets(text).text.split('\n').map((line) => scrubRepositoryText(line.replace(/\t/g, '  ').replace(/\r/g, ''))).join('\n');
    count++;
  }
  return out;
}
