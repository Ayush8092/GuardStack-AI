import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup, statusOf } from '../src/integrations/engine.js';
import { loadState } from '../src/integrations/state.js';
import type { ClientId, Env, SetupOptions } from '../src/integrations/types.js';
import { remove as removeCommand } from '../src/cli/commands/integrations.js';

// Regression tests: uninstall removes only GuardStack's exact entries or blocks. The persisted `created` flag lives in editable JSON and is not
// proof that GuardStack owns a whole client configuration file, so it never authorises deleting one. A file that is left empty, blank or with
// only a version field is kept, and the result says so.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-preserve-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function setupEnv(): Env {
  const root = tmp();
  const home = tmp();
  const cli = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  return { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
}
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: false, instructions: false, ...o });
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const claudeFile = (env: Env): string => path.join(env.root, '.claude', 'settings.local.json');
const cursorHooks = (env: Env): string => path.join(env.root, '.cursor', 'hooks.json');
const stateFile = (env: Env): string => path.join(env.root, '.guardian', 'integrations.json');

function install(id: ClientId, env: Env, o: Partial<SetupOptions> = {}) {
  const adapter = ADAPTERS[id];
  const options = opts({ scope: id === 'claude-code' ? 'local' : 'project', ...o }); // Cursor and Codex have no uncommitted scope
  const previews = previewSetup(adapter, options, env);
  const result = applySetup(adapter, options, env, previews);
  assert.equal(result.failed, null);
  assert.equal(result.blocked, undefined);
  return { previews, result };
}
const remove = (id: ClientId, env: Env) => {
  const items = previewRemoval(ADAPTERS[id], env);
  return { items, result: applyRemoval(ADAPTERS[id], env, items) };
};
const hookItem = (items: ReturnType<typeof previewRemoval>, file?: string) => items.find((i) => i.edit.kind === 'hook' && (file === undefined || i.edit.file === file));

// What the record says about one file, and the same record after someone edited `created` by hand.
const recordedCreated = (env: Env, id: ClientId, file: string): boolean | undefined => {
  const loaded = loadState(env.root);
  if (!loaded?.ok) return undefined;
  return loaded.state.clients[id]?.installed.find((e) => e.file === file)?.created;
};
function forgeCreated(env: Env, value: boolean): void {
  const raw = JSON.parse(read(stateFile(env))) as { clients: Record<string, { installed: { created: boolean }[] }> };
  for (const client of Object.values(raw.clients)) for (const e of client.installed) e.created = value;
  fs.writeFileSync(stateFile(env), `${JSON.stringify(raw, null, 2)}\n`);
}

describe('uninstall never deletes a client configuration file on the strength of created: true', () => {
  test('a pre-existing EMPTY file: the entry is removed, the file is kept, and the preview explains why', () => {
    const env = setupEnv();
    write(claudeFile(env), '');
    install('claude-code', env);
    assert.equal(recordedCreated(env, 'claude-code', claudeFile(env)), false, 'setup did not create a file that was already there');
    assert.match(read(claudeFile(env)), /integrations/);

    const { items, result } = remove('claude-code', env);
    assert.equal(result.failed, null);
    assert.equal(hookItem(items)?.action, 'remove');
    assert.equal(hookItem(items)?.deleteFile, false);
    assert.match(hookItem(items)?.preserved ?? '', /is kept/);
    assert.ok(fs.existsSync(claudeFile(env)), 'the file the user had is still there');
    assert.deepEqual(JSON.parse(read(claudeFile(env))), {});
    assert.equal(statusOf(ADAPTERS['claude-code'], env).installed.length, 0, 'GuardStack\'s entry is gone');
  });

  test('a pre-existing VERSION-ONLY file: the entry is removed, the file and its version stay', () => {
    const env = setupEnv();
    write(cursorHooks(env), `${JSON.stringify({ version: 1 }, null, 2)}\n`);
    install('cursor', env);
    assert.equal(recordedCreated(env, 'cursor', cursorHooks(env)), false);
    assert.match(read(cursorHooks(env)), /sessionStart/);

    const { items, result } = remove('cursor', env);
    assert.equal(result.failed, null);
    assert.equal(hookItem(items, cursorHooks(env))?.deleteFile, false);
    assert.match(hookItem(items, cursorHooks(env))?.preserved ?? '', /is kept/);
    assert.deepEqual(JSON.parse(read(cursorHooks(env))), { version: 1 });
    assert.equal(statusOf(ADAPTERS.cursor, env).installed.filter((i) => i.edit.kind === 'hook').length, 0);
  });

  test('a record edited from created: false to created: true does not make a pre-existing empty file deletable', () => {
    const env = setupEnv();
    write(claudeFile(env), '');
    install('claude-code', env);
    forgeCreated(env, true);
    assert.equal(recordedCreated(env, 'claude-code', claudeFile(env)), true, 'the forged record is valid and loads');

    const { items, result } = remove('claude-code', env);
    assert.equal(result.failed, null);
    assert.equal(hookItem(items)?.deleteFile, false);
    assert.ok(fs.existsSync(claudeFile(env)), 'the forged flag deleted nothing');
    assert.deepEqual(JSON.parse(read(claudeFile(env))), {});
  });

  test('a record edited to created: true does not make a pre-existing version-only file deletable', () => {
    const env = setupEnv();
    write(cursorHooks(env), `${JSON.stringify({ version: 1 }, null, 2)}\n`);
    install('cursor', env);
    forgeCreated(env, true);

    const { items, result } = remove('cursor', env);
    assert.equal(result.failed, null);
    assert.equal(hookItem(items, cursorHooks(env))?.deleteFile, false);
    assert.equal(hookItem(items, cursorHooks(env))?.action, 'remove');
    assert.deepEqual(JSON.parse(read(cursorHooks(env))), { version: 1 });
  });

  test('a file that setup really created is kept too (created: true, honestly recorded), with the entry removed', () => {
    const env = setupEnv();
    install('claude-code', env);
    assert.equal(recordedCreated(env, 'claude-code', claudeFile(env)), true);
    const { items, result } = remove('claude-code', env);
    assert.equal(result.failed, null);
    assert.equal(hookItem(items)?.deleteFile, false);
    assert.ok(fs.existsSync(claudeFile(env)));
    assert.deepEqual(JSON.parse(read(claudeFile(env))), {});
    assert.equal(statusOf(ADAPTERS['claude-code'], env).installed.length, 0);
  });

  test('a Markdown/TOML-style block file that becomes blank is kept (as an empty file) as well', () => {
    const env = setupEnv();
    install('cursor', env, { mode: 'manual', mcp: false, instructions: true });
    const agents = path.join(env.root, 'AGENTS.md');
    assert.match(read(agents), /BEGIN GUARDSTACK AI/);
    forgeCreated(env, true);
    const { items, result } = remove('cursor', env);
    assert.equal(result.failed, null);
    assert.match(items.find((i) => i.edit.kind === 'instructions')?.preserved ?? '', /is kept/);
    assert.ok(fs.existsSync(agents));
    assert.equal(read(agents).trim(), '');
  });

  test('the shared-file rule still holds: a block another client uses is kept even with created: true', () => {
    const env = setupEnv();
    install('codex', env, { mode: 'manual', mcp: false, instructions: true });
    install('cursor', env, { mode: 'manual', mcp: false, instructions: true });
    forgeCreated(env, true);
    const { items } = remove('cursor', env);
    assert.equal(items.find((i) => i.edit.kind === 'instructions')?.action, 'kept-shared');
    assert.match(read(path.join(env.root, 'AGENTS.md')), /BEGIN GUARDSTACK AI/);
  });
});

describe('uninstall still removes exactly GuardStack\'s entry from files that hold other user settings', () => {
  const userSettings = { permissions: { allow: ['Bash(npm test)'] }, env: { KEEP: '1' } };

  test('unrelated settings are preserved byte-for-value, with and without a forged created: true', () => {
    for (const forged of [false, true]) {
      const env = setupEnv();
      write(claudeFile(env), `${JSON.stringify(userSettings, null, 2)}\n`);
      install('claude-code', env);
      if (forged) forgeCreated(env, true);
      const { items, result } = remove('claude-code', env);
      assert.equal(result.failed, null, `forged=${forged}`);
      assert.equal(hookItem(items)?.preserved, undefined, 'the file still holds the user\'s settings: nothing to explain');
      assert.deepEqual(JSON.parse(read(claudeFile(env))), userSettings, `forged=${forged}`);
    }
  });

  test('the backup of the original file is still made on the way in and survives removal', () => {
    const env = setupEnv();
    const original = `${JSON.stringify(userSettings)}\n`;
    write(claudeFile(env), original);
    install('claude-code', env);
    remove('claude-code', env);
    assert.equal(read(`${claudeFile(env)}.guardian-backup`), original);
  });

  test('a change made after the preview is still refused (concurrent-change protection is unchanged)', () => {
    const env = setupEnv();
    install('claude-code', env);
    const items = previewRemoval(ADAPTERS['claude-code'], env);
    const concurrent = '{"hooks":{},"mine":true}\n';
    fs.writeFileSync(claudeFile(env), concurrent);
    const result = applyRemoval(ADAPTERS['claude-code'], env, items);
    assert.match(result.failed?.problem ?? '', /changed after the preview/);
    assert.equal(read(claudeFile(env)), concurrent);
  });
});

describe('guardian integrations remove: the explanation reaches the user', () => {
  test('the command output says the file was preserved', async () => {
    const env = setupEnv();
    install('claude-code', env);
    const lines: string[] = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    const realHome = process.env.HOME;
    const realProfile = process.env.USERPROFILE;
    process.env.HOME = env.home; // makeEnv() reads os.homedir(): keep the real home directory out of the test
    process.env.USERPROFILE = env.home;
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await removeCommand('claude-code', { root: env.root, yes: true });
    } finally {
      process.stdout.write = realWrite;
      if (realHome === undefined) delete process.env.HOME;
      else process.env.HOME = realHome;
      if (realProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = realProfile;
    }
    const output = lines.join('');
    assert.match(output, /was preserved, not deleted/);
    assert.match(output, /GuardStack never deletes a client configuration file/);
    assert.doesNotMatch(output, /DELETE/);
    assert.ok(fs.existsSync(claudeFile(env)));
  });
});
