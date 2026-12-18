import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { analyzeProject } from '../../core/ast/analysis.js';
import { indexShared } from '../../core/ast/shared-index.js';
import { describeAccount, withFinalText } from '../../core/context/account.js';
import { guidanceLines, maturityData } from '../../core/maturity/guidance.js';
import { activeFor, viewOfProject } from '../../core/maturity/resolve.js';
import { buildContext } from '../../core/prompt/compressor.js';
import { resolveInside, toRelative } from '../../core/security/sandbox.js';
import { recordUsage } from '../../db/client.js';
import { indexNotes, replyStructured } from './result.js';
import { contextOutput } from './schemas.js';

const inputSchema = {
  query: z.string().max(500).optional().describe('What you are about to build. Files and symbols related to it are listed first.'),
  paths: z.array(z.string().max(300)).max(20).optional().describe('Limit the map to these files or folders (relative to the workspace).'),
  max_tokens: z.number().int().min(500).max(16000).optional().describe('Size budget for the map.'),
};

export function registerGetContext(server: McpServer, ctx: Ctx): void {
  server.registerTool(
    'get_codebase_context',
    {
      title: 'Get codebase context',
      description:
        'Returns a compact map of the files, exported functions, classes and types that already exist in this workspace. ' +
        'With a query, the best matches come first with the reason each was selected, the types and helpers they need, their callers and any safety rules in their comments; ' +
        'duplicate code is listed once. Call it before writing new code so existing helpers are reused instead of duplicated. Token figures are estimates.',
      inputSchema,
      outputSchema: contextOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ query, paths, max_tokens }, extra) =>
      replyStructured(async () => {
        const project = await indexShared(ctx, extra.signal);
        const analysis = analyzeProject(project, ctx.config);
        const { graph } = analysis;
        const view = viewOfProject(project, analysis);
        const active = activeFor(view, ctx.config.maturity);
        const scopes = (paths ?? []).map((p) => toRelative(ctx.root, resolveInside(ctx.root, p)));
        const built = buildContext(project, graph, { query, paths: scopes, budgetTokens: max_tokens ?? ctx.config.contextTokens, pythonRoots: ctx.config.pythonRoots, ...(active.profile === 'bootstrap' ? {} : { day1: false }) });
        const guidance = `# Workspace maturity guidance\n${guidanceLines(active, view, ctx.config.maturity, { untrusted: true }).map((l) => `- ${l}`).join('\n')}`;

        const r = built.report;
        const notes: string[] = [];
        if (built.omittedFiles > 0) notes.push(`${built.omittedFiles} file(s) did not fit the budget.`);
        if (built.symbolsDropped > 0) notes.push(`${built.symbolsDropped} export(s) were cut from partially listed files.`);
        if (r.compression.duplicatesSuppressed.length > 0) notes.push(`${r.compression.duplicatesSuppressed.reduce((n, g) => n + g.suppressed.length, 0)} duplicate listing(s) were suppressed; the kept entry names where else the code exists.`);
        if (r.compression.exportsTrimmedToNames > 0) notes.push(`${r.compression.exportsTrimmedToNames} export(s) of unrelated files are shown as names only.`);
        if (r.compression.rulesNotShownBecauseSymbolOmitted > 0) notes.push(`${r.compression.rulesNotShownBecauseSymbolOmitted} comment rule(s) belong to symbols left out by the budget.`);
        if (built.redactions > 0) notes.push(`${built.redactions} secret(s) were redacted.`);
        notes.push('Source files are never modified: only this text was compressed.', ...indexNotes(project, ctx));

        // The reply text is complete only now, so the final size is measured on it.
        const draft = `${built.text}\n\n${guidance}\n\n${describeAccount(r.tokens)} ${notes.join(' ')}`;
        const tokens = withFinalText(r.tokens, draft);
        const text = `${built.text}\n\n${guidance}\n\n${describeAccount(tokens)} ${notes.join(' ')}`;
        recordUsage(ctx.db, 'get_codebase_context', tokens.originalTokens, tokens.finalTokens);
        return { text, data: { ...r, tokens, maturity: maturityData(active) }, user: { query: (query ?? '').trim() } };
      }),
  );
}
