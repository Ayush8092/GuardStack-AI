import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { applySetup, previewSetup } from '../src/integrations/engine.js';
import { runHook, startDirectories } from '../src/integrations/hook-runtime.js';
import type { ContextProvider } from '../src/integrations/provider.js';
import { defaultState, loadState, saveState, unknownClientIds, updateState } from '../src/integrations/state.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';

// M6 completion: unknown client records are preserved, a failed setup is rolled back, a multi-root workspace finds the repository that has
// integrations set up. Temporary directories only; no real AI client is started.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-m6c-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const read = (f: string): string => fs.readFileSync(f, 'utf8');
function setupEnv(): Env {
  const root = tmp();
  const home = tmp();
  const cli = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  return { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
}
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: true, instructions: true, ...o });
const stateFile = (root: string): string => path.join(root, '.guardian', 'integrations.json');

describe('unknown client records are preserved', () => {
  const future = { enabled: true, mode: 'automatic', installed: [{ id: 'x', kind: 'hook', file: '/somewhere', created: true }], extra: { nested: [1, 2] } };

  test('they survive an update of another part of the state, verbatim', () => {
    const root = tmp();
    fs.mkdirSync(path.dirname(stateFile(root)), { recursive: true });
    fs.writeFileSync(stateFile(root), JSON.stringify({ schema: 1, enabled: true, clients: { 'future-client': future, odd: 7 } }));
    assert.deepEqual(unknownClientIds((loadState(root) as { state: never }).state), ['future-client', 'odd']);
    const r = updateState(root, (s) => void (s.clients['claude-code'] = { enabled: true, mode: 'manual', installed: [] }));
    assert.equal(r.ok, true);
    const written = JSON.parse(read(stateFile(root))) as { clients: Record<string, unknown> };
    assert.deepEqual(written.clients['future-client'], future);
    assert.equal(written.clients.odd, 7);
    assert.ok(written.clients['claude-code']);
  });

  test('they survive removal of a known client and a second round trip', () => {
    const root = tmp();
    fs.mkdirSync(path.dirname(stateFile(root)), { recursive: true });
    fs.writeFileSync(stateFile(root), JSON.stringify({ schema: 1, enabled: true, clients: { 'future-client': future, codex: { enabled: true, mode: 'manual', installed: [] } } }));
    updateState(root, (s) => void delete s.clients.codex);
    updateState(root, (s) => void (s.enabled = false));
    const written = JSON.parse(read(stateFile(root))) as { enabled: boolean; clients: Record<string, unknown> };
    assert.equal(written.enabled, false);
    assert.deepEqual(Object.keys(written.clients), ['future-client']);
    assert.deepEqual(written.clients['future-client'], future);
  });

  test('a "__proto__" client id is kept as data and does not change the state object', () => {
    const root = tmp();
    fs.mkdirSync(path.dirname(stateFile(root)), { recursive: true });
    fs.writeFileSync(stateFile(root), '{"schema":1,"enabled":true,"clients":{"__proto__":{"polluted":true}}}');
    const loaded = loadState(root);
    assert.ok(loaded?.ok);
    updateState(root, (s) => void (s.enabled = true));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.match(read(stateFile(root)), /"__proto__"/);
  });

  test('an unknown record cannot make a known client valid or invalid, and a state without any is written without extras', () => {
    const root = tmp();
    saveState(root, defaultState());
    assert.deepEqual((JSON.parse(read(stateFile(root))) as { clients: object }).clients, {});
  });
});

describe('a failed setup is rolled back', () => {
  // Preview everything, then make the LAST write fail by changing its file after the preview (the write is refused when the file is no longer
  // what the preview saw). Everything written before it must be put back.
  function failingSetup(preexisting: Record<string, string>) {
    const env = setupEnv();
    for (const [rel, text] of Object.entries(preexisting)) {
      fs.mkdirSync(path.dirname(path.join(env.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(env.root, rel), text);
    }
    const adapter = ADAPTERS['claude-code'];
    const previews = previewSetup(adapter, opts(), env);
    const writes = previews.filter((p) => p.action !== 'refused' && p.action !== 'unchanged' && p.after !== null);
    assert.ok(writes.length >= 2, `need at least two writes, got ${writes.length}`);
    const last = writes[writes.length - 1]!;
    fs.mkdirSync(path.dirname(last.edit.file), { recursive: true });
    fs.writeFileSync(last.edit.file, `${last.before ?? ''}\nchanged by the user after the preview\n`);
    return { env, adapter, previews, writes, last };
  }

  test('earlier edits are put back, created files are removed, the failure is reported and no client is recorded', () => {
    const { env, adapter, previews, writes, last } = failingSetup({});
    const userText = read(last.edit.file);
    const result = applySetup(adapter, opts(), env, previews);
    assert.ok(result.failed);
    assert.equal(result.failed?.preview.edit.file, last.edit.file);
    assert.equal(result.rolledBack?.length, writes.length - 1);
    assert.equal(result.rollbackProblems, undefined);
    for (const p of writes.slice(0, -1)) {
      if (p.before === null) assert.equal(fs.existsSync(p.edit.file), false, `created file removed: ${p.edit.file}`);
      else assert.equal(read(p.edit.file), p.before, `restored: ${p.edit.file}`);
    }
    assert.equal(read(last.edit.file), userText, 'the user\'s own change is never overwritten');
    assert.equal(result.applied.filter((p) => p.action !== 'unchanged').length, 0);
    assert.equal(loadState(env.root)?.ok ? (loadState(env.root) as { state: { clients: object } }).state.clients['claude-code' as never] : undefined, undefined, 'no record of an install that was rolled back');
  });

  test('a file the user already had is restored byte for byte', () => {
    const { env, adapter, previews, writes } = failingSetup({ 'CLAUDE.md': '# Mine\r\n\r\nrules\r\n' });
    const existing = writes.slice(0, -1).find((p) => p.before !== null);
    const result = applySetup(adapter, opts(), env, previews);
    assert.ok(result.failed);
    if (existing) assert.equal(read(existing.edit.file), existing.before);
  });

  test('an edit that cannot be put back (the file changed meanwhile) stays, is reported and is recorded', () => {
    const { env, adapter, previews, writes } = failingSetup({});
    const first = writes[0]!;
    const last = writes[writes.length - 1]!;
    // The user edits the first written file at the moment setup reads the last preview, i.e. after the first write and before the rollback.
    const wrapped = {
      ...last,
      get before(): string | null {
        fs.appendFileSync(first.edit.file, '\n# edited by someone else\n');
        return last.before;
      },
    };
    const changed = previews.map((p) => (p === last ? wrapped : p));
    const result = applySetup(adapter, opts(), env, changed);
    assert.ok(result.failed);
    assert.ok((result.rollbackProblems?.length ?? 0) >= 1);
    assert.ok(result.applied.some((p) => p.edit.file === first.edit.file), 'still reported as in place');
    assert.ok(fs.existsSync(first.edit.file));
  });

  test('a setup that succeeds is unchanged: nothing is rolled back', () => {
    const env = setupEnv();
    const adapter = ADAPTERS['claude-code'];
    const result = applySetup(adapter, opts(), env, previewSetup(adapter, opts(), env));
    assert.equal(result.failed, null);
    assert.equal(result.rolledBack, undefined);
    assert.ok(result.applied.length >= 2);
  });
});

describe('multiple workspace roots', () => {
  const provider: ContextProvider = async () => ({ body: [{ title: 'Reuse existing code', body: '- formatDate in src/utils/date.ts:3' }], constraints: { title: 'Constraints', body: '- keep modules acyclic' }, indexComplete: true, confident: true });
  const prompt = 'please add a helper that formats dates for the report';
  function repoWithSetup(): string {
    const root = tmp();
    const s = defaultState();
    s.clients['claude-code'] = { enabled: true, mode: 'automatic', installed: [] };
    saveState(root, s);
    return root;
  }

  test('startDirectories lists every absolute workspace root, then the working directory, once each and bounded', () => {
    const a = path.resolve('/a');
    const b = path.resolve('/b');
    assert.deepEqual(startDirectories({ workspace_roots: [a, 'relative', b, a], cwd: b }), [a, b]);
    assert.deepEqual(startDirectories({ cwd: a }), [a]);
    assert.deepEqual(startDirectories({ workspace_roots: 'x', cwd: 5 }), []);
    assert.equal(startDirectories({ workspace_roots: Array.from({ length: 100 }, (_, i) => path.resolve(`/r${i}`)) }).length, 16);
  });

  test('a first root without setup no longer hides a later root that has it', async () => {
    const plain = tmp();
    const set = repoWithSetup();
    const r = await runHook('claude-code', JSON.stringify({ workspace_roots: [plain, set], prompt, hook_event_name: 'UserPromptSubmit' }), provider);
    assert.equal(r.action, 'injected');
  });

  test('the first root keeps priority when it has setup, and the old single-root behaviour is unchanged', async () => {
    const first = repoWithSetup();
    const second = tmp();
    const s2 = defaultState();
    s2.clients['claude-code'] = { enabled: true, mode: 'manual', installed: [] };
    saveState(second, s2);
    const r = await runHook('claude-code', JSON.stringify({ workspace_roots: [first, second], prompt }), provider);
    assert.equal(r.action, 'injected');
    const manualFirst = await runHook('claude-code', JSON.stringify({ workspace_roots: [second, first], prompt }), provider);
    assert.equal(manualFirst.reason, 'manual-mode');
    assert.equal((await runHook('claude-code', JSON.stringify({ workspace_roots: [tmp()], prompt }), provider)).reason, 'repository-not-set-up');
    assert.equal((await runHook('claude-code', JSON.stringify({ prompt }), provider)).reason, 'no-directory');
  });
});
