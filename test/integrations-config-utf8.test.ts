import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { UnsafeFileError, readRegularFileBounded } from '../src/core/security/safe-file.js';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { blockOps, readConfig, writeConfig } from '../src/integrations/config-files.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup, statusOf } from '../src/integrations/engine.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';

// A client file is changed by reading it as text and writing the text back whole. Bytes that are not valid UTF-8 (a Latin-1 AGENTS.md, a damaged
// file) decode to U+FFFD, so the rewrite would silently replace them, and the "unmodified copy" kept next to the file would be made from the same
// lossy text. The file is therefore refused, read-only, and no backup, no state and no rewrite follows. These tests pin that down; a file that IS
// valid UTF-8 (a byte-order mark, emoji, even a literal U+FFFD) must keep working and round-trip byte for byte.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-utf8-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const LATIN1 = Buffer.concat([Buffer.from('# Notes: caf'), Buffer.from([0xe9]), Buffer.from(' (saved as Latin-1)\n')]);
const BLOCK = blockOps({ begin: '<!-- BEGIN GUARDSTACK AI -->', end: '<!-- END GUARDSTACK AI -->', body: ['hello'] });

function setupEnv(): Env {
  const root = tmp();
  const home = tmp();
  const cli = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  return { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
}
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'project', mode: 'manual', launcher: 'path', mcp: false, instructions: true, ...o });
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-'));

describe('readConfig and the raw reader', () => {
  test('invalid UTF-8 is an UnsafeFileError that names the file and does not echo its content', () => {
    const file = path.join(tmp(), 'AGENTS.md');
    fs.writeFileSync(file, LATIN1);
    assert.throws(() => readConfig(file), (e: unknown) => e instanceof UnsafeFileError && /AGENTS\.md is not valid UTF-8/.test(e.message) && !/Notes|caf/.test(e.message));
  });

  test('each shape of invalid UTF-8 is refused: a lone continuation byte, a truncated sequence, an overlong form and an encoded surrogate', () => {
    for (const bytes of [[0x80], [0xe2, 0x82], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xff, 0xfe]]) {
      const file = path.join(tmp(), 'x.json');
      fs.writeFileSync(file, Buffer.from(bytes));
      assert.throws(() => readConfig(file), UnsafeFileError, `bytes ${Buffer.from(bytes).toString('hex')}`);
    }
  });

  test('valid UTF-8 is read exactly, including a byte-order mark, an emoji and a literal U+FFFD', () => {
    const text = '\uFEFF{"note":"caf\u00e9 \u{1F600} \uFFFD"}\n';
    const file = path.join(tmp(), 'settings.json');
    fs.writeFileSync(file, text);
    assert.equal(readConfig(file), text);
  });

  test('the strict decoder is opt-in: the default read still decodes (text that is only looked at is not refused)', () => {
    const file = path.join(tmp(), 'log.txt');
    fs.writeFileSync(file, LATIN1);
    assert.match(readRegularFileBounded(file, 4096) as string, /caf\uFFFD/);
  });

  test('the descriptor is released when the decoding fails', (t) => {
    if (!fs.existsSync('/proc/self/fd')) return void t.skip('/proc/self/fd is not available here');
    const file = path.join(tmp(), 'AGENTS.md');
    fs.writeFileSync(file, LATIN1);
    const before = fs.readdirSync('/proc/self/fd').length;
    for (let i = 0; i < 25; i++) assert.throws(() => readConfig(file), UnsafeFileError);
    assert.ok(fs.readdirSync('/proc/self/fd').length - before <= 2, 'no descriptor leaked');
  });
});

describe('writing', () => {
  test('writeConfig refuses a Latin-1 file: the bytes stay as they were, there is no backup and nothing is left behind', () => {
    const dir = tmp();
    const file = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(file, LATIN1);
    assert.throws(() => writeConfig(file, undefined, 'replacement\n', false, LATIN1.toString('utf8')), UnsafeFileError);
    assert.ok(fs.readFileSync(file).equals(LATIN1), 'byte for byte unchanged');
    assert.deepEqual(fs.readdirSync(dir), ['AGENTS.md']);
  });

  test('a valid UTF-8 file with a byte-order mark keeps its bytes outside GuardStack\'s block, and its backup is a byte-identical copy', () => {
    const dir = tmp();
    const file = path.join(dir, 'AGENTS.md');
    const original = Buffer.from('\uFEFF# caf\u00e9 \u{1F600}\n', 'utf8');
    fs.writeFileSync(file, original);
    const text = readConfig(file);
    const next = BLOCK.install(text);
    assert.ok(next.ok);
    writeConfig(file, undefined, next.text, false, text);
    assert.ok(fs.readFileSync(file).subarray(0, original.length).equals(original), 'the user\'s bytes are untouched');
    assert.ok(fs.readFileSync(`${file}.guardian-backup`).equals(original), 'the backup is the original, byte for byte');
  });
});

describe('through the engine (setup, status, removal)', () => {
  test('setup previews the file as refused and applies nothing: no file is rewritten, no backup, no record', () => {
    const env = setupEnv();
    const agents = path.join(env.root, 'AGENTS.md');
    fs.writeFileSync(agents, LATIN1);
    const adapter = ADAPTERS.codex;
    const previews = previewSetup(adapter, opts(), env);
    const refused = previews.filter((p) => p.edit.file === agents);
    assert.ok(refused.length > 0, 'the adapter plans to touch AGENTS.md');
    for (const p of refused) {
      assert.equal(p.action, 'refused');
      assert.match(p.problem ?? '', /not valid UTF-8/);
    }
    const result = applySetup(adapter, opts(), env, previews);
    assert.ok(fs.readFileSync(agents).equals(LATIN1), 'AGENTS.md is byte for byte unchanged');
    assert.equal(fs.existsSync(`${agents}.guardian-backup`), false);
    assert.deepEqual(result.rollbackProblems ?? [], []);
    assert.deepEqual(leftovers(env.root), []);
  });

  test('status reports the file as a problem instead of crashing or skipping it silently', () => {
    const env = setupEnv();
    const agents = path.join(env.root, 'AGENTS.md');
    fs.writeFileSync(agents, LATIN1);
    const status = statusOf(ADAPTERS.codex, env);
    assert.ok(status.problems.some((p) => p.includes('AGENTS.md') && /not valid UTF-8/.test(p)), status.problems.join('\n'));
  });

  test('removal refuses it and leaves the bytes alone (uninstall never rewrites a file it cannot read faithfully)', () => {
    const env = setupEnv();
    const agents = path.join(env.root, 'AGENTS.md');
    fs.writeFileSync(agents, LATIN1);
    const items = previewRemoval(ADAPTERS.codex, env);
    const item = items.find((i) => i.edit.file === agents);
    assert.ok(item);
    assert.equal(item.action, 'refused');
    assert.match(item.problem ?? '', /not valid UTF-8/);
    const result = applyRemoval(ADAPTERS.codex, env, items);
    assert.equal(result.failed, null, 'a refused item is skipped, it is not an error of the run');
    assert.ok(fs.readFileSync(agents).equals(LATIN1));
    assert.equal(fs.existsSync(`${agents}.guardian-backup`), false);
  });
});
