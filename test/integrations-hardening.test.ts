import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { ConfigChangedError, shellString, writeConfig } from '../src/integrations/config-files.js';
import { applyRemoval, applySetup, inspectState, previewRemoval, previewSetup, setupWarnings, statusOf } from '../src/integrations/engine.js';
import { MAX_HOOK_LOOKUP_MS, runHook } from '../src/integrations/hook-runtime.js';
import { fitFramed, type Section } from '../src/integrations/inject.js';
import type { ContextProvider } from '../src/integrations/provider.js';
import { defaultState, loadState, saveState } from '../src/integrations/state.js';
import type { ClientId, Env, SetupOptions } from '../src/integrations/types.js';
import { UnsupportedError } from '../src/integrations/types.js';
import { estimateTokens } from '../src/utils/tokens.js';
import { fileSymlinksWork } from './helpers.js';

// Regression tests for the Milestone 6 hardening pass (state handling, lost updates, ownership, workflow audit). Like the M6 tests they
// use temporary directories and a fake provider; no real AI client is started.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m6h-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

type TestEnv = Env & { cliFile: string };
function setupEnv(): TestEnv {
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
const stateFile = (env: Env): string => path.join(env.root, '.guardian', 'integrations.json');
function install(id: ClientId, env: Env, o: Partial<SetupOptions> = {}) {
  const adapter = ADAPTERS[id];
  const options = opts({ scope: adapter.defaultScope, ...o });
  const previews = previewSetup(adapter, options, env);
  return { adapter, options, previews, result: applySetup(adapter, options, env, previews) };
}
const remove = (id: ClientId, env: Env) => {
  const items = previewRemoval(ADAPTERS[id], env);
  return { items, result: applyRemoval(ADAPTERS[id], env, items) };
};
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const damageState = (env: Env, text = '{ this is not json'): void => write(stateFile(env), text);

// ---- Task 1: integration state handling -------------------------------------------------------------------------------------

describe('state: a missing file may be initialised, an invalid one is never replaced', () => {
  test('invalid state during setup: refused, state and client files untouched, recovery explained', () => {
    for (const bad of ['{ this is not json', '{"schema":2}', JSON.stringify({ schema: 1, enabled: 'yes' }), '[]', '']) {
      const env = setupEnv();
      damageState(env, bad);
      const { result, previews } = install('claude-code', env);
      assert.equal(previews[0]?.action, 'add', 'the preview itself is fine; the refusal happens before any write');
      assert.ok(result.blocked, `blocked for ${JSON.stringify(bad)}`);
      assert.match(result.blocked ?? '', /never replaces that file/);
      assert.match(result.blocked ?? '', /Recover by repairing it/);
      assert.equal(result.applied.length, 0);
      assert.equal(read(stateFile(env)), bad, 'the invalid state file is byte for byte unchanged');
      assert.equal(fs.existsSync(path.join(env.root, '.claude')), false, 'no client file was written');
    }
  });
  test('a state file that is a symbolic link counts as invalid and is not followed or replaced', { skip: fileSymlinksWork }, () => {
    const env = setupEnv();
    const real = path.join(tmp(), 'real-state.json');
    fs.writeFileSync(real, JSON.stringify(defaultState()));
    fs.mkdirSync(path.join(env.root, '.guardian'));
    fs.symlinkSync(real, stateFile(env));
    assert.equal(inspectState(env.root).kind, 'invalid');
    const { result } = install('claude-code', env);
    assert.ok(result.blocked);
    assert.equal(fs.lstatSync(stateFile(env)).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(env.root, '.claude')), false);
  });
  test('missing state is initialised by setup', () => {
    const env = setupEnv();
    assert.equal(inspectState(env.root).kind, 'missing');
    const { result } = install('claude-code', env);
    assert.equal(result.blocked, undefined);
    assert.equal(inspectState(env.root).kind, 'valid');
  });
  test('invalid state during removal: exact client entries go, the record is not touched, the file a record would have deleted stays', () => {
    const env = setupEnv();
    install('claude-code', env, { instructions: true });
    const hookFile = path.join(env.root, '.claude', 'settings.local.json');
    damageState(env);
    const { items, result } = remove('claude-code', env);
    assert.equal(result.failed, null);
    assert.equal(items.find((i) => i.edit.kind === 'hook')?.action, 'remove');
    assert.equal(items.find((i) => i.edit.kind === 'hook')?.deleteFile, false, 'whether setup created the file is unknown, so the file is kept');
    assert.deepEqual(json(hookFile), {}, 'only the hook was removed');
    assert.doesNotMatch(read(path.join(env.root, 'CLAUDE.md')), /GUARDSTACK/, 'CLAUDE.md belongs to Claude Code alone, so its block is removed');
    assert.equal(read(stateFile(env)), '{ this is not json');
  });
  test('invalid state during removal keeps the shared AGENTS.md block and says why', () => {
    const env = setupEnv();
    write(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    install('cursor', env, { instructions: true });
    install('codex', env, { instructions: true });
    damageState(env);
    const { items } = remove('cursor', env);
    const shared = items.find((i) => i.edit.kind === 'instructions');
    assert.equal(shared?.action, 'kept-shared');
    assert.match(shared?.problem ?? '', /cannot be established/);
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/);
    assert.equal(read(stateFile(env)), '{ this is not json');
  });
  test('missing state with several clients on a shared AGENTS.md: the block is preserved, nothing is invented', () => {
    const env = setupEnv();
    write(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    install('cursor', env, { instructions: true });
    install('codex', env, { instructions: true });
    fs.rmSync(path.join(env.root, '.guardian'), { recursive: true });

    const first = remove('cursor', env);
    assert.equal(first.items.find((i) => i.edit.kind === 'instructions')?.action, 'kept-shared');
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/);
    assert.equal(fs.existsSync(path.join(env.home, '.cursor', 'hooks.json')) && (json(path.join(env.home, '.cursor', 'hooks.json')) as { hooks?: unknown }).hooks !== undefined, false, "Cursor's own hook entry was still removed");

    remove('codex', env);
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/, 'still kept: with no record, ownership by another client cannot be ruled out');
    assert.equal(fs.existsSync(stateFile(env)), false, 'removal does not create a state file');
  });
  test('valid state: removing one client keeps the shared block for the other, the last removal restores the file', () => {
    const env = setupEnv();
    write(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    install('cursor', env, { instructions: true });
    install('codex', env, { instructions: true });
    remove('cursor', env);
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/);
    const loaded = loadState(env.root);
    assert.ok(loaded?.ok);
    if (loaded?.ok) assert.deepEqual(Object.keys(loaded.state.clients), ['codex']);
    remove('codex', env);
    assert.equal(read(path.join(env.root, 'AGENTS.md')), '# Mine\n');
  });
  test('valid state that lost another client\'s record: that client\'s own entries still protect the shared block', () => {
    const env = setupEnv();
    write(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    install('cursor', env, { instructions: true });
    install('codex', env, { instructions: true });
    const loaded = loadState(env.root);
    assert.ok(loaded?.ok);
    if (loaded?.ok) {
      delete loaded.state.clients.codex;
      saveState(env.root, loaded.state);
    }
    const { items } = remove('cursor', env);
    assert.equal(items.find((i) => i.edit.kind === 'instructions')?.action, 'kept-shared');
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/);
  });
  test('recovery: after the user repairs the state file, setup and removal work again', () => {
    const env = setupEnv();
    damageState(env);
    assert.ok(install('claude-code', env).result.blocked);
    // repair by hand: valid content in the same file
    write(stateFile(env), `${JSON.stringify(defaultState(), null, 2)}\n`);
    const fixed = install('claude-code', env);
    assert.equal(fixed.result.blocked, undefined);
    assert.equal(fixed.result.applied.length, 1);
    const loaded = loadState(env.root);
    assert.ok(loaded?.ok && loaded.state.clients['claude-code']?.installed.length === 1);
    assert.equal(remove('claude-code', env).result.failed, null);
    assert.equal(fs.existsSync(path.join(env.root, '.claude', 'settings.local.json')), true, 'even a repaired record that says setup created the file does not delete it');
  });
  test('recovery: deleting the unreadable file starts a fresh record', () => {
    const env = setupEnv();
    damageState(env);
    fs.rmSync(stateFile(env));
    assert.equal(install('claude-code', env).result.blocked, undefined);
    assert.equal(inspectState(env.root).kind, 'valid');
  });
  test('a setup whose only write was refused does not register the client', () => {
    const env = setupEnv();
    const file = path.join(env.root, '.claude', 'settings.local.json');
    const options = opts();
    const previews = previewSetup(ADAPTERS['claude-code'], options, env);
    write(file, '{"changed":true}\n');
    const result = applySetup(ADAPTERS['claude-code'], options, env, previews);
    assert.ok(result.failed);
    assert.equal(inspectState(env.root).kind, 'missing');
  });
});

// ---- Task 2: lost updates ---------------------------------------------------------------------------------------------------

describe('configuration lost updates', () => {
  const settings = (env: Env): string => path.join(env.root, '.claude', 'settings.local.json');

  test('a file changed between preview and apply is not overwritten and setup says so', () => {
    const env = setupEnv();
    write(settings(env), '{"permissions":{}}\n');
    const options = opts();
    const previews = previewSetup(ADAPTERS['claude-code'], options, env);
    assert.equal(previews[0]?.action, 'add');
    const concurrent = '{"permissions":{"allow":["Bash(npm test)"]},"added-by":"the user, after the preview"}\n';
    fs.writeFileSync(settings(env), concurrent);

    const result = applySetup(ADAPTERS['claude-code'], options, env, previews);
    assert.ok(result.failed);
    assert.match(result.failed?.problem ?? '', /changed after the preview/);
    assert.match(result.failed?.problem ?? '', /guardian integrations setup claude-code" again/);
    assert.equal(read(settings(env)), concurrent, 'the concurrent change is untouched');
    assert.equal(fs.existsSync(`${settings(env)}.guardian-backup`), false, 'no backup of a file that was not replaced');
    assert.deepEqual(fs.readdirSync(path.dirname(settings(env))), ['settings.local.json'], 'no staged temporary file is left behind');

    const again = install('claude-code', env);
    assert.equal(again.result.failed, null, 'running setup again, as the message says, works');
    assert.match(read(settings(env)), /added-by/);
    assert.match(read(settings(env)), /UserPromptSubmit/);
  });
  test('a file that appeared after a preview that saw none is not overwritten either', () => {
    const env = setupEnv();
    const options = opts();
    const previews = previewSetup(ADAPTERS['claude-code'], options, env);
    assert.equal(previews[0]?.before, null);
    write(settings(env), '{"mine":1}\n');
    const result = applySetup(ADAPTERS['claude-code'], options, env, previews);
    assert.match(result.failed?.problem ?? '', /changed after the preview/);
    assert.equal(read(settings(env)), '{"mine":1}\n');
  });
  test('a file deleted after the preview is not recreated from a stale preview', () => {
    const env = setupEnv();
    write(settings(env), '{"mine":1}\n');
    const options = opts();
    const previews = previewSetup(ADAPTERS['claude-code'], options, env);
    fs.rmSync(settings(env));
    const result = applySetup(ADAPTERS['claude-code'], options, env, previews);
    assert.match(result.failed?.problem ?? '', /changed after the preview/);
    assert.equal(fs.existsSync(settings(env)), false);
  });
  test('a change in the last instant before the replacement is caught too, leaving no backup and no staged file', () => {
    const dir = tmp();
    const file = path.join(dir, 'settings.json');
    const original = '{"a":1}\n';
    fs.writeFileSync(file, original);
    assert.throws(
      () => writeConfig(file, undefined, '{"a":2}\n', false, original, { beforeRename: () => fs.writeFileSync(file, 'concurrent edit') }),
      ConfigChangedError,
    );
    assert.equal(read(file), 'concurrent edit');
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  });
  test('backup keeps the original, unmodified file, and survives later setups', () => {
    const env = setupEnv();
    const original = '{ "permissions" :   {"allow":[ "x" ]} }\n'; // odd formatting on purpose: the backup must be byte for byte
    write(settings(env), original);
    install('claude-code', env);
    assert.equal(read(`${settings(env)}.guardian-backup`), original);
    install('claude-code', env, { launcher: 'bin' });
    assert.equal(read(`${settings(env)}.guardian-backup`), original, 'an existing backup is never overwritten');
    assert.match(read(settings(env)), /"guardian"/);
  });
  test('removal is protected the same way: a file changed after the removal preview is kept', () => {
    const env = setupEnv();
    install('claude-code', env);
    const items = previewRemoval(ADAPTERS['claude-code'], env);
    const concurrent = `${read(settings(env)).trimEnd().slice(0, -1)},"added":true}\n`;
    fs.writeFileSync(settings(env), concurrent);
    const result = applyRemoval(ADAPTERS['claude-code'], env, items);
    assert.match(result.failed?.problem ?? '', /changed after the preview/);
    assert.match(result.failed?.problem ?? '', /remove claude-code" again/);
    assert.equal(read(settings(env)), concurrent);
    assert.ok(loadState(env.root)?.ok && (loadState(env.root) as { state: { clients: Record<string, unknown> } }).state.clients['claude-code'], 'the record still lists the client');
  });
  test('the rewrite of a file setup created is protected too (and it is never deleted)', () => {
    const env = setupEnv();
    install('claude-code', env);
    const items = previewRemoval(ADAPTERS['claude-code'], env);
    assert.equal(items.find((i) => i.edit.kind === 'hook')?.deleteFile, false);
    const concurrent = '{"hooks":{},"mine":true}\n';
    fs.writeFileSync(settings(env), concurrent);
    const result = applyRemoval(ADAPTERS['claude-code'], env, items);
    assert.ok(result.failed);
    assert.equal(read(settings(env)), concurrent);
  });
  test('a symbolic link appearing at the destination is still refused and not followed (secure-file checks are kept)', { skip: fileSymlinksWork }, () => {
    const env = setupEnv();
    write(settings(env), '{}\n');
    const options = opts();
    const previews = previewSetup(ADAPTERS['claude-code'], options, env);
    const elsewhere = path.join(tmp(), 'other.json');
    fs.writeFileSync(elsewhere, '{}\n');
    fs.rmSync(settings(env));
    fs.symlinkSync(elsewhere, settings(env));
    const result = applySetup(ADAPTERS['claude-code'], options, env, previews);
    assert.ok(result.failed);
    assert.equal(read(elsewhere), '{}\n');
  });
});

// ---- Task 3: ownership ------------------------------------------------------------------------------------------------------

describe('ownership: resembling a GuardStack entry is not enough', () => {
  const claudeFile = (env: Env): string => path.join(env.root, '.claude', 'settings.local.json');
  const exactHandler = (cli: string): Record<string, unknown> => ({ type: 'command', command: 'node', args: [cli, 'integrations', 'hook', 'claude-code'], timeout: 20, statusMessage: 'GuardStack: preparing context' });
  const settingsWith = (groups: unknown[]): string => `${JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, hooks: { UserPromptSubmit: groups } }, null, 2)}\n`;

  test('Claude Code: lookalike hooks with user-defined settings are refused on setup and preserved byte for byte on removal', () => {
    const env = setupEnv();
    const exact = exactHandler(env.cli);
    const variants: Record<string, unknown[]> = {
      'extra field (env)': [{ hooks: [{ ...exact, env: { MY_TOKEN: 'keep-me' } }] }],
      'extra field (async)': [{ hooks: [{ ...exact, async: true }] }],
      'different timeout': [{ hooks: [{ ...exact, timeout: 60 }] }],
      'different status message': [{ hooks: [{ ...exact, statusMessage: 'my own message' }] }],
      'extra leading argument': [{ hooks: [{ ...exact, args: ['--inspect', env.cli, 'integrations', 'hook', 'claude-code'] }] }],
      'another tool with the same subcommand': [{ hooks: [{ ...exact, args: ['/opt/other/tool.js', 'integrations', 'hook', 'claude-code'] }] }],
      'a cli.js outside a bin directory': [{ hooks: [{ ...exact, args: [path.join(env.root, 'cli.js'), 'integrations', 'hook', 'claude-code'] }] }],
      'a relative launcher path': [{ hooks: [{ ...exact, args: ['bin/cli.js', 'integrations', 'hook', 'claude-code'] }] }],
      'inside a group with a matcher': [{ matcher: 'Bash', hooks: [exact] }],
      'inside a group with other settings': [{ hooks: [exact], note: 'mine' }],
    };
    for (const [name, groups] of Object.entries(variants)) {
      write(claudeFile(env), settingsWith(groups));
      const before = fs.readFileSync(claudeFile(env));

      const hook = previewSetup(ADAPTERS['claude-code'], opts(), env).find((p) => p.edit.kind === 'hook');
      assert.equal(hook?.action, 'refused', name);
      assert.match(hook?.problem ?? '', /cannot tell whether it owns it/, name);
      assert.equal(applySetup(ADAPTERS['claude-code'], opts(), env, previewSetup(ADAPTERS['claude-code'], opts(), env)).applied.length, 0, name);

      const { items, result } = remove('claude-code', env);
      assert.equal(items.find((i) => i.edit.kind === 'hook')?.action, 'refused', name);
      assert.equal(result.done.length, 0, name);
      assert.ok(statusOf(ADAPTERS['claude-code'], env).problems.length > 0, `${name}: status reports it`);
      assert.ok(fs.readFileSync(claudeFile(env)).equals(before), `${name}: file preserved byte for byte`);
      assert.equal(fs.existsSync(`${claudeFile(env)}.guardian-backup`), false, name);
    }
  });
  test('Claude Code: our exact entry is still recognised beside a user hook in the same group, and only ours is removed', () => {
    const env = setupEnv();
    const user = { type: 'command', command: 'user-tool', env: { A: '1' } };
    write(claudeFile(env), settingsWith([{ hooks: [user, exactHandler(env.cli)] }]));
    const preview = previewSetup(ADAPTERS['claude-code'], opts(), env).find((p) => p.edit.kind === 'hook');
    assert.equal(preview?.action, 'unchanged', 'idempotent');
    remove('claude-code', env);
    assert.deepEqual((json(claudeFile(env)) as { hooks: { UserPromptSubmit: unknown[] } }).hooks.UserPromptSubmit, [{ hooks: [user] }]);
  });
  test('Claude Code: an entry from an older install path or the other launcher is ours and is replaced, never duplicated', () => {
    const env = setupEnv();
    write(claudeFile(env), settingsWith([{ hooks: [exactHandler(path.join(tmp(), 'old install', 'bin', 'cli.js'))] }]));
    const upgrade = install('claude-code', env);
    assert.equal(upgrade.previews.find((p) => p.edit.kind === 'hook')?.action, 'update');
    assert.equal((json(claudeFile(env)) as { hooks: { UserPromptSubmit: { hooks: { args: string[] }[] }[] } }).hooks.UserPromptSubmit.length, 1);
    install('claude-code', env, { launcher: 'bin' });
    const hooks = (json(claudeFile(env)) as { hooks: { UserPromptSubmit: { hooks: { command: string }[] }[] } }).hooks.UserPromptSubmit;
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0]?.hooks[0]?.command, 'guardian');
  });
  test('Windows paths with spaces are recognised as ours; a look-alike is not', () => {
    const env = setupEnv();
    const edit = ADAPTERS['claude-code'].candidates(env).find((e) => e.kind === 'hook');
    assert.ok(edit);
    const win = 'C:\\Program Files\\Guard Stack\\bin\\cli.js';
    const withArgs = (args: string[]): string => settingsWith([{ hooks: [{ ...exactHandler(env.cli), args }] }]);
    assert.equal(edit.isInstalled(withArgs([win, 'integrations', 'hook', 'claude-code'])), true);
    assert.equal(edit.recordedLauncher(withArgs([win, 'integrations', 'hook', 'claude-code'])), win);
    assert.equal(edit.isInstalled(withArgs(['C:\\Program Files\\Other\\cli.js', 'integrations', 'hook', 'claude-code'])), false);
    assert.ok(edit.uncertain(withArgs(['C:\\Program Files\\Other\\cli.js', 'integrations', 'hook', 'claude-code'])));

    const codexEdit = ADAPTERS.codex.candidates(env).find((e) => e.kind === 'hook');
    assert.ok(codexEdit);
    const codexWith = (command: string): string => `${JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command, timeout: 20, statusMessage: 'GuardStack: preparing context' }] }] } })}\n`;
    assert.equal(codexEdit.isInstalled(codexWith(`node "${win}" integrations hook codex`)), true);
    assert.equal(codexEdit.isInstalled(codexWith(`node "${win}" integrations hook codex --extra`)), false);
    assert.ok(codexEdit.uncertain(codexWith(`node "${win}" integrations hook codex --extra`)));
    assert.equal(codexEdit.isInstalled(codexWith('guardian integrations hook codex')), true);
  });
  test('Codex: a string-form lookalike (extra setting or extra words) is left alone', () => {
    const env = setupEnv();
    const file = path.join(env.home, '.codex', 'hooks.json');
    const base = { type: 'command', command: `node ${env.cli} integrations hook codex`, timeout: 20, statusMessage: 'GuardStack: preparing context' };
    for (const handler of [{ ...base, env: { X: '1' } }, { ...base, command: `${base.command} --verbose` }, { ...base, command: `FOO=1 ${base.command}` }]) {
      write(file, `${JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [handler] }] } }, null, 2)}\n`);
      const before = fs.readFileSync(file);
      assert.equal(previewSetup(ADAPTERS.codex, opts({ scope: 'user' }), env).find((p) => p.edit.kind === 'hook')?.action, 'refused');
      const { items } = remove('codex', env);
      assert.equal(items.find((i) => i.edit.kind === 'hook')?.action, 'refused');
      assert.ok(fs.readFileSync(file).equals(before));
    }
  });
  test('Cursor: a lookalike hook and lookalike MCP servers are refused and preserved byte for byte', () => {
    const env = setupEnv();
    const hooksFile = path.join(env.home, '.cursor', 'hooks.json');
    write(hooksFile, `${JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: `node ${env.cli} integrations hook cursor`, timeout: 15, env: { A: '1' } }] } }, null, 2)}\n`);
    const hooksBefore = fs.readFileSync(hooksFile);
    assert.equal(previewSetup(ADAPTERS.cursor, opts({ scope: 'user' }), env).find((p) => p.edit.kind === 'hook')?.action, 'refused');
    assert.equal(remove('cursor', env).items.find((i) => i.edit.kind === 'hook')?.action, 'refused');
    assert.ok(fs.readFileSync(hooksFile).equals(hooksBefore));

    const mcpFile = path.join(env.home, '.cursor', 'mcp.json');
    const servers: Record<string, unknown> = {
      'extra env': { command: 'node', args: [env.cli, 'serve'], env: { TOKEN: 'secret' } },
      'extra arguments': { command: 'guardian', args: ['serve', '--port', '1'] },
      'relative --root': { command: 'node', args: [env.cli, 'serve', '--root', 'relative/dir'] },
      'cli.js outside bin': { command: 'node', args: ['/x/other/cli.js', 'serve'] },
      'another command': { command: 'npx', args: ['some-tool', 'serve', env.cli] },
    };
    for (const [name, def] of Object.entries(servers)) {
      write(mcpFile, `${JSON.stringify({ mcpServers: { codeguardian: def, other: { command: 'o' } } }, null, 2)}\n`);
      const before = fs.readFileSync(mcpFile);
      const mcp = previewSetup(ADAPTERS.cursor, opts({ scope: 'user' }), env).find((p) => p.edit.kind === 'mcp');
      assert.equal(mcp?.action, 'refused', name);
      const items = remove('cursor', env).items.filter((i) => i.edit.kind === 'mcp');
      assert.ok(items.every((i) => i.action !== 'remove'), name);
      assert.ok(fs.readFileSync(mcpFile).equals(before), `${name}: preserved byte for byte`);
    }
  });
  test('MCP: our exact entry from another install path is ours (updated, removable); unrelated fields stay', () => {
    const env = setupEnv();
    const mcpFile = path.join(env.home, '.cursor', 'mcp.json');
    write(mcpFile, `${JSON.stringify({ theme: 'x', mcpServers: { codeguardian: { command: 'node', args: [path.join(tmp(), 'old', 'bin', 'cli.js'), 'serve'] }, other: { command: 'o' } } }, null, 2)}\n`);
    const { previews } = install('cursor', env);
    assert.equal(previews.find((p) => p.edit.kind === 'mcp')?.action, 'update');
    assert.deepEqual((json(mcpFile) as { mcpServers: { codeguardian: { args: string[] } } }).mcpServers.codeguardian.args, [env.cli, 'serve']);
    remove('cursor', env);
    assert.deepEqual(json(mcpFile), { theme: 'x', mcpServers: { other: { command: 'o' } } });
  });
  test('recovery with no .guardian state: exact entries are removed, a lookalike next to them stays, and no ownership is assumed for created files', () => {
    const env = setupEnv();
    const exact = exactHandler(env.cli);
    write(claudeFile(env), settingsWith([{ hooks: [exact] }]));
    const lookalike = { type: 'command', command: 'node', args: ['/opt/other/tool.js', 'integrations', 'hook', 'claude-code'] };
    const parsed = json(claudeFile(env)) as { hooks: { UserPromptSubmit: unknown[] } };
    parsed.hooks.UserPromptSubmit.push({ hooks: [lookalike] });
    fs.writeFileSync(claudeFile(env), `${JSON.stringify(parsed, null, 2)}\n`);
    assert.equal(inspectState(env.root).kind, 'missing');

    const { items, result } = remove('claude-code', env);
    assert.equal(items.find((i) => i.edit.kind === 'hook')?.action, 'remove');
    assert.match(items.find((i) => i.edit.kind === 'hook')?.problem ?? '', /that entry stays/);
    assert.equal(items.find((i) => i.edit.kind === 'hook')?.deleteFile, false);
    assert.equal(result.failed, null);
    const left = json(claudeFile(env)) as { permissions: unknown; hooks: { UserPromptSubmit: unknown[] } };
    assert.deepEqual(left.hooks.UserPromptSubmit, [{ hooks: [lookalike] }]);
    assert.deepEqual(left.permissions, { allow: ['Bash(npm test)'] });
  });
});

// ---- Task 4: workflow audit -------------------------------------------------------------------------------------------------

describe('workflow audit', () => {
  test('a hard-linked destination and a directory at the destination are refused and untouched', () => {
    const env = setupEnv();
    const file = path.join(env.root, '.claude', 'settings.local.json');
    const elsewhere = path.join(tmp(), 'dotfile.json');
    write(file, '{"a":1}\n');
    fs.copyFileSync(file, elsewhere);
    fs.rmSync(file);
    fs.linkSync(elsewhere, file);
    const linked = install('claude-code', env);
    assert.equal(linked.previews[0]?.action, 'refused');
    assert.equal(read(elsewhere), '{"a":1}\n');
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.equal(install('claude-code', env).previews[0]?.action, 'refused');
    assert.ok(fs.statSync(file).isDirectory());
  });
  test('damaged or duplicated instruction markers are refused for setup and removal; the file is unchanged', () => {
    const env = setupEnv();
    const file = path.join(env.root, 'CLAUDE.md');
    install('claude-code', env, { instructions: true });
    const good = read(file);
    for (const damaged of [good.replace('<!-- END GUARDSTACK AI -->', ''), `${good}${good}`, good.replace('<!-- BEGIN', '<!-- begin')]) {
      fs.writeFileSync(file, damaged);
      const instructions = previewSetup(ADAPTERS['claude-code'], opts({ instructions: true }), env).find((p) => p.edit.kind === 'instructions');
      assert.equal(instructions?.action, 'refused');
      const item = previewRemoval(ADAPTERS['claude-code'], env).find((i) => i.edit.kind === 'instructions');
      assert.notEqual(item?.action, 'remove');
      assert.equal(read(file), damaged);
    }
  });
  test('malformed TOML around the Codex block is not rewritten', () => {
    const env = setupEnv();
    const file = path.join(env.home, '.codex', 'config.toml');
    const text = 'model = "x"\nmcp_servers = { other = { command = "o" } }\n';
    write(file, text);
    assert.equal(previewSetup(ADAPTERS.codex, opts({ scope: 'user' }), env).find((p) => p.edit.kind === 'mcp')?.action, 'refused');
    assert.equal(read(file), text);
  });
  test('shell quoting: a Windows path ending in a backslash, or with shell-sensitive characters, is refused instead of mis-quoted', () => {
    assert.throws(() => shellString({ command: 'node', args: ['C:\\Program Files\\Guard Stack\\'] }, 'win32'), UnsupportedError);
    for (const bad of ['C:\\a&b\\$HOME\\cli.js', 'C:\\100%\\cli.js', 'C:\\a"b\\cli.js', 'C:\\a`b\\cli.js', 'C:\\a!b\\cli.js']) assert.throws(() => shellString({ command: 'node', args: [bad] }, 'win32'), UnsupportedError, bad);
    assert.equal(shellString({ command: 'node', args: ['C:\\Program Files (x86)\\Guard & Stack\\bin\\cli.js', 'integrations'] }, 'win32'), 'node "C:\\Program Files (x86)\\Guard & Stack\\bin\\cli.js" integrations');
  });
  test('setup warns about a missing launcher, a missing guardian on the PATH, and a second scope that would run twice', () => {
    const env = setupEnv();
    fs.rmSync(env.cliFile);
    const previews = previewSetup(ADAPTERS['claude-code'], opts(), env);
    assert.ok(setupWarnings(ADAPTERS['claude-code'], 'path', env, previews).some((w) => /does not exist/.test(w)));
    assert.ok(setupWarnings(ADAPTERS['claude-code'], 'bin', env, previews).some((w) => /not found on the PATH/.test(w)));

    const env2 = setupEnv();
    install('claude-code', env2, { scope: 'local' });
    const userScope = previewSetup(ADAPTERS['claude-code'], opts({ scope: 'user' }), env2);
    assert.ok(setupWarnings(ADAPTERS['claude-code'], 'path', env2, userScope).some((w) => /both would run/.test(w)));
    assert.deepEqual(setupWarnings(ADAPTERS['claude-code'], 'path', env2, previewSetup(ADAPTERS['claude-code'], opts({ scope: 'local' }), env2)), []);
  });
});

describe('hook runtime audit', () => {
  const sections: Section[] = [{ title: 'Reuse existing code', body: Array.from({ length: 200 }, (_, i) => `- helper${i} in src/some/long/path/number${i}.ts:${i}`).join('\n') }];
  const constraints: Section = { title: 'Constraints', body: '- keep modules acyclic\n- do not add dependencies' };
  const bigProvider: ContextProvider = async () => ({ body: sections, constraints, indexComplete: true, confident: true });
  function repo(patch: (s: ReturnType<typeof defaultState>) => void = () => undefined): string {
    const root = tmp();
    const state = defaultState();
    state.clients['claude-code'] = { enabled: true, mode: 'automatic', installed: [] };
    patch(state);
    saveState(root, state);
    return root;
  }
  const input = (root: string, prompt = 'please add a helper that formats dates for the report'): string => JSON.stringify({ cwd: root, prompt, hook_event_name: 'UserPromptSubmit' });

  test('the token limit applies to the text that is actually injected, header and footer included', async () => {
    for (const limit of [100, 150, 300, 1200, 2400]) {
      const framed = fitFramed(sections, constraints, limit, true);
      if (framed.fitted.sections > 0) assert.ok(estimateTokens(framed.text) <= limit, `limit ${limit}: ${estimateTokens(framed.text)}`);
      const root = repo((s) => void (s.limits.maxContextTokens = limit));
      const r = await runHook('claude-code', input(root), bigProvider);
      if (r.output) {
        const reply = JSON.parse(r.output) as { hookSpecificOutput: { additionalContext: string } };
        assert.ok(estimateTokens(reply.hookSpecificOutput.additionalContext) <= limit, `hook, limit ${limit}`);
        assert.ok(reply.hookSpecificOutput.additionalContext.length <= 9000);
      } else assert.equal(r.reason, 'nothing-fits');
    }
  });
  test('the lookup is abandoned and cancelled before the client\'s own timeout, however large timeoutMs is', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = repo((s) => void (s.limits.timeoutMs = 25000));
    let signal: AbortSignal | undefined;
    const pending = runHook('claude-code', input(root), (call) => {
      signal = call.signal;
      return new Promise(() => undefined);
    });
    let settled = false;
    void pending.then(() => void (settled = true));
    t.mock.timers.tick(MAX_HOOK_LOOKUP_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(signal?.aborted, false);
    t.mock.timers.tick(1);
    const result = await pending;
    assert.deepEqual([result.output, result.action, result.reason], [null, 'skipped', 'timeout']);
    assert.equal(signal?.aborted, true, 'the provider is told to stop');
    assert.ok(MAX_HOOK_LOOKUP_MS < 20000, 'below the 20 second timeout written into the client configuration');
  });
  test('an invalid state file makes the hook inert: nothing is added and the provider never runs', async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, '.guardian', 'integrations.json'), '{ nope');
    const r = await runHook('claude-code', input(root), async () => assert.fail('must not run'));
    assert.deepEqual([r.output, r.reason], [null, 'state-invalid']);
  });
  test('the log holds metadata only: fixed keys, no prompt text, no repository path', async () => {
    const root = repo();
    const secret = 'SECRET-PROMPT-WORDS please add a helper that formats dates';
    await runHook('claude-code', input(root, secret), bigProvider);
    await runHook('claude-code', input(root, '/slash command that is long enough'), bigProvider);
    await runHook('claude-code', input(root, secret), async () => {
      throw new Error(`failure mentioning ${root} and SECRET-PROMPT-WORDS`);
    });
    const text = read(path.join(root, '.guardian', 'integrations.log'));
    assert.doesNotMatch(text, /SECRET-PROMPT-WORDS/);
    assert.equal(text.includes(root), false);
    for (const line of text.split('\n').filter((l) => l !== '')) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      assert.ok(Object.keys(entry).every((k) => ['ts', 'client', 'event', 'action', 'reason', 'tokens', 'sections', 'ms'].includes(k)), line);
    }
  });
  test('the prompt is cut to maxPromptChars before it reaches the provider', async () => {
    const root = repo((s) => void (s.limits.maxPromptChars = 200));
    let seen = 0;
    await runHook('claude-code', input(root, 'x'.repeat(5000)), async (call) => {
      seen = call.prompt.length;
      return { body: [], constraints: null, indexComplete: true, confident: false };
    });
    assert.equal(seen, 200);
  });
});

describe('local-only operation (command layer)', () => {
  test('static scan: the CLI command file and the integration layer have no network, child-process or credential access', () => {
    const files = [path.join(import.meta.dirname, '..', 'src', 'cli', 'commands', 'integrations.ts'), path.join(import.meta.dirname, '..', 'src', 'integrations', 'engine.ts'), path.join(import.meta.dirname, '..', 'src', 'integrations', 'config-files.ts')];
    for (const f of files) assert.doesNotMatch(read(f), /node:(http|https|http2|net|tls|dgram|dns|child_process|worker_threads)|\bfetch\(|XMLHttpRequest|WebSocket|process\.env(?!\.PATH\b)/, f);
  });
  test('static scan: the CLI never opens .env or .guardianrc', () => {
    for (const f of [path.join(import.meta.dirname, '..', 'src', 'integrations'), path.join(import.meta.dirname, '..', 'src', 'cli', 'commands', 'integrations.ts')]) {
      const list = fs.statSync(f).isDirectory() ? fs.readdirSync(f, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : [f];
      for (const file of list) assert.doesNotMatch(read(file), /['"`]\.env['"`]|['"`]\.guardianrc['"`]/, file);
    }
  });
});
