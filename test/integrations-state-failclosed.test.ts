import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { applyRemoval, applySetup, inspectState, previewRemoval, previewSetup } from '../src/integrations/engine.js';
import { defaultState, loadState, updateState, validateState } from '../src/integrations/state.js';
import type { ClientId, Env, SetupOptions } from '../src/integrations/types.js';

// Regression tests for fail-closed state validation: a missing or malformed `installed` record is damaged ownership data. It is
// rejected, never turned into "owns nothing", the file is preserved exactly, and shared instruction blocks stay in place.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-state-fc-')));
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
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'local', mode: 'manual', launcher: 'path', mcp: false, instructions: true, ...o });
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const stateFile = (env: Env): string => path.join(env.root, '.guardian', 'integrations.json');
function install(id: ClientId, env: Env) {
  const adapter = ADAPTERS[id];
  const options = opts({ scope: adapter.defaultScope });
  return applySetup(adapter, options, env, previewSetup(adapter, options, env));
}
const entry = { id: 'instructions', kind: 'instructions', file: '/x/AGENTS.md', created: false };
const raw = (clients: unknown) => ({ schema: 1, enabled: true, clients });
const client = (installed: unknown) => ({ enabled: true, mode: 'manual', ...(installed === '__omit__' ? {} : { installed }) });

describe('validateState fails closed on malformed installation records', () => {
  test('missing installed is rejected', () => {
    const r = validateState(raw({ codex: client('__omit__') }));
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.problem, /clients\.codex\.installed is missing or is not a list/);
  });
  test('installed: null is rejected', () => assert.equal(validateState(raw({ codex: client(null) })).ok, false));
  test('installed that is not a list is rejected (object, string, number)', () => {
    for (const bad of [{}, 'AGENTS.md', 3, true]) assert.equal(validateState(raw({ codex: client(bad) })).ok, false, JSON.stringify(bad));
  });
  test('installed containing malformed entries is rejected', () => {
    for (const bad of [null, 'x', 7, {}, { ...entry, id: 5 }, { ...entry, file: '' }, { ...entry, id: '' }, { ...entry, created: 'yes' }, { ...entry, kind: 'other' }, { id: 'a', kind: 'hook' }]) {
      assert.equal(validateState(raw({ codex: client([entry, bad]) })).ok, false, JSON.stringify(bad));
    }
  });
  test('valid state with several clients sharing the instruction file is accepted unchanged', () => {
    const r = validateState(raw({ codex: client([entry]), cursor: client([entry, { ...entry, id: 'hook', kind: 'hook', file: '/h/hooks.json', created: true }]) }));
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.deepEqual(r.state.clients.codex?.installed, [entry]);
      assert.equal(r.state.clients.cursor?.installed.length, 2);
    }
  });
  test('a valid empty list is still valid (a client recorded with nothing installed)', () => assert.equal(validateState(raw({ codex: client([]) })).ok, true));
  test('default state and a round trip stay valid', () => assert.equal(validateState(JSON.parse(JSON.stringify(defaultState())) as unknown).ok, true));
});

describe('an invalid state file is preserved exactly and shared blocks stay put', () => {
  const damagedStates: [string, string][] = [
    ['missing installed', JSON.stringify(raw({ cursor: client('__omit__') }), null, 2)],
    ['installed: null', JSON.stringify(raw({ cursor: client(null) }), null, 2)],
    ['malformed entries', JSON.stringify(raw({ cursor: client([{ id: 1 }]) }), null, 2)],
  ];
  for (const [name, text] of damagedStates) {
    test(`${name}: loadState reports it, updateState refuses without writing`, () => {
      const env = setupEnv();
      fs.mkdirSync(path.dirname(stateFile(env)), { recursive: true });
      fs.writeFileSync(stateFile(env), text);
      const loaded = loadState(env.root);
      assert.equal(loaded?.ok, false);
      assert.equal(inspectState(env.root).kind, 'invalid');
      for (const create of [false, true]) {
        const result = updateState(env.root, (s) => void (s.enabled = false), { create });
        assert.equal(result.ok, false);
        assert.equal(result.ok ? '' : result.kind, 'invalid');
      }
      assert.equal(read(stateFile(env)), text, 'the file is byte for byte as it was');
    });

    test(`${name}: setup is blocked and nothing is written`, () => {
      const env = setupEnv();
      fs.mkdirSync(path.dirname(stateFile(env)), { recursive: true });
      fs.writeFileSync(stateFile(env), text);
      const result = install('codex', env);
      assert.match(result.blocked ?? '', /not valid/);
      assert.equal(result.applied.length, 0);
      assert.equal(fs.existsSync(path.join(env.root, 'AGENTS.md')), false);
      assert.equal(read(stateFile(env)), text);
    });
  }

  test('removal while another client\'s installation record is malformed keeps the shared AGENTS.md block and the state file unchanged', () => {
    const env = setupEnv();
    fs.writeFileSync(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    assert.equal(install('cursor', env).failed, null);
    assert.equal(install('codex', env).failed, null);
    const agents = path.join(env.root, 'AGENTS.md');
    const withBoth = read(agents);
    assert.match(withBoth, /BEGIN GUARDSTACK AI/);

    // Cursor's record loses its `installed` list: ownership of the shared block can no longer be established.
    const state = JSON.parse(read(stateFile(env))) as { clients: Record<string, Record<string, unknown>> };
    delete (state.clients.cursor as Record<string, unknown>).installed;
    const damaged = `${JSON.stringify(state, null, 2)}\n`;
    fs.writeFileSync(stateFile(env), damaged);

    const items = previewRemoval(ADAPTERS.codex, env);
    const shared = items.find((i) => i.edit.kind === 'instructions');
    assert.equal(shared?.action, 'kept-shared');
    assert.match(shared?.problem ?? '', /cannot be established/);
    const applied = applyRemoval(ADAPTERS.codex, env, items);
    assert.equal(applied.done.some((d) => d.edit.kind === 'instructions'), false);
    assert.equal(read(agents), withBoth, 'the shared instruction block is unchanged');
    assert.equal(read(stateFile(env)), damaged, 'the invalid state file was not overwritten');
  });

  test('with a valid state and two clients, removing one keeps the shared block (control case)', () => {
    const env = setupEnv();
    fs.writeFileSync(path.join(env.root, 'AGENTS.md'), '# Mine\n');
    install('cursor', env);
    install('codex', env);
    const items = previewRemoval(ADAPTERS.codex, env);
    assert.equal(items.find((i) => i.edit.kind === 'instructions')?.action, 'kept-shared');
    assert.equal(inspectState(env.root).kind, 'valid');
  });
});
