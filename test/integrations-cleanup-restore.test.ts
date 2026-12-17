import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { UnsafeFileError, type SafeFileDiagnostic } from '../src/core/security/safe-file.js';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { ConfigChangedError, deleteConfig } from '../src/integrations/config-files.js';
import { applySetup, previewSetup } from '../src/integrations/engine.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';
import { cleanup, workspace } from './helpers.js';

// Foreign-file restoration and cleanup behaviour:
//  1. deleteConfig on a file that is not what was expected puts it back; when it CANNOT be put back it must say where the file is (it is never
//     deleted and never silently "changed").
//  2. A setup rollback removes only the directories that setup created, never one that was already there.
// Windows is not covered: restoration relies on hard links (see docs/integrations.md, "Windows").

after(cleanup);

const EXPECTED = '{"hooks":{"x":1}}\n';
const FOREIGN = '{"foreign":"not written by GuardStack"}\n';
const RM_PREFIX = '.guardian-rm-';

describe('deleteConfig: restoring a file that is not what was expected', () => {
  test('restored under its own name, same file, nothing left behind: ConfigChangedError', () => {
    const dir = workspace();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, FOREIGN);
    const before = fs.statSync(file, { bigint: true }).ino;
    assert.throws(() => deleteConfig(file, EXPECTED), (e) => e instanceof ConfigChangedError);
    assert.equal(fs.readFileSync(file, 'utf8'), FOREIGN);
    assert.equal(fs.statSync(file, { bigint: true }).ino, before);
    assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  });

  test('when it cannot be put back it is kept under a private name, never deleted, and the error names it', () => {
    const dir = workspace();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, FOREIGN);
    const reports: SafeFileDiagnostic[] = [];
    assert.throws(
      () =>
        deleteConfig(file, EXPECTED, {
          link: () => {
            throw Object.assign(new Error('name taken'), { code: 'EEXIST' });
          },
          diagnostic: (d) => reports.push(d),
        }),
      (e) => e instanceof UnsafeFileError && !(e instanceof ConfigChangedError) && new RegExp(`kept as ${RM_PREFIX.replace('.', '\\.')}`).test(e.message),
    );
    const kept = fs.readdirSync(dir).filter((n) => n.startsWith(RM_PREFIX));
    assert.equal(kept.length, 1, 'exactly one private name holds the file');
    assert.equal(fs.readFileSync(path.join(dir, kept[0]!), 'utf8'), FOREIGN, 'the foreign content is intact');
    assert.equal(fs.existsSync(file), false);
    assert.ok(reports.some((r) => /put back/.test(r.operation)), 'the failed restore was reported');
  });
});

describe('setup rollback: directories', () => {
  const made: string[] = [];
  const tmp = (): string => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-rollback-dirs-')));
    made.push(d);
    return d;
  };
  after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const opts = (): SetupOptions => ({ scope: 'local', mode: 'automatic', launcher: 'path', mcp: true, instructions: true });

  function failingSetup(preCreateEmptyDir: string | null) {
    const root = tmp();
    const home = tmp();
    const cli = path.join(root, 'bin', 'cli.js');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, '');
    const env: Env = { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
    if (preCreateEmptyDir) fs.mkdirSync(path.join(root, preCreateEmptyDir));
    const adapter = ADAPTERS['claude-code'];
    const previews = previewSetup(adapter, opts(), env);
    const writes = previews.filter((p) => p.action !== 'refused' && p.action !== 'unchanged' && p.after !== null);
    const last = writes[writes.length - 1]!;
    // the last write fails: the user changes that file after the preview
    fs.mkdirSync(path.dirname(last.edit.file), { recursive: true });
    fs.writeFileSync(last.edit.file, `${last.before ?? ''}\nchanged by the user after the preview\n`);
    return { env, adapter, previews, writes, last };
  }

  test('a directory that setup created is removed again by the rollback', () => {
    const { env, adapter, previews, writes, last } = failingSetup(null);
    const earlier = writes.slice(0, -1).filter((p) => p.before === null && path.dirname(p.edit.file) !== env.root && path.dirname(p.edit.file) !== path.dirname(last.edit.file));
    assert.ok(earlier.length >= 1, 'the scenario needs an earlier write that created a directory');
    const result = applySetup(adapter, opts(), env, previews);
    assert.ok(result.failed);
    assert.equal(result.rollbackProblems, undefined);
    for (const p of earlier) assert.equal(fs.existsSync(path.dirname(p.edit.file)), false, `directory setup created is gone: ${path.dirname(p.edit.file)}`);
  });

  test('a directory that was already there (empty) is kept by the rollback', () => {
    const { env, adapter, previews, writes, last } = failingSetup('.claude');
    const earlier = writes.slice(0, -1).filter((p) => path.dirname(p.edit.file) === path.join(env.root, '.claude') && p.before === null);
    assert.ok(earlier.length >= 1 && path.dirname(last.edit.file) !== path.join(env.root, '.claude'), 'the scenario needs an earlier write inside the pre-existing directory');
    const result = applySetup(adapter, opts(), env, previews);
    assert.ok(result.failed);
    for (const p of earlier) assert.equal(fs.existsSync(p.edit.file), false, 'the file setup created is removed');
    assert.ok(fs.statSync(path.join(env.root, '.claude')).isDirectory(), 'the directory the user already had is still there');
  });
});
