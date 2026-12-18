import { createRequire } from 'node:module';
import type { Ctx } from '../../context.js';
import { analyzeProject } from '../ast/analysis.js';
import { indexProject } from '../ast/indexer.js';
import { maturityOfProject } from '../maturity/assess.js';
import { buildGraphDocument, type BuildOptions } from './build.js';
import { filterGraph } from './filter.js';
import type { GraphDocument, GraphFilterSpec } from './schema.js';

const { version } = createRequire(import.meta.url)('../../../package.json') as { version: string };

export type GraphRunOptions = Omit<BuildOptions, 'version'> & { filter?: GraphFilterSpec; signal?: AbortSignal };

// Index, analyse, grade by workspace maturity, and build the graph document: the same engines `guardian scan` uses, run once.
export async function buildGraphForWorkspace(ctx: Ctx, options: GraphRunOptions = {}): Promise<GraphDocument> {
  const { filter, signal, ...build } = options;
  const project = await indexProject(ctx, { signal });
  const base = analyzeProject(project, ctx.config);
  const run = maturityOfProject(project, base, ctx.config);
  const doc = buildGraphDocument({ project, analysis: base, findings: run.analysis.findings, config: ctx.config, maturity: run.active }, { ...build, version });
  return filter ? filterGraph(doc, filter) : doc;
}
