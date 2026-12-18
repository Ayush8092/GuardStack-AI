import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { hookScript, shellQuote } from '../src/core/hooks/hooks.js';

// shellQuote turns Windows paths into the forward-slash form Git's sh accepts. On Linux and macOS a backslash is an ordinary file name
// character, so rewriting it points the hook at a path that does not exist: the `[ -e ... ]` check then fails and the script falls through
// to its fail-open branch, so the staged changes would not be checked at all.

const made: string[] = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const posix = process.platform !== 'win32';

test('Windows-style paths are still converted to forward slashes (on every platform)', () => {
  assert.equal(shellQuote('C:\\Program Files\\nodejs\\node.exe'), "'C:/Program Files/nodejs/node.exe'");
  assert.equal(shellQuote('c:/already/forward'), "'c:/already/forward'");
  assert.equal(shellQuote('\\\\server\\share\\guardian\\cli.js'), "'//server/share/guardian/cli.js'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test('a POSIX path containing a backslash is quoted unchanged', { skip: !posix && 'POSIX file names only' }, () => {
  assert.equal(shellQuote('/home/dev/my\\project/cli.js'), "'/home/dev/my\\project/cli.js'");
  assert.equal(shellQuote('/tmp/a\\b'), "'/tmp/a\\b'");
});

test('the generated hook runs the CLI that lives under a directory whose name contains a backslash (it does not fall through to fail-open)', { skip: !posix && 'POSIX file names only' }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-hook-bs-')));
  made.push(base);
  const dir = path.join(base, 'my\\project');
  fs.mkdirSync(dir);
  const marker = path.join(base, 'ran.txt');
  const cli = path.join(dir, 'fake-cli.js');
  fs.writeFileSync(cli, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));process.exit(7);\n`);
  const hook = path.join(base, 'pre-commit');
  fs.writeFileSync(hook, hookScript([process.execPath, cli]), { mode: 0o755 });
  // A PATH without a `guardian` so that only the primary command can run the guard.
  const run = spawnSync('/bin/sh', [hook], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, cwd: base });
  assert.equal(fs.existsSync(marker), true, `the CLI was not started; stderr: ${run.stderr}`);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'guard --staged --hook');
  assert.equal(run.status, 7, 'the guard\'s exit code is the hook\'s exit code');
  assert.doesNotMatch(run.stderr, /NOT checked/);
});
