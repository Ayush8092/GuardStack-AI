import type { Section } from './inject.js';
import { pathsOnlySection, selectSections, splitSections } from './inject.js';
import type { Privacy } from './state.js';

// The only file of the integration layer that reads the repository index. It is loaded on demand by the hook and by "integrations context",
// so every other module (adapters, engine, state) works without the analysis engine. Everything here is local: the policy is forced to
// "local", so refinePrompt never contacts a model, and nothing in this file opens a network connection.

export type Prepared = { body: Section[]; constraints: Section | null; indexComplete: boolean; confident: boolean };
export type ContextProvider = (input: { root: string; prompt: string; privacy: Privacy; signal: AbortSignal }) => Promise<Prepared>;

export const localProvider: ContextProvider = async ({ root, prompt, privacy, signal }) => {
  const [{ createContext }, { analyzeProject }, { indexProject }, { resolvePolicy }, { refinePrompt }, { closeDb }, { guidanceLines }, { activeFor, viewOfProject }, untrusted] = await Promise.all([
    import('../context.js'),
    import('../core/ast/analysis.js'),
    import('../core/ast/indexer.js'),
    import('../core/llm/policy.js'),
    import('../core/prompt/refiner.js'),
    import('../db/client.js'),
    import('../core/maturity/guidance.js'),
    import('../core/maturity/resolve.js'),
    import('../core/prompt/untrusted.js'),
  ]);
  const ctx = createContext(root);
  try {
    const project = await indexProject(ctx, { signal });
    const analysis = analyzeProject(project, ctx.config);
    const view = viewOfProject(project, analysis);
    const active = activeFor(view, ctx.config.maturity);
    const policy = resolvePolicy(ctx.config, { disabled: true });
    const refined = await refinePrompt(ctx, project, analysis.graph, prompt, policy, { signal, maturity: { active, lines: guidanceLines(active, view, ctx.config.maturity) } });
    const { body, constraints } = selectSections(splitSections(refined.text));
    if (privacy.level === 'paths-only') {
      const items = [...(refined.plan?.reuse ?? []), ...(refined.plan?.possible ?? [])];
      const only = pathsOnlySection(items, untrusted.promptText);
      return { body: only ? [only] : [], constraints: null, indexComplete: project.complete, confident: !refined.noConfidentMatch };
    }
    return { body, constraints, indexComplete: project.complete, confident: !refined.noConfidentMatch };
  } finally {
    closeDb(ctx.db);
  }
};
