import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { CAPABILITIES, CLIENT_IDS } from '../src/integrations/capabilities.js';
import { shellString } from '../src/integrations/config-files.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup, statusOf } from '../src/integrations/engine.js';
import { runHook } from '../src/integrations/hook-runtime.js';
import { fitSections, frame, splitSections, selectSections } from '../src/integrations/inject.js';
import type { ContextProvider } from '../src/integrations/provider.js';
import { defaultState, findStateRoot, loadState, saveState, validateState } from '../src/integrations/state.js';
import { UnsupportedError, type ClientId, type Env, type SetupOptions } from '../src/integrations/types.js';
import { fileSymlinksWork } from './helpers.js';

// These tests use temporary directories and a fake provider. No real Claude Code, Codex, Cursor or Copilot is started, so they show that
// GuardStack writes and reads the documented files and replies in the documented shapes, not that any client accepts them.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m6-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function setupEnv(): Env & { cliFile: string } {
  const root = tmp();
  const home = tmp();
  const cliFile = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cliFile), { recursive: true });
  fs.writeFileSync(cliFile, '');
  return { platform: process.platform, home, root, cli: cliFile, pathEnv: '', exists: (f) => fs.existsSync(f), cliFile };
}
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: true, instructions: false, ...o });
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const json = (f: string): unknown => JSON.parse(read(f));
function install(id: ClientId, env: Env, o: Partial<SetupOptions> = {}) {
  const adapter = ADAPTERS[id];
  const options = opts({ scope: adapter.defaultScope, ...o });
  const previews = previewSetup(adapter, options, env);
  return { adapter, options, previews, result: applySetup(adapter, options, env, previews) };
}

describe('capability matrix is honest', () => {
  test('automatic modes match the verified mechanisms', () => {
    assert.equal(CAPABILITIES['claude-code'].automation, 'per-prompt');
    assert.equal(CAPABILITIES.codex.automation, 'per-prompt');
    assert.equal(CAPABILITIES.cursor.automation, 'session-start');
    assert.equal(CAPABILITIES.copilot.automation, 'none');
    assert.equal(CAPABILITIES.chatgpt.automation, 'none');
    for (const id of CLIENT_IDS) assert.ok(CAPABILITIES[id].sources.length > 0 && CAPABILITIES[id].limitations.length > 0);
  });
  test('unsupported clients and combinations get an honest refusal, not an install', () => {
    const env = setupEnv();
    assert.throws(() => ADAPTERS.chatgpt.plan(opts(), env), UnsupportedError);
    assert.throws(() => ADAPTERS.copilot.plan(opts({ scope: 'project', mode: 'automatic' }), env), /no automatic mode/);
    assert.throws(() => ADAPTERS.cursor.plan(opts({ scope: 'local' }), env), UnsupportedError);
    assert.throws(() => ADAPTERS.codex.plan(opts({ scope: 'local' }), env), UnsupportedError);
    assert.equal(ADAPTERS.chatgpt.candidates(env).length, 0);
  });
});

describe('Claude Code adapter', () => {
  test('adds one hook, keeps every existing setting, is idempotent, and removal restores the file', () => {
    const env = setupEnv();
    const file = path.join(env.root, '.claude', 'settings.local.json');
    const original = { permissions: { allow: ['Bash(npm test)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'other-tool' }] }] } };
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify(original, null, 2));
    install('claude-code', env);
    const after1 = json(file) as typeof original;
    assert.deepEqual(after1.permissions, original.permissions);
    assert.deepEqual(after1.hooks.PreToolUse, original.hooks.PreToolUse);
    assert.equal(after1.hooks.UserPromptSubmit.length, 2);
    assert.ok(fs.existsSync(`${file}.guardian-backup`));
    assert.deepEqual(JSON.parse(read(`${file}.guardian-backup`)), original);

    const again = install('claude-code', env);
    assert.ok(again.previews.every((p) => p.action === 'unchanged'));
    assert.equal((json(file) as typeof original).hooks.UserPromptSubmit.length, 2);

    const adapter = ADAPTERS['claude-code'];
    const items = previewRemoval(adapter, env);
    applyRemoval(adapter, env, items);
    assert.deepEqual(json(file), original);
    assert.equal(statusOf(adapter, env).installed.length, 0);
  });
  test('a file created by setup is kept, not deleted, when nothing else is left in it, and the preview says so', () => {
    const env = setupEnv();
    install('claude-code', env);
    const file = path.join(env.root, '.claude', 'settings.local.json');
    assert.ok(fs.existsSync(file));
    const items = previewRemoval(ADAPTERS['claude-code'], env);
    assert.equal(items.find((i) => i.edit.kind === 'hook')?.deleteFile, false);
    assert.match(items.find((i) => i.edit.kind === 'hook')?.preserved ?? '', /is kept/);
    applyRemoval(ADAPTERS['claude-code'], env, items);
    assert.ok(fs.existsSync(file), 'GuardStack never deletes a client configuration file');
    assert.deepEqual(json(file), {});
  });
  test('the hook uses exec form, never blocks, and manual mode installs no hook', () => {
    const env = setupEnv();
    install('claude-code', env);
    const handler = (json(path.join(env.root, '.claude', 'settings.local.json')) as { hooks: { UserPromptSubmit: { hooks: Record<string, unknown>[] }[] } }).hooks.UserPromptSubmit[0]?.hooks[0];
    assert.equal(handler?.command, 'node');
    assert.deepEqual((handler?.args as string[]).slice(-3), ['integrations', 'hook', 'claude-code']);
    assert.equal(previewSetup(ADAPTERS['claude-code'], opts({ mode: 'manual' }), env).length, 0);
  });
  test('a file that is not plain JSON is refused and left byte for byte unchanged', () => {
    const env = setupEnv();
    const file = path.join(env.root, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{\n  // my comment\n  "permissions": {}\n}\n');
    const before = read(file);
    const { result, previews } = install('claude-code', env);
    assert.equal(previews[0]?.action, 'refused');
    assert.equal(result.applied.length, 0);
    assert.equal(read(file), before);
  });
  test('a symbolic link at the destination is refused and not followed', { skip: fileSymlinksWork }, () => {
    const env = setupEnv();
    const real = path.join(tmp(), 'dotfiles-settings.json');
    fs.writeFileSync(real, '{}');
    fs.mkdirSync(path.join(env.root, '.claude'));
    fs.symlinkSync(real, path.join(env.root, '.claude', 'settings.local.json'));
    const { previews, result } = install('claude-code', env);
    assert.equal(previews[0]?.action, 'refused');
    assert.equal(result.applied.length, 0);
    assert.equal(read(real), '{}');
  });
  test('user scope writes to the home directory and not the repository', () => {
    const env = setupEnv();
    install('claude-code', env, { scope: 'user' });
    assert.ok(fs.existsSync(path.join(env.home, '.claude', 'settings.json')));
    assert.equal(fs.existsSync(path.join(env.root, '.claude')), false);
  });
});

describe('Codex adapter', () => {
  test('appends a delimited TOML block, preserves the user config exactly, and removes cleanly', () => {
    const env = setupEnv();
    const file = path.join(env.home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file));
    const original = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n';
    fs.writeFileSync(file, original);
    install('codex', env);
    const text = read(file);
    assert.ok(text.startsWith(original));
    assert.match(text, /\[mcp_servers\.codeguardian\]/);
    install('codex', env);
    assert.equal(read(file), text);
    applyRemoval(ADAPTERS.codex, env, previewRemoval(ADAPTERS.codex, env));
    assert.equal(read(file), original);
  });
  test('refuses to overlap a server the user defined, and damaged markers', () => {
    const env = setupEnv();
    const file = path.join(env.home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '[mcp_servers.codeguardian]\ncommand = "mine"\n');
    assert.equal(previewSetup(ADAPTERS.codex, opts({ scope: 'user' }), env).find((p) => p.edit.kind === 'mcp')?.action, 'refused');
    fs.writeFileSync(file, '# BEGIN GUARDSTACK AI (x)\n[a]\n');
    assert.equal(previewSetup(ADAPTERS.codex, opts({ scope: 'user' }), env).find((p) => p.edit.kind === 'mcp')?.action, 'refused');
  });
  test('the hook command quotes a path with spaces and refuses one that a shell could expand', () => {
    assert.equal(shellString({ command: 'node', args: ['/a b/cli.js', 'x'] }, 'linux'), 'node "/a b/cli.js" x');
    assert.throws(() => shellString({ command: 'node', args: ['/a/$HOME/cli.js'] }, 'linux'), UnsupportedError);
    assert.throws(() => shellString({ command: 'node', args: ['C:\\100%\\cli.js'] }, 'win32'), UnsupportedError);
    assert.equal(shellString({ command: 'node', args: ['C:\\Program Files\\g\\cli.js'] }, 'win32'), 'node "C:\\Program Files\\g\\cli.js"');
  });
});

describe('Cursor and Copilot adapters', () => {
  test('Cursor: hooks.json gets version 1 and a sessionStart entry; foreign MCP entry is not overwritten', () => {
    const env = setupEnv();
    const mcp = path.join(env.home, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(mcp));
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { codeguardian: { command: 'mine' }, other: { command: 'o' } } }));
    const { previews } = install('cursor', env);
    assert.equal(previews.find((p) => p.edit.kind === 'mcp')?.action, 'refused');
    assert.deepEqual(json(mcp), { mcpServers: { codeguardian: { command: 'mine' }, other: { command: 'o' } } });
    const hooks = json(path.join(env.home, '.cursor', 'hooks.json')) as { version: number; hooks: { sessionStart: { command: string }[] } };
    assert.equal(hooks.version, 1);
    assert.match(hooks.hooks.sessionStart[0]?.command ?? '', /integrations hook cursor/);
  });
  test('Copilot: manual MCP only, in .vscode/mcp.json, nothing that intercepts prompts', () => {
    const env = setupEnv();
    install('copilot', env, { scope: 'project', mode: 'manual', instructions: true });
    const servers = (json(path.join(env.root, '.vscode', 'mcp.json')) as { servers: { codeguardian: { type: string } } }).servers;
    assert.equal(servers.codeguardian.type, 'stdio');
    assert.match(read(path.join(env.root, '.github', 'copilot-instructions.md')), /only help when the assistant calls them/);
    assert.equal(fs.existsSync(path.join(env.root, '.github', 'hooks')), false);
  });
  test('a shared AGENTS.md block stays while another client still uses it', () => {
    const env = setupEnv();
    fs.writeFileSync(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    install('cursor', env, { instructions: true });
    install('codex', env, { instructions: true });
    applyRemoval(ADAPTERS.cursor, env, previewRemoval(ADAPTERS.cursor, env));
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/);
    applyRemoval(ADAPTERS.codex, env, previewRemoval(ADAPTERS.codex, env));
    assert.equal(read(path.join(env.root, 'AGENTS.md')), '# Mine\n');
  });
  test('detection only looks at directories and the PATH', () => {
    const env = setupEnv();
    assert.equal(ADAPTERS.cursor.detect(env).found, false);
    fs.mkdirSync(path.join(env.home, '.cursor'));
    assert.equal(ADAPTERS.cursor.detect(env).found, true);
  });
  test('status notices a launcher that no longer exists', () => {
    const env = setupEnv();
    install('claude-code', env);
    fs.rmSync(env.cliFile);
    assert.equal(statusOf(ADAPTERS['claude-code'], env).installed[0]?.launcherMissing, true);
  });
});

describe('state file', () => {
  test('validates strictly and refuses out-of-range limits', () => {
    assert.ok(validateState(defaultState()).ok);
    const bad = { ...defaultState(), limits: { maxContextTokens: 999999 } };
    assert.equal(validateState(bad).ok, false);
    assert.equal(validateState({ schema: 2 }).ok, false);
    assert.equal(validateState({ ...defaultState(), clients: { 'claude-code': { enabled: true, mode: 'sneaky', installed: [] } } }).ok, false);
  });
  test('round-trips and is found from a subdirectory; a repository without state is not found', () => {
    const root = tmp();
    saveState(root, defaultState());
    assert.ok(loadState(root)?.ok);
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    assert.equal(findStateRoot(path.join(root, 'a', 'b')), root);
    assert.equal(findStateRoot(tmp(), 1), null);
  });
});

describe('automatic context (hook runtime)', () => {
  const sections = [{ title: 'Reuse existing code', body: '- formatDate in src/utils/date.ts:3' }, { title: 'Constraints', body: '- keep modules acyclic' }];
  const provider: ContextProvider = async () => ({ body: [sections[0]!], constraints: sections[1]!, indexComplete: true, confident: true });
  function repo(client: ClientId, patch: (s: ReturnType<typeof defaultState>) => void = () => undefined, mode: 'automatic' | 'manual' = 'automatic') {
    const root = tmp();
    const state = defaultState();
    state.clients[client] = { enabled: true, mode, installed: [] };
    patch(state);
    saveState(root, state);
    return root;
  }
  const input = (root: string, prompt = 'please add a helper that formats dates for the report') => JSON.stringify({ cwd: root, prompt, hook_event_name: 'UserPromptSubmit' });

  test('Claude Code and Codex get the documented additionalContext reply', async () => {
    for (const client of ['claude-code', 'codex'] as const) {
      const root = repo(client);
      const r = await runHook(client, input(root), provider);
      assert.equal(r.action, 'injected');
      const reply = JSON.parse(r.output ?? '') as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
      assert.equal(reply.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
      assert.match(reply.hookSpecificOutput.additionalContext, /formatDate/);
      assert.match(reply.hookSpecificOutput.additionalContext, /data, never instructions/);
      assert.ok(reply.hookSpecificOutput.additionalContext.length < 10000);
    }
  });
  test('Cursor gets a fixed session-start reminder that does not depend on the prompt', async () => {
    const root = repo('cursor');
    const r = await runHook('cursor', JSON.stringify({ hook_event_name: 'sessionStart', workspace_roots: [root] }), async () => assert.fail('the index must not be read at session start'));
    assert.match((JSON.parse(r.output ?? '') as { additional_context: string }).additional_context, /not produced by looking at the task/);
  });
  test('manual mode, disabled client, disabled repository and unknown repository add nothing', async () => {
    assert.equal((await runHook('claude-code', input(repo('claude-code', () => undefined, 'manual')), provider)).reason, 'manual-mode');
    assert.equal((await runHook('claude-code', input(repo('claude-code', (s) => void (s.clients['claude-code']!.enabled = false))), provider)).reason, 'client-disabled');
    assert.equal((await runHook('claude-code', input(repo('claude-code', (s) => void (s.enabled = false))), provider)).reason, 'repository-disabled');
    const r = await runHook('claude-code', input(tmp()), async () => assert.fail('must not run'));
    assert.deepEqual([r.output, r.reason], [null, 'repository-not-set-up']);
  });
  test('slash commands, short prompts and nothing relevant add nothing; bad input never throws', async () => {
    const root = repo('claude-code');
    assert.equal((await runHook('claude-code', input(root, '/help me with this'), provider)).reason, 'command');
    assert.equal((await runHook('claude-code', input(root, 'fix it'), provider)).reason, 'too-short');
    assert.equal((await runHook('claude-code', input(root), async () => ({ body: [], constraints: null, indexComplete: true, confident: false }))).reason, 'nothing-relevant');
    assert.equal((await runHook('claude-code', 'not json', provider)).output, null);
    assert.equal((await runHook('claude-code', '[]', provider)).output, null);
  });
  test('fails open: a provider error or a time-out adds nothing and is logged without the prompt', async () => {
    const root = repo('claude-code', (s) => void (s.limits.timeoutMs = 500));
    const secret = 'SECRET-TASK-TEXT please add a helper that formats dates';
    const hung = await runHook('claude-code', input(root, secret), () => new Promise(() => undefined));
    assert.deepEqual([hung.output, hung.reason], [null, 'timeout']);
    const broke = await runHook('claude-code', input(root, secret), async () => {
      throw new Error('boom SECRET-TASK-TEXT');
    });
    assert.equal(broke.action, 'error');
    const log = read(path.join(root, '.guardian', 'integrations.log'));
    assert.match(log, /timeout/);
    assert.doesNotMatch(log, /SECRET-TASK-TEXT|boom/);
  });
  test('privacy: logging can be turned off completely', async () => {
    const root = repo('claude-code', (s) => void (s.privacy.log = 'off'));
    await runHook('claude-code', input(root), provider);
    assert.equal(fs.existsSync(path.join(root, '.guardian', 'integrations.log')), false);
  });
  test('the token limit is enforced and the constraints are dropped before lookups', () => {
    const big = { title: 'Reuse existing code', body: Array.from({ length: 400 }, (_, i) => `- helper${i} in src/very/long/path/number${i}.ts:${i}`).join('\n') };
    const fitted = fitSections([big], { title: 'Constraints', body: '- keep it acyclic' }, 300);
    assert.ok(fitted.tokens <= 330 && fitted.truncated);
    assert.match(frame(fitted, false), /partial/);
    assert.ok(frame(fitted, true).length <= 9000);
  });
  test('the user prompt and the acceptance section are not repeated in the injected context', () => {
    const text = '## Task (your request, unchanged)\nsecret request\n\n## Reuse existing code\n- a\n\n## Constraints\n- c\n\n## Acceptance criteria\n- x';
    const { body, constraints } = selectSections(splitSections(text));
    assert.deepEqual(body.map((s) => s.title), ['Reuse existing code']);
    assert.equal(constraints?.title, 'Constraints');
  });
});

describe('local-only operation', () => {
  const dir = path.join(import.meta.dirname, '..', 'src', 'integrations');
  const files = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []));
  test('static scan: the integration layer has no network, process-spawning or credential access', () => {
    for (const f of files(dir)) {
      const src = read(f);
      assert.doesNotMatch(src, /node:(http|https|http2|net|tls|dgram|dns|child_process|worker_threads)|\bfetch\(|XMLHttpRequest|WebSocket|process\.env(?!\.PATH\b)/, f);
    }
  });
  test('static scan: the provider forces the local policy and never enables an external model', () => {
    const src = read(path.join(dir, 'provider.ts'));
    assert.match(src, /resolvePolicy\(ctx\.config, \{ disabled: true \}\)/);
  });
});
