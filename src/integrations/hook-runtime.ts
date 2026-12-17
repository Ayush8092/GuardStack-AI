import path from 'node:path';
import { fitFramed, SESSION_REMINDER, skipReason } from './inject.js';
import type { ContextProvider } from './provider.js';
import { appendLog, findStateRoot, loadState, type State } from './state.js';
import type { ClientId } from './types.js';

// What a client's hook runs ("guardian integrations hook <client>"). It reads the hook input, decides from the repository's own state
// whether to act, and prints at most one JSON reply. It fails open: any problem (no state, manual mode, timeout, an error) prints nothing,
// so a hook can never block or delay a prompt beyond the configured time limit. It never exits with a blocking code.

const MAX_INPUT_BYTES = 1024 * 1024;
// The hooks GuardStack registers tell the client to give up after 20 seconds (15 for Cursor). Whatever timeoutMs says, the lookup is
// abandoned before that, so the hook ends by itself, fails open, and the client never has to kill it.
export const MAX_HOOK_LOOKUP_MS = 17000;

export type HookResult = { output: string | null; action: 'injected' | 'skipped' | 'error'; reason?: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Cursor replies only at session start; Claude Code and Codex only at prompt submit.
function reply(client: ClientId, text: string): string {
  if (client === 'cursor') return JSON.stringify({ additional_context: text });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
}

// Every directory the client names, in order: all workspace roots (a multi-root workspace has several), then the working directory. The first
// that lies in a repository with integrations set up decides, so the first root keeps priority and a root without setup no longer hides
// a later one that has it. Bounded so a hostile input cannot make the hook search for long.
const MAX_START_DIRECTORIES = 16;
export function startDirectories(input: Record<string, unknown>): string[] {
  const roots = Array.isArray(input.workspace_roots) ? input.workspace_roots : [];
  const all = [...roots, input.cwd].filter((v): v is string => typeof v === 'string' && path.isAbsolute(v));
  return [...new Set(all)].slice(0, MAX_START_DIRECTORIES);
}

export async function runHook(client: ClientId, rawInput: string, provider: ContextProvider, now: () => Date = () => new Date()): Promise<HookResult> {
  const started = Date.now();
  let root: string | null = null;
  let state: State | null = null;
  const done = (result: HookResult, extra: { tokens?: number; sections?: number } = {}): HookResult => {
    if (root && state) appendLog(root, state.privacy, { ts: now().toISOString(), client, event: client === 'cursor' ? 'sessionStart' : 'UserPromptSubmit', action: result.action, ...(result.reason ? { reason: result.reason } : {}), ...extra, ms: Date.now() - started });
    return result;
  };
  try {
    if (Buffer.byteLength(rawInput) > MAX_INPUT_BYTES) return { output: null, action: 'skipped', reason: 'input-too-large' };
    const input: unknown = JSON.parse(rawInput);
    if (!isObject(input)) return { output: null, action: 'skipped', reason: 'bad-input' };
    const starts = startDirectories(input);
    if (starts.length === 0) return { output: null, action: 'skipped', reason: 'no-directory' };
    for (const start of starts) {
      root = findStateRoot(start);
      if (root) break;
    }
    if (!root) return { output: null, action: 'skipped', reason: 'repository-not-set-up' };
    const loaded = loadState(root);
    if (!loaded || !loaded.ok) return { output: null, action: 'skipped', reason: 'state-invalid' };
    state = loaded.state;
    const mine = state.clients[client];
    if (!state.enabled) return done({ output: null, action: 'skipped', reason: 'repository-disabled' });
    if (!mine || !mine.enabled) return done({ output: null, action: 'skipped', reason: 'client-disabled' });
    if (mine.mode !== 'automatic') return done({ output: null, action: 'skipped', reason: 'manual-mode' });

    if (client === 'cursor') return done({ output: reply(client, SESSION_REMINDER), action: 'injected' }, { tokens: Math.ceil(SESSION_REMINDER.length / 4), sections: 1 });

    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    const why = skipReason(prompt, state.limits);
    if (why) return done({ output: null, action: 'skipped', reason: why });

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('timeout');
      }, Math.min(state?.limits.timeoutMs ?? 8000, MAX_HOOK_LOOKUP_MS));
    });
    try {
      const prepared = await Promise.race([provider({ root, prompt: prompt.trim().slice(0, state.limits.maxPromptChars), privacy: state.privacy, signal: controller.signal }), timeout]);
      if (prepared === 'timeout') return done({ output: null, action: 'skipped', reason: 'timeout' });
      if (prepared.body.length === 0) return done({ output: null, action: 'skipped', reason: 'nothing-relevant' });
      const framed = fitFramed(prepared.body, prepared.constraints, state.limits.maxContextTokens, prepared.indexComplete);
      if (framed.fitted.sections === 0) return done({ output: null, action: 'skipped', reason: 'nothing-fits' });
      return done({ output: reply(client, framed.text), action: 'injected' }, { tokens: framed.tokens, sections: framed.fitted.sections });
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (error) {
    return done({ output: null, action: 'error', reason: error instanceof Error ? error.name : 'error' });
  }
}
