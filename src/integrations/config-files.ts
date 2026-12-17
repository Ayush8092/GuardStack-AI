import fs from 'node:fs';
import path from 'node:path';
import { createFileExclusive, prepareOutputDirectory, type OutputDirectory, readRegularFileBounded, removeCreatedDirectories, removeRegularFileIfContent, replaceRegularFile, UnsafeFileError, type ReadHooks, type ReplaceHooks, type VerifiedRemoveHooks } from '../core/security/safe-file.js';
import { UnsupportedError, type ClientId, type Edit, type Env, type Launcher, type Transform } from './types.js';

// Reading and changing the configuration files of other tools. Rules that every adapter inherits:
//  - a file is parsed, changed in memory and written back whole. Everything the user had stays; only entries recognised as ours change;
//  - a file that cannot be parsed (comments, trailing commas, damaged markers) is refused, never rewritten or "repaired";
//  - a conflicting entry that GuardStack did not add is left untouched and reported;
//  - an entry is GuardStack's only when it is exactly what GuardStack writes (see "ownership" below); one that merely resembles it
//    (same command, but extra or changed settings) is never claimed, changed or removed;
//  - a write is refused when the file changed after the preview that produced it (see writeConfig);
//  - the write goes through the project's secure file layer: a symbolic link, directory, device or hard-linked file at the destination
//    is refused (a dotfile manager that links ~/.claude/settings.json is reported, not followed), and the destination is replaced by
//    a rename of a staged file, never opened.

export const MAX_CONFIG_BYTES = 1024 * 1024;
export const BACKUP_SUFFIX = '.guardian-backup';
export const MCP_SERVER_NAME = 'codeguardian';

type Ops = Pick<Edit, 'install' | 'remove' | 'isInstalled' | 'recordedLauncher' | 'uncertain'>;
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const render = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;
const fail = (problem: string): Transform => ({ ok: false, problem });

// ---- launching GuardStack ----------------------------------------------------------------------------------------------------

export type Command = { command: string; args: string[] };

// 'path' runs this installation (node plus its bin/cli.js, works from a source checkout); 'bin' runs `guardian` from the PATH
// (portable, safe to share). Both rely on the client's environment finding `node` or `guardian` on the PATH.
export function launcherCommand(env: Pick<Env, 'cli'>, launcher: Launcher, tail: string[]): Command {
  return launcher === 'bin' ? { command: 'guardian', args: tail } : { command: 'node', args: [env.cli, ...tail] };
}

// A command line for clients that take one string. Only double quotes are used, because they work in sh, cmd.exe and PowerShell when
// the first word is a plain program name; anything that a shell could expand inside them is refused instead of escaped.
export function shellString(cmd: Command, platform: NodeJS.Platform): string {
  const quote = (arg: string): string => {
    if (/^[A-Za-z0-9_./:@+=,-]+$/.test(arg)) return arg;
    if (/["`$%!\r\n\0]/.test(arg) || (platform !== 'win32' && arg.includes('\\')) || (platform === 'win32' && arg.endsWith('\\'))) {
      throw new UnsupportedError(`The path ${JSON.stringify(arg)} contains characters that cannot be quoted safely for every shell. Use --launcher bin, or install GuardStack in a plainer path.`);
    }
    return `"${arg}"`;
  };
  return [cmd.command, ...cmd.args].map((part, i) => (i === 0 ? part : quote(part))).join(' ');
}

export const cliPathOf = (text: string): string | null => /"([^"]*cli\.js)"/.exec(text)?.[1] ?? /(\S*cli\.js)/.exec(text)?.[1] ?? null;

// ---- JSON ---------------------------------------------------------------------------------------------------------------------

export function parseJsonObject(text: string | null): { ok: true; value: Json } | { ok: false; problem: string } {
  if (text === null || text.trim() === '') return { ok: true, value: {} };
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return isObject(value) ? { ok: true, value } : { ok: false, problem: 'the file does not contain a JSON object' };
  } catch {
    return { ok: false, problem: 'the file is not plain JSON (comments and trailing commas are not supported), so it was not changed' };
  }
}

// ---- ownership ---------------------------------------------------------------------------------------------------------------------
//
// Matching a command is not ownership: a user can have a hook or server that runs the same command and carries settings of their own
// (environment, matcher, another timeout), and rewriting or deleting it would destroy their configuration. So an entry is GuardStack's
// only when it equals, field for field, what GuardStack writes, apart from the launcher (node + an absolute .../bin/cli.js, or the bare
// `guardian`), which may legitimately differ after an upgrade, a move or a change of --launcher. Anything that resembles GuardStack's
// entry but is not exactly that is "uncertain": setup refuses to touch it, removal leaves it byte for byte, status reports it.
// This needs no .guardian/ state, so it works the same when that directory is missing or damaged.

const isAbsolutePath = (p: string): boolean => path.posix.isAbsolute(p) || path.win32.isAbsolute(p);
const plainText = (p: string): boolean => p.length > 0 && p.length < 4096 && !/[\r\n\0]/.test(p);
const isCliPath = (p: unknown): p is string => typeof p === 'string' && plainText(p) && isAbsolutePath(p) && /(^|[\\/])bin[\\/]cli\.js$/.test(p);
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((a) => typeof a === 'string');
const sameKeys = (a: Json, b: Json): boolean => same(Object.keys(a).sort(), Object.keys(b).sort());

// The loose test the first version used for ownership. It now only decides whether an entry is worth reporting as uncertain.
function resemblesHandler(handler: unknown, client: ClientId): boolean {
  if (!isObject(handler)) return false;
  const tail = `integrations hook ${client}`;
  const { args, command } = handler;
  if (Array.isArray(args) && args.every((a) => typeof a === 'string')) return (args as string[]).slice(-3).join(' ') === tail;
  return typeof command === 'string' && new RegExp(`(^|[\\s"'])${tail}($|[\\s"'])`).test(command);
}

// True when `handler` is exactly what an adapter writes for `client` (same keys, same values) with any recognised launcher.
function generatedHandler(handler: unknown, client: ClientId, template: Json): boolean {
  if (!isObject(handler) || !sameKeys(handler, template)) return false;
  for (const key of Object.keys(template)) if (key !== 'command' && key !== 'args' && !same(handler[key], template[key])) return false;
  const tail = ['integrations', 'hook', client];
  const { command, args } = handler;
  if (Array.isArray(template.args)) {
    if (!isStringList(args)) return false;
    return (command === 'guardian' && same(args, tail)) || (command === 'node' && args.length === 4 && isCliPath(args[0]) && same(args.slice(1), tail));
  }
  if (typeof command !== 'string' || args !== undefined) return false;
  if (command === `guardian ${tail.join(' ')}`) return true;
  const match = new RegExp(`^node (?:"([^"\\r\\n]+)"|(\\S+)) ${tail.join(' ')}$`).exec(command);
  return isCliPath(match?.[1] ?? match?.[2]);
}

function launcherOf(handler: unknown): string | null {
  if (!isObject(handler)) return null;
  const { args, command } = handler;
  if (Array.isArray(args)) return (args as unknown[]).find((a): a is string => typeof a === 'string' && /cli\.js$/.test(a)) ?? null;
  return typeof command === 'string' ? cliPathOf(command) : null;
}

// A handler and whether the container it sits in is one GuardStack could have created (a group with a matcher or other settings of the
// user's is not: whatever is in it belongs to a configuration GuardStack did not write).
type Found = { handler: unknown; clean: boolean };
type HookShape = { find(root: Json): Found[]; ensure(root: Json): Transform | null; add(root: Json, handler: Json): void; strip(root: Json, owns: (handler: unknown) => boolean): number };

// Claude Code and Codex share one layout: hooks.<Event> = [ { matcher?, hooks: [ handler ] } ].
function groupedShape(event: string): HookShape {
  const groupsOf = (root: Json): unknown[] => (isObject(root.hooks) && Array.isArray(root.hooks[event]) ? (root.hooks[event] as unknown[]) : []);
  const cleanGroup = (g: Json): boolean => Object.keys(g).every((k) => k === 'hooks');
  return {
    find: (root) => groupsOf(root).flatMap((g) => (isObject(g) && Array.isArray(g.hooks) ? (g.hooks as unknown[]).map((handler) => ({ handler, clean: cleanGroup(g) })) : [])),
    ensure: (root) => {
      if (root.hooks !== undefined && !isObject(root.hooks)) return fail('"hooks" is not an object');
      if (isObject(root.hooks) && root.hooks[event] !== undefined && !Array.isArray(root.hooks[event])) return fail(`"hooks.${event}" is not a list`);
      return null;
    },
    add: (root, handler) => {
      const hooks = isObject(root.hooks) ? root.hooks : (root.hooks = {});
      const list = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : (hooks[event] = []);
      (list as unknown[]).push({ hooks: [handler] });
    },
    strip: (root, owns) => {
      if (!isObject(root.hooks)) return 0;
      const groups = root.hooks[event];
      if (!Array.isArray(groups)) return 0;
      let removed = 0;
      const kept: unknown[] = [];
      for (const group of groups as unknown[]) {
        if (!isObject(group) || !Array.isArray(group.hooks) || !cleanGroup(group)) {
          kept.push(group);
          continue;
        }
        const rest = (group.hooks as unknown[]).filter((h) => !owns(h));
        const gone = group.hooks.length - rest.length;
        removed += gone;
        if (gone === 0) kept.push(group);
        else if (rest.length > 0) kept.push({ ...group, hooks: rest });
      }
      if (removed > 0) {
        if (kept.length > 0) root.hooks[event] = kept;
        else delete root.hooks[event];
        if (Object.keys(root.hooks).length === 0) delete root.hooks;
      }
      return removed;
    },
  };
}

// Cursor: { version: 1, hooks: { <event>: [ { command, ... } ] } }.
function flatShape(event: string): HookShape {
  const listOf = (root: Json): unknown[] => (isObject(root.hooks) && Array.isArray(root.hooks[event]) ? (root.hooks[event] as unknown[]) : []);
  return {
    find: (root) => listOf(root).map((handler) => ({ handler, clean: true })),
    ensure: (root) => {
      if (root.hooks !== undefined && !isObject(root.hooks)) return fail('"hooks" is not an object');
      if (isObject(root.hooks) && root.hooks[event] !== undefined && !Array.isArray(root.hooks[event])) return fail(`"hooks.${event}" is not a list`);
      if (root.version !== undefined && root.version !== 1) return fail(`the hooks file declares version ${JSON.stringify(root.version)}; only version 1 is known, so it was not changed`);
      return null;
    },
    add: (root, handler) => {
      if (root.version === undefined) root.version = 1;
      const hooks = isObject(root.hooks) ? root.hooks : (root.hooks = {});
      const list = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : (hooks[event] = []);
      (list as unknown[]).push(handler);
    },
    strip: (root, owns) => {
      if (!isObject(root.hooks) || !Array.isArray(root.hooks[event])) return 0;
      const all = root.hooks[event] as unknown[];
      const rest = all.filter((h) => !owns(h));
      const removed = all.length - rest.length;
      if (removed > 0) {
        if (rest.length > 0) root.hooks[event] = rest;
        else delete root.hooks[event];
        if (Object.keys(root.hooks).length === 0) delete root.hooks;
      }
      return removed;
    },
  };
}

const lookalikeHook = (client: ClientId): string =>
  `it contains a hook that looks like GuardStack's ("integrations hook ${client}") but is not exactly what GuardStack writes (extra or changed settings, or a different container), so GuardStack cannot tell whether it owns it and left it untouched. Remove or restore it by hand, then run setup again`;

function hookOps(shape: HookShape, client: ClientId, handler: Json): Ops {
  const owns = (h: unknown): boolean => generatedHandler(h, client, handler);
  // owned: exactly ours and in a container we could have created. lookalike: resembles ours but is not provably ours.
  const sort = (root: Json): { owned: Found[]; lookalike: Found[] } => {
    const found = shape.find(root).filter((f) => resemblesHandler(f.handler, client));
    return { owned: found.filter((f) => f.clean && owns(f.handler)), lookalike: found.filter((f) => !(f.clean && owns(f.handler))) };
  };
  return {
    install: (current) => {
      const parsed = parseJsonObject(current);
      if (!parsed.ok) return fail(parsed.problem);
      const root = parsed.value;
      const problem = shape.ensure(root);
      if (problem) return problem;
      const { owned, lookalike } = sort(root);
      if (lookalike.length > 0) return fail(lookalikeHook(client));
      if (owned.length === 1 && same(owned[0]?.handler, handler)) return { ok: true, text: current ?? render(root) };
      shape.strip(root, owns); // an older entry of ours (other path or launcher) is replaced, never duplicated
      shape.add(root, handler);
      return { ok: true, text: render(root) };
    },
    remove: (current) => {
      const parsed = parseJsonObject(current);
      if (!parsed.ok) return fail(parsed.problem);
      return shape.strip(parsed.value, owns) > 0 ? { ok: true, text: render(parsed.value) } : { ok: true, text: current };
    },
    isInstalled: (current) => {
      const parsed = parseJsonObject(current);
      return parsed.ok && sort(parsed.value).owned.length > 0;
    },
    recordedLauncher: (current) => {
      const parsed = parseJsonObject(current);
      return parsed.ok ? launcherOf(sort(parsed.value).owned[0]?.handler) : null;
    },
    uncertain: (current) => {
      const parsed = parseJsonObject(current);
      return parsed.ok && sort(parsed.value).lookalike.length > 0 ? lookalikeHook(client) : null;
    },
  };
}

export const groupedHookOps = (client: ClientId, event: string, handler: Json): Ops => hookOps(groupedShape(event), client, handler);
export const flatHookOps = (client: ClientId, event: string, handler: Json): Ops => hookOps(flatShape(event), client, handler);

const resemblesServer = (def: unknown): boolean => {
  if (!isObject(def) || !Array.isArray(def.args) || !(def.args as unknown[]).includes('serve')) return false;
  return (def.command === 'guardian' && def.args[0] === 'serve') || (def.args as unknown[]).some((a) => typeof a === 'string' && /cli\.js$/.test(a));
};

// Exactly what mcpJsonOps writes, with any recognised launcher: `guardian serve`, or `node <abs>/bin/cli.js serve [--root <abs>]`.
function generatedServer(def: unknown, template: Json): boolean {
  if (!isObject(def) || !sameKeys(def, template)) return false;
  for (const key of Object.keys(template)) if (key !== 'command' && key !== 'args' && !same(def[key], template[key])) return false;
  const { command, args } = def;
  if (!isStringList(args)) return false;
  if (command === 'guardian') return same(args, ['serve']);
  if (command !== 'node') return false;
  const root = args[3];
  return isCliPath(args[0]) && args[1] === 'serve' && (args.length === 2 || (args.length === 4 && args[2] === '--root' && root !== undefined && plainText(root) && isAbsolutePath(root)));
}

const lookalikeServer = `it defines an MCP server named "${MCP_SERVER_NAME}" that resembles GuardStack's but is not exactly what GuardStack writes (extra or changed settings), so GuardStack cannot tell whether it owns it and left it untouched`;

// MCP server entry under <containerKey>.codeguardian: mcpServers (Claude Code, Cursor) or servers (VS Code).
export function mcpJsonOps(containerKey: 'mcpServers' | 'servers', def: Json): Ops {
  const serverOf = (root: Json): unknown => (isObject(root[containerKey]) ? (root[containerKey] as Json)[MCP_SERVER_NAME] : undefined);
  return {
    install: (current) => {
      const parsed = parseJsonObject(current);
      if (!parsed.ok) return fail(parsed.problem);
      const root = parsed.value;
      if (root[containerKey] !== undefined && !isObject(root[containerKey])) return fail(`"${containerKey}" is not an object`);
      const existing = serverOf(root);
      if (existing !== undefined && !generatedServer(existing, def)) return fail(resemblesServer(existing) ? lookalikeServer : `it already defines an MCP server named "${MCP_SERVER_NAME}" that GuardStack did not add; it was left untouched`);
      if (existing !== undefined && same(existing, def)) return { ok: true, text: current ?? render(root) };
      const container = isObject(root[containerKey]) ? (root[containerKey] as Json) : (root[containerKey] = {});
      (container as Json)[MCP_SERVER_NAME] = def;
      return { ok: true, text: render(root) };
    },
    remove: (current) => {
      const parsed = parseJsonObject(current);
      if (!parsed.ok) return fail(parsed.problem);
      const root = parsed.value;
      if (!generatedServer(serverOf(root), def)) return { ok: true, text: current };
      const container = root[containerKey] as Json;
      delete container[MCP_SERVER_NAME];
      if (Object.keys(container).length === 0) delete root[containerKey];
      return { ok: true, text: render(root) };
    },
    isInstalled: (current) => {
      const parsed = parseJsonObject(current);
      return parsed.ok && generatedServer(serverOf(parsed.value), def);
    },
    recordedLauncher: (current) => {
      const parsed = parseJsonObject(current);
      const server = parsed.ok ? serverOf(parsed.value) : undefined;
      return generatedServer(server, def) && isObject(server) && Array.isArray(server.args) ? ((server.args as unknown[]).find((a): a is string => typeof a === 'string' && /cli\.js$/.test(a)) ?? null) : null;
    },
    uncertain: (current) => {
      const parsed = parseJsonObject(current);
      const server = parsed.ok ? serverOf(parsed.value) : undefined;
      return server !== undefined && resemblesServer(server) && !generatedServer(server, def) ? lookalikeServer : null;
    },
  };
}

// ---- text blocks (Markdown instructions, TOML) ---------------------------------------------------------------------------------

// A block is delimited by BEGIN/END markers and holds the lines GuardStack wrote (`body`). The user may have added lines of their own inside it
// (or changed a GuardStack line). GuardStack never decides that silently:
//  - every line of `body` present, in order (a line is GuardStack's when `generated` says so; by default when it equals the line GuardStack
//    writes), anything else is the user's: setup keeps the user's lines and only refreshes GuardStack's own, removal takes out GuardStack's
//    lines and, where the format allows (`keepExtrasOnRemove`), leaves the user's lines in place;
//  - a GuardStack line changed, deleted or duplicated: the block is "customised". Setup and removal refuse and change nothing, and say how to
//    resolve it (restore the lines, or delete the block by hand). Text is never guessed at.
// `generated(line, index)` answers whether `line` is what GuardStack writes at position `index`, with any recognised launcher.
export type BlockSpec = {
  begin: string;
  end: string;
  body: string[];
  outside?: (textOutsideBlock: string) => string | null;
  generated?: (line: string, index: number) => boolean;
  // Judges the GuardStack lines of a block TOGETHER (in order, one per `body` line) once each of them passed `generated`. Lines that are
  // each plausible on their own can still be a combination GuardStack never writes (Codex: `command = "guardian"` with Node arguments).
  generatedBlock?: (lines: string[]) => boolean;
  keepExtrasOnRemove?: boolean;
};

const lines = (text: string): { eol: string; list: string[] } => ({ eol: text.includes('\r\n') ? '\r\n' : '\n', list: text.split(/\r?\n/) });

function locate(list: string[], spec: BlockSpec): { start: number; stop: number } | { problem: string } | null {
  const stem = spec.begin.split(' (')[0] ?? spec.begin; // a begin marker with any trailing note still counts, so a hand-edited one is noticed
  const starts = list.flatMap((l, i) => (l.startsWith(stem) ? [i] : []));
  const stops = list.flatMap((l, i) => (l.trim() === spec.end ? [i] : []));
  if (starts.length === 0 && stops.length === 0) return null;
  const start = starts[0];
  const stop = stops[0];
  if (starts.length !== 1 || stops.length !== 1 || start === undefined || stop === undefined || stop < start) {
    const why =
      starts.length > 1 ? `the BEGIN marker appears ${starts.length} times`
      : stops.length > 1 ? `the END marker appears ${stops.length} times`
      : starts.length === 0 ? 'the BEGIN marker is missing'
      : stops.length === 0 ? 'the END marker is missing'
      : 'the END marker comes before the BEGIN marker';
    return { problem: `its GuardStack block markers are damaged or duplicated (${why}); fix or remove them by hand (${spec.begin.split(' (')[0]} ... ${spec.end}), nothing was changed` };
  }
  return { start, stop };
}

// Which lines inside the block are GuardStack's (in order) and which are the user's. null: a GuardStack line is missing, changed or
// duplicated, or the GuardStack lines are not a combination GuardStack writes. A line the user ADDED is only an extra when it is not a
// copy of any line GuardStack writes: a second copy of a generated line (before the END marker, between two generated lines, a repeated
// heading) is a duplicate, never "the user's line".
function classify(inner: string[], spec: BlockSpec): { gen: number[]; extra: number[] } | null {
  const isGenerated = spec.generated ?? ((line: string, index: number): boolean => line === spec.body[index]);
  const gen: number[] = [];
  const extra: number[] = [];
  inner.forEach((line, i) => {
    if (gen.length < spec.body.length && isGenerated(line, gen.length)) gen.push(i);
    else extra.push(i);
  });
  if (gen.length !== spec.body.length) return null;
  if (extra.some((i) => spec.body.some((_, k) => isGenerated(inner[i] as string, k)))) return null;
  if (spec.generatedBlock && !spec.generatedBlock(gen.map((i) => inner[i] as string))) return null;
  return { gen, extra };
}

const customised = (spec: BlockSpec): string =>
  `its GuardStack block (${spec.begin.split(' (')[0]} ... ${spec.end}) was edited: a line GuardStack wrote there was changed, removed or duplicated, so GuardStack cannot tell what is yours and changed nothing. ` +
  'Restore the original lines, or delete the whole block (markers included) by hand, then run the command again. Lines you only ADDED inside the block are fine';

const unkeepable = (spec: BlockSpec): string =>
  `its GuardStack block (${spec.begin.split(' (')[0]} ... ${spec.end}) also holds lines you added, and this file format cannot keep them without GuardStack's entry, so nothing was removed. ` +
  'Move your lines out of the block (or delete the block by hand), then run remove again';

export function blockOps(spec: BlockSpec): Ops {
  const without = (list: string[], found: { start: number; stop: number }): string[] => [...list.slice(0, found.start), ...list.slice(found.stop + 1)];
  const innerOf = (list: string[], found: { start: number; stop: number }): string[] => list.slice(found.start + 1, found.stop);
  return {
    install: (current) => {
      const text = current ?? '';
      const { eol, list } = lines(text);
      const found = locate(list, spec);
      if (found && 'problem' in found) return fail(found.problem);
      const outside = (found ? without(list, found) : list).join(eol);
      const conflict = spec.outside?.(outside) ?? null;
      if (conflict) return fail(conflict);
      if (found) {
        const inner = innerOf(list, found);
        const sorted = classify(inner, spec);
        if (sorted === null) return fail(customised(spec));
        // GuardStack's own lines are refreshed in place (a new launcher path, say); the user's lines stay exactly where they are.
        const genAt = new Map(sorted.gen.map((at, k) => [at, k] as const));
        const merged = inner.map((line, i) => (genAt.has(i) ? (spec.body[genAt.get(i) as number] as string) : line));
        return { ok: true, text: [...list.slice(0, found.start), spec.begin, ...merged, spec.end, ...list.slice(found.stop + 1)].join(eol) };
      }
      const block = [spec.begin, ...spec.body, spec.end];
      const base = text === '' ? '' : text.endsWith('\n') ? text : text + eol;
      return { ok: true, text: `${base}${base === '' ? '' : eol}${block.join(eol)}${eol}` };
    },
    remove: (current) => {
      const { eol, list } = lines(current);
      const found = locate(list, spec);
      if (found === null) return { ok: true, text: current };
      if ('problem' in found) return fail(found.problem);
      const sorted = classify(innerOf(list, found), spec);
      if (sorted === null) return fail(customised(spec));
      if (sorted.extra.length > 0) {
        if (!spec.keepExtrasOnRemove) return fail(unkeepable(spec));
        // Only GuardStack's lines and its markers go; what the user wrote inside the block stays where it was, now outside any marker.
        const inner = innerOf(list, found);
        const kept = sorted.extra.map((i) => inner[i] as string);
        const text = [...list.slice(0, found.start), ...kept, ...list.slice(found.stop + 1)].join(eol);
        return { ok: true, text: text.trim() === '' ? '' : text.endsWith(eol) || text.endsWith('\n') ? text : text + eol };
      }
      const rest = without(list, found);
      // The blank line that setup put in front of the block goes with it.
      const before = found.start - 1;
      if (before >= 0 && rest[before] === '' && (rest[found.start] === '' || rest[found.start] === undefined)) rest.splice(before, 1);
      const text = rest.join(eol);
      return { ok: true, text: text.trim() === '' ? '' : text.endsWith(eol) || text.endsWith('\n') ? text : text + eol };
    },
    // Damaged or duplicated markers are not an installed block: they are reported by uncertain() and never counted as healthy.
    isInstalled: (current) => {
      if (current === null) return false;
      const found = locate(lines(current).list, spec);
      return found !== null && !('problem' in found);
    },
    // A block with damaged markers, or with intact markers but edited GuardStack lines, cannot be claimed or changed; it is reported, never rewritten.
    uncertain: (current) => {
      if (current === null) return null;
      const { list } = lines(current);
      const found = locate(list, spec);
      if (found === null) return null;
      if ('problem' in found) return found.problem;
      return classify(innerOf(list, found), spec) === null ? customised(spec) : null;
    },
    recordedLauncher: (current) => {
      if (current === null) return null;
      const found = locate(lines(current).list, spec);
      return found && !('problem' in found) ? cliPathOf(lines(current).list.slice(found.start, found.stop + 1).join('\n')) : null;
    },
  };
}

// Whether `command` and `args` are exactly a launcher GuardStack writes for `serve`: `guardian serve`, or `node <abs>/bin/cli.js serve [--root <abs>]`.
export function isGeneratedServeLauncher(command: string, args: unknown): boolean {
  if (!isStringList(args)) return false;
  if (command === 'guardian') return same(args, ['serve']);
  if (command !== 'node') return false;
  const root = args[3];
  return isCliPath(args[0]) && args[1] === 'serve' && (args.length === 2 || (args.length === 4 && args[2] === '--root' && root !== undefined && plainText(root) && isAbsolutePath(root)));
}

// ---- reading and writing --------------------------------------------------------------------------------------------------------

// null when the file does not exist. Everything else that is not a plain, single-link, regular file of at most MAX_CONFIG_BYTES is an
// UnsafeFileError and no content is returned. The file is opened once (no-follow where the platform has it), the OPENED descriptor is
// verified (regular file, one link, size bound, the file that was inspected, still what the path names) before any byte is read, and the
// bytes come from that descriptor, never from the path (see readRegularFileBounded). `hooks` are test seams; the product never passes them.
// A file that is not valid UTF-8 is refused too (UnsafeFileError): a file is changed by writing text back whole, so text that does not decode faithfully
// would be rewritten with U+FFFD in place of the bytes that were there, and the unmodified copy kept next to it would be lossy as well.
export function readConfig(file: string, hooks: ReadHooks = {}): string | null {
  return readRegularFileBounded(file, MAX_CONFIG_BYTES, hooks, { requireUtf8: true });
}

// `createdDirs` are the directories THIS write created (identity-checked by removeCreatedDirectories), so a rollback removes only those and never
// a directory that was already there.
export type WriteResult = { backedUp: boolean; created: boolean; createdDirs: OutputDirectory['created'] };

// Raised when a client file is no longer what the preview showed. The caller reports it and asks for a new setup; nothing is written.
export class ConfigChangedError extends Error {
  // `detail` replaces the default text where "after the preview" and "not written" would be wrong (a refused DELETION, or a withdrawal that kept a backup).
  constructor(file: string, detail?: string) {
    super(detail ?? `${path.basename(file)} changed after the preview was generated, so it was not written and the other change was kept.`);
    this.name = 'ConfigChangedError';
  }
}

// Writes `text` over `file` (or creates it), but only if the file still holds exactly `expected` (the text the preview was made from;
// null: the file did not exist). The file is compared when the write starts and again as the last step before the staged copy is
// renamed over it, so a change made while the preview was on screen, or while the write was being prepared, is never overwritten.
// Before the first change to an existing file an unmodified copy is kept next to it as <name>.guardian-backup; an existing backup is
// never overwritten, so the oldest copy survives repeated setups. The backup is taken from the verified original, inside the final
// check, so it is never a copy of something other than the file that was replaced (and is withdrawn if the file changes after all).
export function writeConfig(file: string, anchor: string | undefined, text: string, userScope: boolean, expected: string | null, hooks: ReplaceHooks = {}): WriteResult {
  const dir = path.dirname(file);
  const name = path.basename(file);
  const backupName = `${name}${BACKUP_SUFFIX}`;
  const existing = readConfig(file);
  if (existing !== expected) throw new ConfigChangedError(file);
  const mode = existing === null ? (userScope ? 0o600 : 0o644) : fs.lstatSync(file).mode & 0o777; // lstat: never the mode of whatever a link points at
  const plan = prepareOutputDirectory(anchor, dir);
  let backedUp = false;
  const unchanged = (): void => {
    if (readConfig(file) !== expected) throw new ConfigChangedError(file);
  };
  try {
    replaceRegularFile(plan.dir, name, text, mode, plan, {
      ...hooks,
      beforeRenameCall: () => {
        hooks.beforeRenameCall?.();
        unchanged();
        if (existing !== null) backedUp = createFileExclusive(plan.dir, backupName, existing, mode);
        try {
          unchanged();
        } catch (error) {
          if (backedUp) {
            // Withdraw the copy this call just made, never "unlink the path": the name may have been swapped since it was created. The removal renames it
            // aside, checks that the moved file is the one inspected AND still holds exactly the original (twice: after the move and again right before the
            // unlink), and only then deletes it; anything else is put back and KEPT. A backup that could not be withdrawn is never deleted on a guess, and
            // it is reported by name, so the person knows it is still there.
            const kept = withdrawBackup(path.join(plan.dir, backupName), existing as string);
            if (kept !== null && error instanceof ConfigChangedError) throw new ConfigChangedError(file, `${error.message} ${kept}`);
          }
          throw error;
        }
      },
    });
    return { backedUp, created: existing === null, createdDirs: plan.created };
  } catch (error) {
    removeCreatedDirectories(plan.created);
    throw error;
  }
}

// Withdraws the backup this operation just created. Returns null when it is gone (or never existed), otherwise a sentence that says where the
// backup is now and why it was not deleted. Never throws: the error the caller is already reporting must not be replaced by a cleanup problem.
function withdrawBackup(backup: string, expected: string): string | null {
  const name = path.basename(backup);
  try {
    const result = removeRegularFileIfContent(backup, expected, MAX_CONFIG_BYTES);
    switch (result.status) {
      case 'removed':
      case 'absent':
        return null;
      case 'foreign':
      case 'content-changed':
        return `The backup ${name} made by this operation was kept, not deleted: it was replaced or no longer holds exactly the copy that was made.`;
      case 'failed':
        return `The backup made by this operation could not be withdrawn safely and was kept as ${path.basename(result.leftover)}.`;
    }
  } catch (error) {
    return `The backup ${name} made by this operation was kept: it could not be withdrawn safely (${error instanceof Error ? error.message : String(error)}).`;
  }
}

// Deletes a file, but only while it still holds exactly `expected` (the text the caller knows it wrote itself in this very run: today
// the rollback of a file that a failed setup had just created). The persisted record is never evidence for calling this: uninstall does
// not delete files at all (see previewRemoval). There is no "compare, then unlink the path" step: the path is renamed to a private name, the
// MOVED file is checked against the inspected identity and against `expected`, and only then deleted (removeRegularFileIfContent). A file that
// was replaced, linked, or changed is put back and left alone, and ConfigChangedError says so; nothing foreign is ever deleted. A file that is
// already gone is the goal and is not an error.
// The content is verified on the moved file and again right before the unlink, so a change made in place in between is seen and the file is kept. It is
// NOT an atomic content-conditional delete: a writer that holds the file open can still write in the instant between the last check and the unlink,
// and those bytes are lost with it (see removeRegularFileIfContent). When a safe deletion cannot be established the file stays and this throws, so a
// rollback reports an incomplete rollback and the file remains recorded as installed; it is never deleted on a guess.
export function deleteConfig(file: string, expected: string, hooks: VerifiedRemoveHooks = {}): void {
  const result = removeRegularFileIfContent(file, expected, MAX_CONFIG_BYTES, hooks);
  switch (result.status) {
    case 'removed':
    case 'absent':
      return;
    case 'foreign':
    case 'content-changed':
      throw new ConfigChangedError(file, `${path.basename(file)} was kept, not deleted: it was replaced or no longer holds exactly what this setup wrote.`);
    case 'failed':
      throw new UnsafeFileError(`${path.basename(file)} could not be removed safely; it was kept as ${path.basename(result.leftover)}, nothing else was changed`);
  }
}

// True when what is left of a file we created holds nothing the user wrote.
export function isTrivial(text: string): boolean {
  if (text.trim() === '') return true;
  const parsed = parseJsonObject(text);
  return parsed.ok && Object.keys(parsed.value).every((key) => key === 'version');
}
