import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Ctx } from '../../context.js';
import { describeCoverage } from '../../core/ast/report.js';
import { promptText, protectPrompt, type PromptSection } from '../../core/prompt/untrusted.js';
import type { Project } from '../../core/ast/indexer.js';
import { maskSecrets } from '../../core/security/masker.js';
import { InputError, errorMessage } from '../../utils/errors.js';
import { log } from '../../utils/logger.js';
import { isAbort } from '../../utils/pace.js';

const INTERNAL_MESSAGE = 'GuardStack AI could not complete this request. Details were written to the server log.';

function failure(err: unknown): CallToolResult {
  const known = err instanceof InputError;
  // A cancelled request is not a fault: the client asked to stop, and indexing kept what it had already cached.
  if (isAbort(err)) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'cancelled', message: 'The request was cancelled.' } }) }] };
  if (!known) log.error(err instanceof Error ? (err.stack ?? err.message) : String(err));

  const error = {
    code: known ? err.code : 'internal_error',
    message: maskSecrets(known ? errorMessage(err) : INTERNAL_MESSAGE).text,
  };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }] };
}

// Every byte returned to an MCP client leaves through here, so masking here covers all tools.
export async function reply(work: () => Promise<string>): Promise<CallToolResult> {
  try {
    return { content: [{ type: 'text', text: maskSecrets(await work()).text }] };
  } catch (err) {
    return failure(err);
  }
}

export function indexNotes(project: Project, ctx: Ctx): string[] {
  return project.complete ? [] : [describeCoverage(project, ctx.config.maxFiles, { untrusted: true })];
}

// ---- Structured output ---------------------------------------------------------------------------------------------------------
//
// structuredContent carries the same facts as the readable text, so it gets the same protection: every string is masked
// (maskSecrets) and then written through promptText, the escape the readable output already uses for repository-derived text
// (hidden and reordering characters replaced, a `<` that could open a tag written as `&lt;`, no line breaks). Numbers, booleans and
// null pass unchanged, so the published output schemas still hold. Object keys are protected too.
//
// Two kinds of field are not blanket-protected, and neither is exempt by name alone:
//   user      a field the tool copied from the caller's own input (the query, the original request). It stays verbatim, with
//             secrets masked, only when its value equals that input exactly; a value that differs is protected like any other.
//   prompts   a field that is an assembled multi-line prompt. The caller names the sections the prompt was assembled from, and the
//             field is written from those sections by protectPrompt: the tool's headings and bullets come from the structure, never
//             from the text, and only the developer's request stays verbatim. The field passes only when its string is exactly what
//             that assembly produces (secrets masked); any other string in that field, including one that merely looks like a
//             prompt, is protected like every other string.
// Values that do not belong in JSON output (functions, symbols, class instances), cycles, and anything nested deeper than
// MAX_DEPTH are replaced by a short fixed notice, never passed through.
//
// Size is bounded by a single budget shared by the whole walk, top-level fields and trusted fields included:
//   MAX_NODES         values visited (every top-level field counts). Reaching it stops the traversal: the value that hits the limit
//                     becomes one OMITTED notice, and every container still being walked, the top level too, stops at once, so
//                     nothing after it is visited, copied or protected. Fields after that point are absent from the output.
//   MAX_OUTPUT_CHARS  characters of text (strings and keys) written. The string that would pass it becomes the same single notice
//                     and also stops the traversal.
//   MAX_STRING_CHARS  one string, measured on the FINAL text: after masking and after escaping (a `<` becomes `&lt;`, so escaping can
//                     lengthen a string). A longer string is cut and ends in TRUNCATED, and the result is never longer than the limit.
//                     Keys are limited the same way at MAX_KEY_CHARS. Text is cut before it is protected, so a huge string costs no
//                     more than a limit-sized one. The `user` and `prompts` fields obey the same three limits.
// Anything within the limits is returned exactly as before.
const MAX_DEPTH = 12;
export const MAX_NODES = 10_000;
export const MAX_OUTPUT_CHARS = 1_000_000;
export const MAX_STRING_CHARS = 20_000;
export const MAX_KEY_CHARS = 256;
export const OMITTED = '[omitted: value too deeply nested or too large]';
export const TRUNCATED = '…[truncated]';
const UNSUPPORTED = '[omitted: unsupported value]';

export type StructuredSources = { user?: Record<string, string>; prompts?: Record<string, PromptSection[]> };

// What the structure assembles to, written as MCP output: protected, then masked.
const assembled = (sections: PromptSection[] | undefined): string | undefined => (sections === undefined ? undefined : maskSecrets(protectPrompt(sections)).text);
const has = (record: object | undefined, key: string): boolean => record !== undefined && Object.prototype.hasOwnProperty.call(record, key);
const isPlain = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// `noticed` records that the single budget notice has been placed in the output.
type Walk = { nodes: number; chars: number; stopped: boolean; noticed: boolean; path: Set<object> };

export const OMITTED_KEY = '[omitted]';

// Cuts text to at most `max` characters, the marker included, without leaving half of a surrogate pair. `force` marks text that was
// already shortened before it got here, so it always carries the marker.
function cutText(text: string, max: number, force = false): string {
  if (!force && text.length <= max) return text;
  let head = text.slice(0, Math.max(0, max - TRUNCATED.length));
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return head + TRUNCATED;
}

// Masks the text, bounded: only a prefix is ever scanned. When the input is longer than the prefix, the tail of the masked text is
// dropped as well, because a secret could straddle the end of the prefix. `cut` says whether the text was shortened that way.
function maskBounded(value: string, max: number): { text: string; cut: boolean } {
  const cut = value.length > max * 2;
  const masked = maskSecrets(cut ? value.slice(0, max * 2) : value).text;
  return { text: cut ? masked.slice(0, Math.max(0, masked.length - 256)) : masked, cut };
}

// A string in structuredContent can begin a line when a client prints it, so repository-derived text must not be able to open a
// Markdown block there: a heading, quote, code fence, bullet or numbered item, table row or rule gets a backslash in front. Only text
// that would really start a block is touched, because these strings are also data: `-1`, `*.ts` and `#tag` start no block and stay as they are.
const BLOCK_START = /^(\s*)(#{1,6}(?=\s|$)|>|`{3,}|~{3,}|[-*+](?=\s|$)|(?:-{3,}|\*{3,}|_{3,}|={2,})\s*$|\d+(?=[.)](?:\s|$))|\|)/;
const blockSafe = (value: string): string => value.replace(BLOCK_START, '$1\\$2');

// Masked, escaped, and no longer than `max` in its final form. Escaping can lengthen a string (`<` becomes `&lt;`), so the limit is
// applied after it, not before.
function clipText(value: string, max: number): string {
  const { text, cut } = maskBounded(value, max);
  const escaped = blockSafe(promptText(text));
  return cutText(escaped, max, cut);
}

// A caller-input field: masked and limited, never escaped (it is the caller's own text).
function clipVerbatim(value: string, max: number): string {
  const { text, cut } = maskBounded(value, max);
  return cutText(text, max, cut);
}

// Text charged against the output budget. Returns undefined when the budget cannot hold it.
function charge(text: string, walk: Walk): string | undefined {
  if (walk.chars + text.length > MAX_OUTPUT_CHARS) return undefined;
  walk.chars += text.length;
  return text;
}

// The budget is spent: this value becomes the one notice and the traversal ends.
function stop(walk: Walk): string {
  walk.stopped = true;
  walk.noticed = true;
  return OMITTED;
}

// A key that cannot be charged ends the traversal. If no notice has been placed yet, one fixed entry carries it.
function stopAt(out: Record<string, unknown>, walk: Walk): void {
  walk.stopped = true;
  if (walk.noticed) return;
  walk.noticed = true;
  Object.defineProperty(out, OMITTED_KEY, { value: OMITTED, enumerable: true, writable: true, configurable: true });
}

const protectString = (value: string, walk: Walk): string => charge(clipText(value, MAX_STRING_CHARS), walk) ?? stop(walk);
const protectKey = (key: string, walk: Walk): string | undefined => charge(clipText(key, MAX_KEY_CHARS), walk);

function protectValue(value: unknown, depth: number, walk: Walk): unknown {
  if (walk.stopped) return OMITTED;
  if (++walk.nodes > MAX_NODES) return stop(walk);
  if (depth > MAX_DEPTH) return OMITTED;
  switch (typeof value) {
    case 'string':
      return protectString(value, walk);
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'boolean':
      return value;
    case 'bigint':
      return protectString(value.toString(), walk);
    case 'undefined':
      return undefined;
    case 'object':
      break;
    default:
      return UNSUPPORTED;
  }
  if (value === null) return null;
  const node = value as object;
  if (node instanceof Date) return Number.isNaN(node.getTime()) ? null : protectString(node.toISOString(), walk);
  if (walk.path.has(node)) return OMITTED;
  if (!Array.isArray(node) && !isPlain(node)) return UNSUPPORTED;

  walk.path.add(node);
  try {
    if (Array.isArray(node)) {
      // An index loop, not map(): once the budget is spent the remaining elements are not read at all.
      const list: unknown[] = [];
      for (let i = 0; i < node.length && !walk.stopped; i++) list.push(protectValue(node[i], depth + 1, walk) ?? null);
      return list;
    }
    return protectProperties(node as Record<string, unknown>, (raw) => protectValue(raw, depth + 1, walk), walk);
  } finally {
    walk.path.delete(node);
  }
}

// The properties of one object, in order, written through `protect`. for...in over own keys, not Object.entries(): no list of
// values is built, and the loop ends the moment the budget is spent. The key is charged before its value, so a value that is
// written always has its key, and the notice is never lost with a dropped entry.
function protectProperties(node: Record<string, unknown>, protect: (raw: unknown, key: string) => unknown, walk: Walk): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in node) {
    if (walk.stopped) break;
    if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
    const raw = node[key];
    if (raw === undefined) continue;
    const name = protectKey(key, walk);
    if (name === undefined) {
      stopAt(out, walk);
      break;
    }
    const result = protect(raw, key);
    if (result === undefined) continue;
    Object.defineProperty(out, name, { value: result, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// A trusted field's value: one node, one string, under the same limits as any other string.
function protectTrusted(text: string, walk: Walk, limit: (value: string) => string): string {
  if (++walk.nodes > MAX_NODES) return stop(walk);
  return charge(limit(text), walk) ?? stop(walk);
}

export function protectStructured(data: Record<string, unknown>, sources: StructuredSources = {}): Record<string, unknown> {
  const walk: Walk = { nodes: 0, chars: 0, stopped: false, noticed: false, path: new Set() };
  return protectProperties(
    data,
    (value, key) => {
      if (typeof value === 'string' && has(sources.user, key) && value === sources.user?.[key]) return protectTrusted(value, walk, (v) => clipVerbatim(v, MAX_STRING_CHARS));
      // Already masked and written from its sections; the limits still apply to it.
      if (typeof value === 'string' && has(sources.prompts, key) && value === assembled(sources.prompts?.[key])) return protectTrusted(value, walk, (v) => cutText(v, MAX_STRING_CHARS));
      return protectValue(value, 1, walk);
    },
    walk,
  );
}

// Text for the assistant plus the same facts as structured data (see schemas.ts). Failures stay text-only errors.
export async function replyStructured(work: () => Promise<{ text: string; data: Record<string, unknown> } & StructuredSources>): Promise<CallToolResult> {
  try {
    const { text, data, user, prompts } = await work();
    return { content: [{ type: 'text', text: maskSecrets(text).text }], structuredContent: protectStructured(data, { user, prompts }) };
  } catch (err) {
    return failure(err);
  }
}
