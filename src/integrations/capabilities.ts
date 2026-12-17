import type { ClientCapability, ClientId } from './types.js';

// The capability matrix. It is the single source of truth: `guardian integrations list`, the adapters and docs/integrations.md
// all state what is in this table and nothing more. Re-verify it against the official pages in `sources` before changing a row.
// verified: 2026-11-26, from the vendors' own documentation. No real client was started: see docs/QUALITY-AND-VERIFICATION.md.
const VERIFIED = '2026-11-26';

export const CAPABILITIES: Record<ClientId, ClientCapability> = {
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    automation: 'per-prompt',
    mcp: { supported: true, transport: 'stdio (local), HTTP, SSE', files: ['claude mcp add (official command)', '.mcp.json (project scope)'], note: 'GuardStack prints the official `claude mcp add` command and does not edit ~/.claude.json.' },
    hooks: {
      supported: true,
      files: ['.claude/settings.local.json (not shared)', '~/.claude/settings.json (all projects)', '.claude/settings.json (shared)'],
      events: 'UserPromptSubmit runs before Claude processes a prompt; hookSpecificOutput.additionalContext is added to Claude\'s context (10,000 character cap)',
      trust: 'Project hooks run only after the workspace trust dialog is accepted; hooks can be listed with /hooks and switched off with disableAllHooks',
    },
    instructions: { file: 'CLAUDE.md' },
    limitations: [
      'Hook output is capped at 10,000 characters; longer text is replaced by a file path and a preview.',
      'A user report (issue 49063, v2.1.109) says additionalContext did not reach the model in the VS Code extension while it worked in the CLI. Not reproduced here; check it on your version.',
      'Text phrased as commands can trigger the client\'s prompt-injection defences, so the injected context is written as facts.',
    ],
    sources: ['https://code.claude.com/docs/en/hooks', 'https://code.claude.com/docs/en/mcp'],
    verified: VERIFIED,
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex CLI (ChatGPT-account coding agent)',
    automation: 'per-prompt',
    mcp: { supported: true, transport: 'stdio (local), streamable HTTP', files: ['~/.codex/config.toml', '.codex/config.toml (trusted projects only)'] },
    hooks: {
      supported: true,
      files: ['<repo>/.codex/hooks.json (trusted projects only)', '~/.codex/hooks.json'],
      events: 'UserPromptSubmit runs at turn scope; the Claude-compatible JSON schema is used; additionalContext is supported and its size is limited by additionalContextLimit',
      trust: 'Codex requires you to review and trust the exact hook definition (/hooks) before a non-managed hook runs; a changed hook is skipped until trusted again',
    },
    instructions: { file: 'AGENTS.md' },
    limitations: [
      'The hook does nothing until you trust it inside Codex; GuardStack cannot see the trust state and says so.',
      'The exact JSON shape of the UserPromptSubmit reply is taken from the Claude-compatible schema the OpenAI page names and from a third-party plugin that relies on it; confirm it on your Codex version.',
      'Hook command syntax on Windows (commandWindows) was not verified; use the PATH launcher and check /hooks.',
    ],
    sources: ['https://developers.openai.com/codex/hooks', 'https://developers.openai.com/codex/mcp', 'https://developers.openai.com/codex/config-basic'],
    verified: VERIFIED,
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    automation: 'session-start',
    mcp: { supported: true, transport: 'stdio, HTTP/SSE', files: ['.cursor/mcp.json', '~/.cursor/mcp.json'] },
    hooks: {
      supported: true,
      files: ['~/.cursor/hooks.json', '<repo>/.cursor/hooks.json (version-controlled by design)'],
      events: 'sessionStart may return additional_context for the conversation\'s initial context; beforeSubmitPrompt can only allow or block a prompt and cannot add context',
      trust: 'Project hooks run in trusted workspaces; the Hooks tab and the Hooks output channel show what ran',
    },
    instructions: { file: 'AGENTS.md' },
    limitations: [
      'There is no documented way to add task-specific context when a prompt is submitted, so GuardStack does not claim per-prompt injection for Cursor.',
      'sessionStart is documented as fire-and-forget: the agent loop does not wait for it or enforce its answer, and it does not run in cloud agents.',
      'The session-start text is a short reminder of the GuardStack tools; it cannot depend on the task because the prompt does not exist yet.',
      'User reports on the Cursor forum (topics 158452, 174143, 175948) say sessionStart additional_context did not reach the model in some versions and windows (for example a chat created while the window was still loading its hooks, and the Agents Window) although the hook ran. Not reproduced here; the GuardStack MCP tools do not depend on it.',
    ],
    sources: ['https://cursor.com/docs/hooks', 'https://cursor.com/docs/mcp'],
    verified: VERIFIED,
  },
  copilot: {
    id: 'copilot',
    name: 'GitHub Copilot (VS Code)',
    automation: 'none',
    mcp: { supported: true, transport: 'stdio, HTTP', files: ['.vscode/mcp.json'], note: 'The schema of .vscode/mcp.json was not re-fetched in this verification; see docs/integrations.md.' },
    hooks: {
      supported: false,
      files: ['.github/hooks/*.json'],
      events: 'Command hooks exist (generally available in Copilot CLI, preview in VS Code) but the documented prompt-submitted event is observational for command hooks; the additionalContext and modifiedPrompt outputs belong to the embedded Copilot SDK, not to the editor',
      trust: 'not applicable: GuardStack installs no Copilot hook',
    },
    instructions: { file: '.github/copilot-instructions.md' },
    limitations: [
      'No supported mechanism adds context when a prompt is submitted, so there is no automatic mode.',
      'MCP tools are used when Copilot decides to call them; custom instructions only ask it to.',
    ],
    sources: ['https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference', 'https://docs.github.com/en/copilot/reference/customization-cheat-sheet', 'https://code.visualstudio.com/docs/agent-customization/hooks'],
    verified: VERIFIED,
  },
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT (web and apps)',
    automation: 'none',
    mcp: { supported: false, transport: 'remote servers only (SSE, streaming HTTP)', files: [], note: 'Developer mode connects to remote MCP servers; it does not connect to local stdio processes.' },
    hooks: { supported: false, files: [], events: 'none', trust: 'not applicable' },
    instructions: { file: null },
    limitations: [
      'A local, private GuardStack server cannot be reached from chatgpt.com. Making it reachable would mean exposing a network endpoint that sends repository context off the machine, which this tool does not do.',
      'For ChatGPT-account coding workflows use the Codex CLI adapter; for the web app use `guardian integrations context` and paste the result yourself.',
    ],
    sources: ['https://developers.openai.com/api/docs/guides/developer-mode'],
    verified: VERIFIED,
  },
};

export const CLIENT_IDS = Object.keys(CAPABILITIES) as ClientId[];
export const isClientId = (value: string): value is ClientId => (CLIENT_IDS as string[]).includes(value);
