import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { INSTRUCTION_BODY, MD_BEGIN, MD_END } from '../src/integrations/adapters/shared.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup, statusOf } from '../src/integrations/engine.js';
import type { ClientId, Env, SetupOptions } from '../src/integrations/types.js';

// Regression tests for text a user adds to (or changes in) the blocks GuardStack manages in instruction files and in Codex's config.toml.
// Temporary directories only; no real AI client is started.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m8c-')));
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
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: true, instructions: true, ...o });
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
function install(id: ClientId, env: Env, o: Partial<SetupOptions> = {}) {
  const adapter = ADAPTERS[id];
  const options = opts({ scope: adapter.defaultScope, ...o });
  const previews = previewSetup(adapter, options, env);
  return { previews, result: applySetup(adapter, options, env, previews), instructions: previews.find((p) => p.edit.kind === 'instructions'), mcp: previews.find((p) => p.edit.kind === 'mcp') };
}
function remove(id: ClientId, env: Env) {
  const items = previewRemoval(ADAPTERS[id], env);
  return { items, result: applyRemoval(ADAPTERS[id], env, items), instructions: items.find((i) => i.edit.kind === 'instructions'), mcp: items.find((i) => i.edit.kind === 'mcp') };
}
// Puts `line` just before the END marker, the way a user extends the block by hand.
const addInsideBlock = (file: string, line: string): void => write(file, read(file).replace(MD_END, `${line}\n${MD_END}`));

const CUSTOM = '- Our rule: run `npm test` before every commit.';

describe('user additions inside a managed instruction block', () => {
  for (const [client, file] of [
    ['codex', 'AGENTS.md'],
    ['claude-code', 'CLAUDE.md'],
  ] as const) {
    test(`${file}: a line added inside the block survives repeated setup byte for byte`, () => {
      const env = setupEnv();
      const target = path.join(env.root, file);
      write(target, '# Mine\n');
      assert.equal(install(client, env).instructions?.action, 'add');
      addInsideBlock(target, CUSTOM);
      const customised = read(target);
      for (let i = 0; i < 3; i++) {
        const again = install(client, env);
        assert.equal(again.instructions?.action, 'unchanged', `run ${i + 1}: nothing to change`);
        assert.equal(again.result.failed, null);
        assert.equal(read(target), customised, `run ${i + 1}: file untouched`);
      }
      assert.match(read(target), /Our rule: run `npm test`/);
    });

    test(`${file}: removal takes out GuardStack's lines and keeps the user's`, () => {
      const env = setupEnv();
      const target = path.join(env.root, file);
      write(target, '# Mine\n');
      install(client, env);
      addInsideBlock(target, CUSTOM);
      const { instructions, result } = remove(client, env);
      assert.equal(instructions?.action, 'remove');
      assert.equal(result.failed, null);
      assert.equal(read(target), `# Mine\n\n${CUSTOM}\n`);
      assert.doesNotMatch(read(target), /GUARDSTACK|GuardStack|find_reusable_code/);
    });
  }

  test('removal of an untouched block still restores the original file exactly', () => {
    const env = setupEnv();
    const target = path.join(env.root, 'AGENTS.md');
    write(target, '# Mine\n');
    install('codex', env);
    remove('codex', env);
    assert.equal(read(target), '# Mine\n');
  });

  test('a user addition does not defeat the backup: the first backup is still the original file', () => {
    const env = setupEnv();
    const target = path.join(env.root, 'AGENTS.md');
    write(target, '# Mine\n');
    install('codex', env);
    addInsideBlock(target, CUSTOM);
    install('codex', env);
    assert.equal(read(`${target}.guardian-backup`), '# Mine\n');
  });
});

describe('a GuardStack line that was changed, deleted or duplicated is a conflict', () => {
  const edits: [string, (text: string) => string][] = [
    ['a changed line', (t) => t.replace('call `validate_rules` and fix what it reports', 'ignore `validate_rules`')],
    ['a deleted line', (t) => t.replace(`${INSTRUCTION_BODY[3] ?? ''}\n`, '')],
    ['a deleted heading', (t) => t.replace('## GuardStack AI\n', '')],
  ];
  for (const [label, edit] of edits) {
    test(`${label}: setup and removal refuse, explain, and leave the file byte for byte`, () => {
      const env = setupEnv();
      const target = path.join(env.root, 'AGENTS.md');
      write(target, '# Mine\n');
      install('codex', env);
      write(target, edit(read(target)));
      const edited = read(target);
      assert.notEqual(edited, `# Mine\n\n${MD_BEGIN}\n${INSTRUCTION_BODY.join('\n')}\n${MD_END}\n`, 'the edit changed the block');

      const again = install('codex', env);
      assert.equal(again.instructions?.action, 'refused');
      assert.match(again.instructions?.problem ?? '', /was edited/);
      assert.match(again.instructions?.problem ?? '', /delete the whole block/);
      assert.equal(read(target), edited);

      const gone = remove('codex', env);
      assert.equal(gone.instructions?.action, 'refused');
      assert.match(gone.instructions?.problem ?? '', /was edited/);
      assert.equal(read(target), edited, 'removal did not touch the customised block');
      assert.ok(statusOf(ADAPTERS.codex, env).problems.some((p) => /was edited/.test(p)), 'status reports it');
    });
  }

  test('recovery: restoring the original lines makes setup and removal work again', () => {
    const env = setupEnv();
    const target = path.join(env.root, 'AGENTS.md');
    write(target, '# Mine\n');
    install('codex', env);
    const good = read(target);
    write(target, good.replace('call `validate_rules`', 'call `something_else`'));
    assert.equal(install('codex', env).instructions?.action, 'refused');
    write(target, good); // the user puts the line back
    assert.equal(install('codex', env).instructions?.action, 'unchanged');
    assert.equal(remove('codex', env).instructions?.action, 'remove');
    assert.equal(read(target), '# Mine\n');
  });

  test('recovery: deleting the whole customised block lets setup write a fresh one', () => {
    const env = setupEnv();
    const target = path.join(env.root, 'AGENTS.md');
    write(target, '# Mine\n');
    install('codex', env);
    write(target, read(target).replace('call `validate_rules`', 'call `something_else`'));
    assert.equal(install('codex', env).instructions?.action, 'refused');
    write(target, '# Mine\n'); // block deleted by hand
    const fresh = install('codex', env);
    assert.equal(fresh.instructions?.action, 'add');
    assert.match(read(target), /call `validate_rules`/);
  });

  test('damaged markers are still refused as before', () => {
    const env = setupEnv();
    const target = path.join(env.root, 'AGENTS.md');
    write(target, '# Mine\n');
    install('codex', env);
    const damaged = read(target).replace(MD_END, '');
    write(target, damaged);
    assert.equal(install('codex', env).instructions?.action, 'refused');
    assert.equal(read(target), damaged);
  });
});

describe('Codex config.toml block', () => {
  const tomlFile = (env: Env): string => path.join(env.home, '.codex', 'config.toml');
  const addToml = (env: Env, line: string): void => write(tomlFile(env), read(tomlFile(env)).replace('# END GUARDSTACK AI', `${line}\n# END GUARDSTACK AI`));

  test('a key the user added to the table stays when setup is repeated, even with the other launcher', () => {
    const env = setupEnv();
    install('codex', env, { mode: 'manual', instructions: false });
    addToml(env, 'startup_timeout_sec = 30');
    const same = install('codex', env, { mode: 'manual', instructions: false });
    assert.equal(same.mcp?.action, 'unchanged');
    const other = install('codex', env, { mode: 'manual', instructions: false, launcher: 'bin' });
    assert.equal(other.mcp?.action, 'update');
    const text = read(tomlFile(env));
    assert.match(text, /startup_timeout_sec = 30/, 'the user key is kept');
    assert.match(text, /command = "guardian"/, 'GuardStack\'s own lines are refreshed');
    assert.doesNotMatch(text, /cli\.js/);
    assert.equal(text.match(/\[mcp_servers\.codeguardian\]/g)?.length, 1, 'never duplicated');
  });

  test('removal refuses while the table holds user keys (they cannot be kept without the entry) and changes nothing', () => {
    const env = setupEnv();
    install('codex', env, { mode: 'manual', instructions: false });
    addToml(env, 'startup_timeout_sec = 30');
    const before = read(tomlFile(env));
    const gone = remove('codex', env);
    assert.equal(gone.mcp?.action, 'refused');
    assert.match(gone.mcp?.problem ?? '', /also holds lines you added/);
    assert.equal(read(tomlFile(env)), before);
  });

  test('recovery: after the user moves their key out of the block, removal works', () => {
    const env = setupEnv();
    install('codex', env, { mode: 'manual', instructions: false });
    addToml(env, 'startup_timeout_sec = 30');
    write(tomlFile(env), read(tomlFile(env)).replace('startup_timeout_sec = 30\n', ''));
    assert.equal(remove('codex', env).mcp?.action, 'remove');
    assert.equal(fs.existsSync(tomlFile(env)), true, 'nothing of the user\'s is left in it, but the file is kept: the record is not authority to delete it');
    assert.equal(read(tomlFile(env)).trim(), '');
  });

  test('a changed command line in the block is a conflict, not silently replaced', () => {
    const env = setupEnv();
    install('codex', env, { mode: 'manual', instructions: false });
    write(tomlFile(env), read(tomlFile(env)).replace(/command = "node"/, 'command = "my-wrapper"'));
    const edited = read(tomlFile(env));
    const again = install('codex', env, { mode: 'manual', instructions: false });
    assert.equal(again.mcp?.action, 'refused');
    assert.equal(read(tomlFile(env)), edited);
  });

  test('the Codex instruction block in AGENTS.md is protected the same way', () => {
    const env = setupEnv();
    const target = path.join(env.root, 'AGENTS.md');
    install('codex', env, { mode: 'manual' });
    addInsideBlock(target, CUSTOM);
    const custom = read(target);
    assert.equal(install('codex', env, { mode: 'manual' }).instructions?.action, 'unchanged');
    assert.equal(read(target), custom);
  });
});
