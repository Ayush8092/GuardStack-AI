import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { TOML_BEGIN, TOML_END } from '../src/integrations/adapters/shared.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup, statusOf } from '../src/integrations/engine.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';

// Regression tests for Codex config.toml ownership: the command and args lines are judged TOGETHER. Lines that each look generated but
// pair up in a way GuardStack never writes are not claimed, changed or removed. Temporary directories only.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-codex-own-')));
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
const codex = ADAPTERS.codex;
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'user', mode: 'manual', launcher: 'path', mcp: true, instructions: false, ...o });
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const tomlFile = (env: Env): string => path.join(env.home, '.codex', 'config.toml');
const mcpOf = <T extends { edit: { kind: string } }>(list: T[]): T | undefined => list.find((p) => p.edit.kind === 'mcp');

function block(env: Env, command: string, args: string[], extra: string[] = []): string {
  void env;
  return [TOML_BEGIN, '[mcp_servers.codeguardian]', `command = ${JSON.stringify(command)}`, `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`, ...extra, TOML_END, ''].join('\n');
}
function put(env: Env, text: string): void {
  fs.mkdirSync(path.dirname(tomlFile(env)), { recursive: true });
  fs.writeFileSync(tomlFile(env), text);
}

describe('Codex TOML: command and args are validated as one combination', () => {
  test('command = "guardian" with the Node CLI arguments is refused for setup and removal, file unchanged', () => {
    const env = setupEnv();
    const text = `model = "x"\n${block(env, 'guardian', [env.cli, 'serve'])}`;
    put(env, text);
    const setup = mcpOf(previewSetup(codex, opts(), env));
    assert.equal(setup?.action, 'refused');
    assert.match(setup?.problem ?? '', /was edited/);
    const removal = mcpOf(previewRemoval(codex, env));
    assert.equal(removal?.action, 'refused');
    applyRemoval(codex, env, previewRemoval(codex, env));
    assert.equal(read(tomlFile(env)), text);
    assert.ok(statusOf(codex, env).problems.some((p) => /was edited/.test(p)));
  });

  test('command = "node" with guardian-only arguments is refused for setup and removal, file unchanged', () => {
    const env = setupEnv();
    const text = block(env, 'node', ['serve']);
    put(env, text);
    assert.equal(mcpOf(previewSetup(codex, opts(), env))?.action, 'refused');
    assert.equal(mcpOf(previewRemoval(codex, env))?.action, 'refused');
    applyRemoval(codex, env, previewRemoval(codex, env));
    assert.equal(read(tomlFile(env)), text);
  });

  test('other pairings GuardStack never writes are refused (relative cli path, extra argument, --root without a value)', () => {
    const env = setupEnv();
    for (const [command, args] of [
      ['node', ['bin/cli.js', 'serve']],
      ['node', [env.cli, 'serve', '--debug']],
      ['node', [env.cli, 'serve', '--root']],
      ['guardian', ['serve', '--root', env.root]],
      ['guardian', ['serve', 'extra']],
    ] as [string, string[]][]) {
      const text = block(env, command, args);
      put(env, text);
      assert.equal(mcpOf(previewSetup(codex, opts(), env))?.action, 'refused', `${command} ${args.join(' ')}`);
      assert.equal(mcpOf(previewRemoval(codex, env))?.action, 'refused', `${command} ${args.join(' ')}`);
      assert.equal(read(tomlFile(env)), text);
    }
  });

  test('a valid Node launcher is recognised: setup is unchanged, status lists it, removal deletes only the block', () => {
    const env = setupEnv();
    put(env, `model = "x"\n${block(env, 'node', [env.cli, 'serve'])}`);
    assert.equal(mcpOf(previewSetup(codex, opts(), env))?.action, 'unchanged');
    assert.deepEqual(statusOf(codex, env).problems, []);
    assert.equal(mcpOf(previewRemoval(codex, env))?.action, 'remove');
    assert.equal(applyRemoval(codex, env, previewRemoval(codex, env)).failed, null);
    assert.equal(read(tomlFile(env)), 'model = "x"\n');
  });

  test('a valid guardian launcher is recognised and removed; a valid launcher of the other kind is refreshed, not refused', () => {
    const env = setupEnv();
    put(env, block(env, 'guardian', ['serve']));
    assert.equal(mcpOf(previewSetup(codex, opts({ launcher: 'bin' }), env))?.action, 'unchanged');
    const switched = mcpOf(previewSetup(codex, opts({ launcher: 'path' }), env));
    assert.equal(switched?.action, 'update');
    assert.match(switched?.after ?? '', /command = "node"/);
    assert.equal(mcpOf(previewRemoval(codex, env))?.action, 'remove');
    assert.equal(applyRemoval(codex, env, previewRemoval(codex, env)).failed, null);
    assert.equal(fs.existsSync(tomlFile(env)) ? read(tomlFile(env)).trim() : '', '');
  });

  test('user-added TOML keys inside the table are preserved by setup; removal refuses to drop them silently', () => {
    const env = setupEnv();
    const text = block(env, 'node', [env.cli, 'serve'], ['startup_timeout_sec = 30', 'env = { A = "1" }']);
    put(env, text);
    assert.equal(mcpOf(previewSetup(codex, opts({ launcher: 'bin' }), env))?.action, 'update');
    const refreshed = mcpOf(previewSetup(codex, opts({ launcher: 'bin' }), env))?.after ?? '';
    assert.match(refreshed, /command = "guardian"/);
    assert.match(refreshed, /startup_timeout_sec = 30/);
    assert.match(refreshed, /env = \{ A = "1" \}/);
    assert.equal(read(tomlFile(env)), text, 'a preview writes nothing');
    const removal = mcpOf(previewRemoval(codex, env));
    assert.equal(removal?.action, 'refused', 'the table cannot keep the user keys without the entry, so nothing is removed');
    applyRemoval(codex, env, previewRemoval(codex, env));
    assert.equal(read(tomlFile(env)), text);
  });

  test('applying setup over a refused combination writes nothing and makes no backup', () => {
    const env = setupEnv();
    const text = block(env, 'guardian', [env.cli, 'serve']);
    put(env, text);
    const previews = previewSetup(codex, opts(), env);
    const result = applySetup(codex, opts(), env, previews);
    assert.equal(result.applied.some((p) => p.edit.kind === 'mcp'), false);
    assert.equal(read(tomlFile(env)), text);
    assert.equal(fs.existsSync(`${tomlFile(env)}.guardian-backup`), false);
  });
});
