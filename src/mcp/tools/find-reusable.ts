import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { analyzeProject } from '../../core/ast/analysis.js';
import { indexShared } from '../../core/ast/shared-index.js';
import { describeAccount } from '../../core/context/account.js';
import { findReusable, renderFind } from '../../core/prompt/find.js';
import { recordUsage } from '../../db/client.js';
import { indexNotes, replyStructured } from './result.js';
import { findOutput } from './schemas.js';

const inputSchema = {
  query: z.string().min(1).max(2000).describe('What you are about to write, in plain words or with identifiers, e.g. "format a date for display".'),
  limit: z.number().int().min(1).max(20).optional().describe('Maximum number of candidates (default 8).'),
};

export function registerFindReusable(server: McpServer, ctx: Ctx): void {
  server.registerTool(
    'find_reusable_code',
    {
      title: 'Find reusable code',
      description:
        'Looks up existing functions and classes in this workspace that match what you are about to write, with the reason each one matched, who already uses it, the types it needs and any safety rules in its comments. ' +
        'Runs locally and never contacts a model. Says so plainly when nothing matches or a named identifier does not exist, so do not invent a helper in that case.',
      inputSchema,
      outputSchema: findOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ query, limit }, extra) =>
      replyStructured(async () => {
        const project = await indexShared(ctx, extra.signal);
        const { graph } = analyzeProject(project, ctx.config);
        const result = findReusable(project, graph, query, limit ?? 8, ctx.config.pythonRoots);
        recordUsage(ctx.db, 'find_reusable_code', result.tokens.originalTokens, result.tokens.finalTokens);
        const text = [renderFind(result), `${describeAccount(result.tokens)}`, ...indexNotes(project, ctx)].join('\n\n');
        // `query` is the caller's own input; it stays verbatim only while it still equals that input (see protectStructured).
        return { text, data: result, user: { query } };
      }),
  );
}
