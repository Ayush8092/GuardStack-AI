import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { installHook, uninstallHook, type HookLocation } from '../src/core/hooks/hooks.js';
import { cleanup, fileSymlinksWork, workspace } from './helpers.js';

// installHook() stages the hook next to the final file and renames it into place. The staged file used to be written with a plain writeFileSync to the
// predictable name `<hook>.guardian-tmp-<pid>`, which FOLLOWS a symbolic link planted at that name and overwrites whatever it points at. It is now created
// exclusively under a random name, so a planted link is never written through.

after(cleanup);

function location(): { loc: HookLocation; dir: string } {
  const repoRoot = workspace();
  const gitDir = path.join(repoRoot, '.git');
  const hooksDir = path.join(gitDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const loc = { repoRoot, gitDir, hooksDir, hookFile: path.join(hooksDir, 'pre-commit'), originalFile: path.join(hooksDir, 'pre-commit.guardian-original') } as unknown as HookLocation;
  return { loc, dir: hooksDir };
}
const symlinks = { skip: fileSymlinksWork };

describe('the staged hook file', () => {
  test('a symbolic link planted at the old predictable staging name is not written through (the victim file is unchanged)', symlinks, () => {
    const { loc, dir } = location();
    const victim = path.join(workspace(), 'victim.txt');
    fs.writeFileSync(victim, 'precious\n');
    fs.symlinkSync(victim, path.join(dir, `pre-commit.guardian-tmp-${process.pid}`));
    installHook(loc, undefined);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'precious\n');
    assert.match(fs.readFileSync(loc.hookFile, 'utf8'), /guardian-managed-hook/);
  });

  test('install and uninstall leave no staging file behind', () => {
    const { loc, dir } = location();
    installHook(loc, undefined);
    installHook(loc, undefined); // unchanged
    uninstallHook(loc, undefined);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('guardian-tmp')), []);
  });

  test('the installed hook is executable (POSIX)', (t) => {
    if (process.platform === 'win32') return void t.skip('no executable bit on Windows');
    const { loc } = location();
    installHook(loc, undefined);
    assert.ok(fs.statSync(loc.hookFile).mode & 0o100);
  });
});
