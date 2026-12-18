import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DEFAULT_NEAR_THRESHOLD, PROFILES, RULES } from '../core/ast/rules.js';
import { MATURITY_PROFILES, MATURITY_SETTINGS } from '../core/maturity/types.js';
import { checkMaskPattern } from '../core/security/masker.js';
import { readOptionalInside } from '../core/security/sandbox.js';
import { log } from './logger.js';

export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const configFileName = '.guardianrc';

// Trusted hard ceilings for the resource limits. .guardianrc comes from the repository being analysed, so it is untrusted input:
// it may lower a limit but can never raise it past these values, which live in the application and not in any workspace.
// A value above its ceiling is rejected like every other out-of-range setting (the whole file is refused, with the ceiling named).
// Every default is well below its ceiling, so a repository that sets nothing, or sets reasonable values, behaves as before.
export const RESOURCE_CEILINGS = Object.freeze({
  maxFiles: 20_000,
  maxFileKb: 1024,
  // Lowered from 2,000,000: the entry count alone is not a memory limit (see maxDiscoveryMemoryMb). At 1,000,000 entries the smallest
  // possible retained candidate (about 0.13 KB) still fits the memory ceiling, so the entry ceiling can be reached by an ordinary tree.
  maxDiscoveryEntries: 1_000_000,
  // Estimated memory discovery may hold (listing buffers, sort allowance, pending directories, candidates and result lists). When it
  // would be exceeded, discovery stops and the scan is reported as PARTIAL with the reason 'memory-limit'.
  maxDiscoveryMemoryMb: 256,
  maxDiscoveryMs: 60_000,
  maxIndexMs: 120_000,
});
export type ResourceLimit = keyof typeof RESOURCE_CEILINGS;

const RESOURCE_DEFAULTS: Record<ResourceLimit, number> = { maxFiles: 5000, maxFileKb: 512, maxDiscoveryEntries: 500_000, maxDiscoveryMemoryMb: 128, maxDiscoveryMs: 20_000, maxIndexMs: 30_000 };

// The value a limit actually takes effect with. The schema already rejects anything out of range, but a Config can also be built
// without it (tests, embedding), so the indexer asks here instead of trusting the object: a value that is not a finite number falls
// back to the default, and one above the ceiling is cut to it. Values below the ceiling, including the negative deadlines the
// tests use to stop a scan at once, pass through unchanged.
export function effectiveLimit(config: Partial<Record<ResourceLimit, unknown>>, name: ResourceLimit): number {
  const value = config[name];
  if (typeof value !== 'number' || Number.isNaN(value)) return RESOURCE_DEFAULTS[name];
  return Math.min(value, RESOURCE_CEILINGS[name]);
}

// Blocking policy of `guardian guard` (the pre-commit hook and CI). Only findings INTRODUCED by the change are judged; a finding is
// blocked, warned about or ignored by its severity and confidence, and a rule can be pinned to a tier.
const LEVELS = ['high', 'medium', 'low'] as const;
export const guardSchema = z.strictObject({
  // A new finding at least this severe AND this confident blocks the commit. severity 'never' turns blocking off.
  block: z.strictObject({ severity: z.enum([...LEVELS, 'never']).default('high'), confidence: z.enum(LEVELS).default('medium') }).default({ severity: 'high', confidence: 'medium' }),
  // Below the block tier, a new finding at least this severe and confident is shown as a warning. Everything else is ignored.
  warn: z.strictObject({ severity: z.enum([...LEVELS, 'never']).default('medium'), confidence: z.enum(LEVELS).default('medium') }).default({ severity: 'medium', confidence: 'medium' }),
  // Pin a rule to a tier whatever its severity and confidence.
  rules: z.partialRecord(z.enum(RULES), z.enum(['block', 'warn', 'ignore'])).default({}),
  // The validation could not compare everything (a file could not be read at the base, a limit stopped the scan, a syntax error).
  // Fail closed: 'block' is the default so an incomplete analysis can never pass as a clean check; 'warn' and 'ignore' are explicit opt-outs.
  partial: z.enum(['ignore', 'warn', 'block']).default('block'),
  // The change weakens the analysis itself (rules off or lowered, ignore patterns, exceptions, entry points, a weaker guard policy).
  configWeakening: z.enum(['warn', 'block']).default('block'),
});
export type GuardPolicy = z.infer<typeof guardSchema>;

// Workspace maturity (see src/core/maturity). `profile` is NOT the framework `profile` above: that one decides entry points, this one
// decides how much architecture the guidance and the checks expect. 'auto' (the default) classifies the workspace from evidence.
export const maturitySchema = z.strictObject({
  profile: z.enum(MATURITY_SETTINGS).default('auto'),
  // Explicit layers, highest first. A file may import files of its own layer and of the layers below it, never above. When layers are
  // listed they replace the layering the tool would otherwise infer from directory names. Patterns are gitignore-style.
  layers: z
    .array(z.strictObject({ name: z.string().regex(/^[\w-]{1,40}$/), paths: z.array(z.string().min(1).max(200)).min(1).max(20) }))
    .max(12)
    .default([])
    .refine((layers) => new Set(layers.map((l) => l.name)).size === layers.length, { message: 'layer names must be unique' }),
  // A module counts as too small to stand alone when it is imported by one file only, exports at most one symbol and has at most
  // this many lines. A heuristic default: raise it to be less sensitive, lower it to be more.
  fragmentMaxLines: z.number().int().min(3).max(200).default(15),
});
export type MaturityConfig = z.infer<typeof maturitySchema>;

const schema = z.strictObject({
  ignore: z.array(z.string().max(200)).max(100).default([]),
  maxFiles: z.number().int().min(1).max(RESOURCE_CEILINGS.maxFiles).default(RESOURCE_DEFAULTS.maxFiles),
  maxFileKb: z.number().int().min(1).max(RESOURCE_CEILINGS.maxFileKb).default(RESOURCE_DEFAULTS.maxFileKb),
  // Resource limits for indexing. When one is hit the scan stops, says so, and is reported as partial; files already
  // processed stay cached, so the next call continues from there.
  // maxDiscoveryEntries caps the entries PROCESSED, in sorted order. It does not cap the entries READ: choosing the first N
  // names of a directory in name order means reading that whole directory (the time limit bounds that), while memory is
  // bounded separately, by what is retained. maxDiscoveryMs and maxIndexMs are cooperative: they are checked between units of
  // work, so one file system call or one parse can overrun them (see README, "Resource limits").
  maxDiscoveryEntries: z.number().int().min(100).max(RESOURCE_CEILINGS.maxDiscoveryEntries).default(RESOURCE_DEFAULTS.maxDiscoveryEntries),
  maxDiscoveryMemoryMb: z.number().int().min(4).max(RESOURCE_CEILINGS.maxDiscoveryMemoryMb).default(RESOURCE_DEFAULTS.maxDiscoveryMemoryMb),
  maxDiscoveryMs: z.number().int().min(100).max(RESOURCE_CEILINGS.maxDiscoveryMs).default(RESOURCE_DEFAULTS.maxDiscoveryMs),
  maxIndexMs: z.number().int().min(100).max(RESOURCE_CEILINGS.maxIndexMs).default(RESOURCE_DEFAULTS.maxIndexMs),
  contextTokens: z.number().int().min(500).max(32000).default(4000),
  llm: z.boolean().default(true),
  pythonRoots: z.array(z.string().max(200)).max(20).default(['', 'src']),
  // Framework profile for entry points: 'auto' detects it from package.json dependencies, 'none' trusts only entryPoints.
  profile: z.enum(PROFILES).default('auto'),
  // Gitignore-style patterns for files loaded by something other than an import (plugins, routes, scripts, DI).
  entryPoints: z.array(z.string().min(1).max(200)).max(100).default([]),
  // Minimum similarity (0.5 to 1) of two functions for a near-duplicate finding. Higher means fewer, closer matches. The rule itself
  // is turned off with rules: { "near-duplicate": "off" }.
  nearDuplicateThreshold: z.number().min(0.5).max(1).default(DEFAULT_NEAR_THRESHOLD),
  // Severity per rule, or 'off'.
  rules: z.partialRecord(z.enum(RULES), z.enum(['off', 'low', 'medium', 'high'])).default({}),
  guard: guardSchema.default(guardSchema.parse({})),
  maturity: maturitySchema.default(maturitySchema.parse({})),
  // Project-specific exceptions: a finding of `rule` in files matching `path` (and mentioning `symbol`, if given) is not reported.
  exceptions: z
    .array(z.strictObject({ rule: z.enum(RULES), path: z.string().min(1).max(200), symbol: z.string().min(1).max(100).optional(), reason: z.string().max(200).optional() }))
    .max(200)
    .default([]),
  // Fail closed: refuse to send an external request whose content could not be verified as free of secrets.
  strictOutbound: z.boolean().default(false),
  maskPatterns: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[\w-]{1,40}$/),
        pattern: z.string().superRefine((value, ctx) => {
          const problem = checkMaskPattern(value);
          if (problem) ctx.addIssue({ code: 'custom', message: `pattern ${problem}` });
        }),
      }),
    )
    .max(20)
    .default([]),
  maskLiterals: z.array(z.string().min(6).max(200)).max(50).default([]),
});

export type Config = z.infer<typeof schema>;

// Keys come from the tool's own .env, never from the workspace being analysed.
export function loadEnv(): void {
  const file = process.env.GUARDIAN_ENV_FILE ?? path.join(packageRoot, '.env');
  if (!fs.existsSync(file)) return;
  try {
    if (process.platform !== 'win32' && fs.statSync(file).mode & 0o077) {
      log.warn(`${file} is readable by other users, run: chmod 600 "${file}"`);
    }
    process.loadEnvFile(file);
  } catch (err) {
    log.warn(`Could not read ${file}: ${err instanceof Error ? err.message : err}`);
  }
}

// A maturity profile written where the framework profile belongs (or the other way round) is the likeliest mistake, so it is named.
function maturityHints(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const value = raw as Record<string, unknown>;
  const hints: string[] = [];
  if (typeof value.profile === 'string' && (MATURITY_PROFILES as readonly string[]).includes(value.profile)) {
    hints.push(`"profile" selects the framework profile for entry points (${PROFILES.join(', ')}). The workspace maturity profile is set with "maturity": { "profile": "${value.profile}" }.`);
  }
  if (typeof value.maturity === 'string') {
    hints.push(`"maturity" must be an object, for example "maturity": { "profile": "${(MATURITY_SETTINGS as readonly string[]).includes(value.maturity) ? value.maturity : 'auto'}" }.`);
  }
  return hints;
}

export function parseConfig(raw: unknown): Config {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const hints = maturityHints(raw);
    throw new Error(`Invalid ${configFileName}:\n${z.prettifyError(parsed.error)}${hints.length > 0 ? `\n${hints.join('\n')}` : ''}`);
  }
  return parsed.data;
}

const MAX_CONFIG_BYTES = 64 * 1024;

export function parseConfigText(text: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${configFileName} is not valid JSON`);
  }
  return parseConfig(raw);
}

// The workspace config goes through the same sandbox as every other workspace read.
export function loadConfig(root: string): Config {
  const data = readOptionalInside(root, configFileName, MAX_CONFIG_BYTES, { rejectHardLinks: true });
  return data === null ? parseConfig({}) : parseConfigText(data.toString('utf8'));
}
