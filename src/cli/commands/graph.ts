import fs from 'node:fs';
import path from 'node:path';
import { createContext } from '../../context.js';
import { closeDb } from '../../db/client.js';
import { buildGraphForWorkspace, type GraphRunOptions } from '../../core/graph/run.js';
import { renderReport } from '../../core/graph/report.js';
import { collectSnippets } from '../../core/graph/snippets.js';
import { GRAPH_JSON_SCHEMA, type GraphDocument, type GraphFilterSpec } from '../../core/graph/schema.js';
import { checkGraphDocument, validateAgainstSchema } from '../../core/graph/validate.js';
import { InputError } from '../../utils/errors.js';
import { out } from '../output.js';
import { writeOutput } from './graph-output.js';

// guardian graph export    the architecture graph as versioned JSON (stdout, or -o <file>)
// guardian graph report    a self-contained local HTML report of the same graph
// guardian graph schema    the JSON Schema of the export
// guardian graph validate  check a graph JSON file against the schema and its structural rules

export type GraphFlags = {
  path?: string[];
  module?: string[];
  rule?: string[];
  minSeverity?: string;
  minCertainty?: string;
  cyclesOnly?: boolean;
  withFindings?: boolean;
  // commander turns --no-external into external: false
  external?: boolean;
  complexityThreshold?: string;
  largeFunctionLines?: string;
  minFunctionComplexity?: string;
  maxItems?: string;
};

function integer(name: string, value: string | undefined, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new InputError(`${name} must be a whole number from ${min} to ${max}`, 'invalid_option');
  return Number(value);
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new InputError(`${name} must be one of: ${allowed.join(', ')}`, 'invalid_option');
  return value as T;
}

export function runOptions(flags: GraphFlags): GraphRunOptions {
  const filter: GraphFilterSpec = {
    ...(flags.path?.length ? { paths: flags.path } : {}),
    ...(flags.module?.length ? { modules: flags.module } : {}),
    ...(flags.rule?.length ? { rules: flags.rule } : {}),
    ...(flags.minSeverity ? { minSeverity: oneOf('--min-severity', flags.minSeverity, ['high', 'medium', 'low'] as const) } : {}),
    ...(flags.minCertainty ? { minCertainty: oneOf('--min-certainty', flags.minCertainty, ['confirmed', 'high', 'medium', 'low', 'unknown'] as const) } : {}),
    ...(flags.cyclesOnly ? { cyclesOnly: true } : {}),
    ...(flags.withFindings ? { withFindings: true } : {}),
  };
  const complexityThreshold = integer('--complexity-threshold', flags.complexityThreshold, 1, 1000);
  const largeFunctionLines = integer('--large-function-lines', flags.largeFunctionLines, 1, 100000);
  const minFunctionComplexity = integer('--min-function-complexity', flags.minFunctionComplexity, 1, 1000);
  const maxItems = integer('--max-items', flags.maxItems, 1, 1_000_000);
  return {
    includeExternal: flags.external !== false,
    ...(complexityThreshold !== undefined ? { complexityThreshold } : {}),
    ...(largeFunctionLines !== undefined ? { largeFunctionLines } : {}),
    ...(minFunctionComplexity !== undefined ? { minFunctionComplexity } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(Object.keys(filter).length > 0 ? { filter } : {}),
  };
}

export { writeOutput };

async function withDocument<T>(root: string | undefined, flags: GraphFlags, use: (doc: GraphDocument, rootDir: string) => T | Promise<T>): Promise<T> {
  const options = runOptions(flags);
  const ctx = createContext(root);
  try {
    return await use(await buildGraphForWorkspace(ctx, options), ctx.root);
  } finally {
    closeDb(ctx.db);
  }
}

export async function graphExport(opts: GraphFlags & { root?: string; output?: string; compact?: boolean }): Promise<void> {
  await withDocument(opts.root, opts, (doc, rootDir) => {
    const text = JSON.stringify(doc, null, opts.compact ? undefined : 2);
    if (!opts.output) return out(text);
    const written = writeOutput(opts.output, `${text}\n`, rootDir);
    out(`Wrote the architecture graph (${doc.nodes.length} nodes, ${doc.edges.length} edges, schema ${doc.schemaVersion}, analysis ${doc.analysis.status}) to ${written}`);
  });
}

export async function graphReport(opts: GraphFlags & { root?: string; output?: string; snippets?: boolean; editorLinks?: string }): Promise<void> {
  const scheme = oneOf('--editor-links', opts.editorLinks, ['vscode', 'vscode-insiders', 'cursor'] as const);
  await withDocument(opts.root, opts, (doc, rootDir) => {
    const html = renderReport(doc, {
      ...(opts.snippets ? { snippets: collectSnippets(rootDir, doc) } : {}),
      ...(scheme ? { editor: { scheme, root: rootDir } } : {}),
    });
    const written = writeOutput(opts.output ?? path.join(rootDir, '.guardian', 'architecture.html'), html, rootDir);
    out(`Wrote the architecture report to ${written}`);
    out(`Analysis is ${doc.analysis.status}: ${doc.analysis.coverage.indexedFiles} of ${doc.analysis.coverage.eligibleFiles} files, ${doc.edges.length} edges, ${doc.dead.length} no-importer leads, ${doc.duplicates.length} duplicate clusters, ${doc.complexity.totals.over} functions over the complexity threshold.`);
    for (const reason of doc.analysis.reasons) out(`! ${reason.message}`);
    out('Open the file in a browser. It runs locally and makes no network requests.');
  });
}

export function graphSchema(): void {
  out(JSON.stringify(GRAPH_JSON_SCHEMA, null, 2));
}

const MAX_VALIDATE_BYTES = 256 * 1024 * 1024;

export function graphValidate(file: string, opts: { json?: boolean }): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new InputError(`${file} does not exist`, 'invalid_path');
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_VALIDATE_BYTES) throw new InputError(`${file} is not a regular file of at most ${MAX_VALIDATE_BYTES} bytes`, 'invalid_path');
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new InputError(`${file} is not valid JSON: ${(error as Error).message}`, 'invalid_json');
  }
  const problems = validateAgainstSchema(value);
  if (problems.length === 0) problems.push(...checkGraphDocument(value as GraphDocument));
  if (opts.json) out(JSON.stringify({ valid: problems.length === 0, problems }, null, 2));
  else if (problems.length === 0) out(`${file} is a valid GuardStack graph document.`);
  else for (const problem of problems) out(`- ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
}
