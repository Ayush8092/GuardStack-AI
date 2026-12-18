import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { analyzeProject } from '../../core/ast/analysis.js';
import { indexShared } from '../../core/ast/shared-index.js';
import { describeAccount } from '../../core/context/account.js';
import { CONTEXT_SCHEMA_VERSION } from '../../core/context/report.js';
import { resolvePolicy } from '../../core/llm/policy.js';
import { guidanceLines } from '../../core/maturity/guidance.js';
import { activeFor, viewOfProject } from '../../core/maturity/resolve.js';
import { MAX_PROMPT_CHARS, describeLlm, refinePrompt } from '../../core/prompt/refiner.js';
import { protectPrompt } from '../../core/prompt/untrusted.js';
import { maskSecrets } from '../../core/security/masker.js';
import { InputError } from '../../utils/errors.js';
import { indexNotes, replyStructured } from './result.js';
import { optimizeOutput } from './schemas.js';

const inputSchema = {
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS).describe('The developer request to turn into a precise, codebase-aware task.'),
};

export function registerOptimizePrompt(server: McpServer, ctx: Ctx): void {
  server.registerTool(
    'optimize_prompt',
    {
      title: 'Optimize prompt',
      description:
        'Adds codebase context to a coding request: the existing functions, types and modules to reuse, the files likely to change, dependencies, conventions, architectural constraints, ' +
        'testing guidance and the acceptance criteria found in the request. Built only from what the index contains. The original request is kept verbatim. Runs locally unless an external model is explicitly enabled. Call it first for any request that adds or changes code.',
      inputSchema,
      outputSchema: optimizeOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ prompt }, extra) =>
      replyStructured(async () => {
        if (!prompt.trim()) throw new InputError('The prompt is empty');
        const project = await indexShared(ctx, extra.signal);
        const analysis = analyzeProject(project, ctx.config);
        const { graph } = analysis;
        const view = viewOfProject(project, analysis);
        const active = activeFor(view, ctx.config.maturity);
        const refined = await refinePrompt(ctx, project, graph, prompt, resolvePolicy(ctx.config), { signal: extra.signal, maturity: { active, lines: guidanceLines(active, view, ctx.config.maturity, { untrusted: true }) } });

        const notes = [describeAccount(refined.tokens), describeLlm(refined), ...indexNotes(project, ctx)];
        if (refined.redactions > 0) notes.push(`${refined.redactions} secret(s) were redacted.`);
        // The refined prompt mixes the developer's request with entries copied from the repository, so its text is not trusted. It is
        // written again from the sections it was assembled from: the tool's headings and bullets come from that structure, and only the
        // request section, whose provenance is known (it is this call's own input, masked), stays verbatim.
        const refinedPrompt = maskSecrets(protectPrompt(refined.sections)).text;
        const text = `${refinedPrompt}\n\n${notes.join(' ')}`;
        return {
          text,
          data: {
            schemaVersion: CONTEXT_SCHEMA_VERSION,
            originalRequest: prompt.trim(),
            refinedPrompt,
            mode: refined.mode,
            externalModelUsed: refined.mode === 'used',
            noConfidentMatch: refined.noConfidentMatch,
            criteria: refined.criteria,
            plan: refined.plan,
            tokens: refined.tokens,
            index: refined.index,
            redactions: refined.redactions,
            warnings: refined.warnings,
            maturity: refined.maturity,
          },
          user: { originalRequest: prompt.trim() },
          prompts: { refinedPrompt: refined.sections },
        };
      }),
  );
}
