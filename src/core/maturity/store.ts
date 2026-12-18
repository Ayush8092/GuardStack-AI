import fs from 'node:fs';
import path from 'node:path';
import { createFileExclusive } from '../security/safe-file.js';
import { readOptionalInside } from '../security/sandbox.js';
import { configFileName } from '../../utils/config.js';
import { MATURITY_SETTINGS, type MaturitySetting } from './types.js';

// Persists the maturity setting in .guardianrc. This runs only when a person asks for it (`guardian maturity set|auto`), and it
// changes exactly one key:
//   - an existing file is read, must be valid JSON, and keeps every other key, in its order;
//   - an invalid file is refused and left untouched (nothing is "repaired");
//   - the write goes to a new file that is then renamed over the old one, so a failure never leaves a half-written configuration;
//   - a file that is a link or not a regular file is refused;
//   - a value that is already set is not rewritten.
// Comments cannot exist in the file (it is read with JSON.parse), so none are lost.

const MAX_BYTES = 64 * 1024;

export type StoreResult = { changed: boolean; created: boolean; previous: MaturitySetting | undefined; next: MaturitySetting; text: string; written: boolean };

export function planMaturitySetting(root: string, next: MaturitySetting): StoreResult {
  if (!(MATURITY_SETTINGS as readonly string[]).includes(next)) throw new Error(`"${next}" is not a maturity profile; use auto, bootstrap, growth or established`);
  const target = path.join(root, configFileName);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(target);
  } catch {
    stat = undefined;
  }
  if (stat && !stat.isFile()) throw new Error(`${configFileName} is not a regular file (a link or special file); it was left untouched`);

  const data = stat ? readOptionalInside(root, configFileName, MAX_BYTES, { rejectHardLinks: true }) : null;
  if (data === null) {
    const text = `${JSON.stringify({ maturity: { profile: next } }, null, 2)}\n`;
    return { changed: true, created: true, previous: undefined, next, text, written: false };
  }
  const original = data.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(original);
  } catch {
    throw new Error(`${configFileName} is not valid JSON, so it was not changed. Fix it first (guardian maturity shows what is wrong).`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${configFileName} does not hold a JSON object, so it was not changed`);
  const object = parsed as Record<string, unknown>;
  const existing = object.maturity;
  if (existing !== undefined && (typeof existing !== 'object' || existing === null || Array.isArray(existing))) throw new Error(`"maturity" in ${configFileName} is not an object, so it was not changed`);
  const section = (existing ?? {}) as Record<string, unknown>;
  const previous = typeof section.profile === 'string' ? (section.profile as MaturitySetting) : undefined;
  if (previous === next) return { changed: false, created: false, previous, next, text: original, written: false };

  const indent = /^\{\r?\n(\s+)"/.exec(original)?.[1] ?? '  ';
  const merged = { ...object, maturity: { ...section, profile: next } };
  return { changed: true, created: false, previous, next, text: `${JSON.stringify(merged, null, indent)}\n`, written: false };
}

export function writeMaturitySetting(root: string, plan: StoreResult): StoreResult {
  if (!plan.changed) return plan;
  if (plan.created) {
    if (!createFileExclusive(root, configFileName, plan.text)) throw new Error(`${configFileName} appeared while it was being created; nothing was changed`);
    return { ...plan, written: true };
  }
  const tmp = `${configFileName}.tmp-${process.pid}`;
  if (!createFileExclusive(root, tmp, plan.text)) throw new Error(`${tmp} already exists; remove it and try again`);
  try {
    fs.renameSync(path.join(root, tmp), path.join(root, configFileName));
  } catch (err) {
    fs.rmSync(path.join(root, tmp), { force: true });
    throw err;
  }
  return { ...plan, written: true };
}
