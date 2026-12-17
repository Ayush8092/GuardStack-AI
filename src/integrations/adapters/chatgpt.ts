import { CAPABILITIES } from '../capabilities.js';
import { UnsupportedError, type ClientAdapter } from '../types.js';

// Present so that the command line can say, accurately, why there is nothing to install.
const why = 'ChatGPT (web and apps) connects only to remote MCP servers and offers no hook for prompts. Reaching a local GuardStack server would mean exposing a network endpoint that sends repository context off this machine, which GuardStack does not do. Use the Codex CLI adapter for ChatGPT-account coding workflows, or run "guardian integrations context <task>" and paste the result.';

export const chatgpt: ClientAdapter = {
  id: 'chatgpt',
  capability: CAPABILITIES.chatgpt,
  defaultScope: 'project',
  detect: () => ({ found: false, evidence: [] }),
  plan: () => {
    throw new UnsupportedError(why);
  },
  candidates: () => [],
  nextSteps: () => [why],
  disclosure: () => [why],
};
