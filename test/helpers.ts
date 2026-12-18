import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from '../src/context.js';
import type { FileInfo, Lang } from '../src/core/ast/types.js';
import { closeDb, openDb } from '../src/db/client.js';
import { loadConfig, type Config } from '../src/utils/config.js';
import { execFileSync } from 'node:child_process';
import { currentUserSid } from '../src/db/windows-acl.js';

const created: string[] = [];
const open: Ctx[] = [];

export function workspace(files: Record<string, string | Buffer> = {}, prefix = 'guardian-test-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  created.push(dir);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  return dir;
}

export function privateStateHome(prefix = 'guardian-state-'): string {
  const dir = workspace({}, prefix);

  if (process.platform === 'win32') {
    execFileSync('icacls.exe', [
      dir,
      '/inheritance:r',
      '/grant:r', `*${currentUserSid()}:(OI)(CI)F`,
      '/grant:r', '*S-1-5-18:(OI)(CI)F',
    ], { stdio: 'ignore', windowsHide: true });
  }

  return dir;
}

export function write(root: string, rel: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

export function context(root: string, overrides: Partial<Config> = {}): Ctx {
  const ctx: Ctx = { root, config: { ...loadConfig(root), ...overrides }, db: openDb(root) };
  open.push(ctx);
  return ctx;
}

export function cleanup(): void {
  for (const ctx of open.splice(0)) closeDb(ctx.db);
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

export function info(filePath: string, lang: Lang = 'typescript'): FileInfo {
  return { path: filePath, lang, bytes: 100, lines: 5, symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false };
}

function probeLink(type: 'dir' | 'file' | 'junction'): string | false {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-link-probe-'));

  try {
    const target = path.join(dir, 'target');
    const link = path.join(dir, 'link');

    if (type === 'file') {
      fs.writeFileSync(target, 'test');
    } else {
      fs.mkdirSync(target);
    }

    fs.symlinkSync(target, link, type);

    return false;
  } catch {
    return `this platform cannot create ${type} links here`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const fileSymlinksWork = probeLink('file');

// Same shape as the symlink probes: false when hard links can be created here, otherwise the reason to skip.
export const hardLinksWork: string | false = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-hardlink-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), 'x');
    fs.linkSync(path.join(dir, 'a'), path.join(dir, 'b'));
    return fs.statSync(path.join(dir, 'a')).nlink > 1 ? false : 'this file system does not report hard link counts';
  } catch {
    return 'this platform cannot create hard links here';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

export const directorySymlinksWork = probeLink('dir');

export const directoryLinksWork =
  directorySymlinksWork === false
    ? false
    : process.platform === 'win32'
      ? probeLink('junction')
      : directorySymlinksWork;

export function createDirectoryLink(target: string, link: string): void {
  try {
    fs.symlinkSync(target, link, 'dir');
  } catch (err) {
    if (process.platform !== 'win32' || directorySymlinksWork === false) {
      throw err;
    }

    fs.symlinkSync(target, link, 'junction');
  }
}

// Replaces `file` with a DIFFERENT file (a new inode) holding `content`, the way a concurrent writer would, and returns only once the replacement is complete.
// The new file is written under a temporary name first, so both inodes exist at the same moment and cannot share a number.
// POSIX: rename over the existing name (atomic). Windows does not reliably support renaming over an existing name, least of all while a handle is open on
// it, so there the original name is unlinked first and the temporary file is renamed into the now vacant path. A failure is thrown, never swallowed: a test that
// depends on the replacement must not continue as if it had happened.
export function replaceFile(file: string, content: string | Buffer, platform: NodeJS.Platform = process.platform): void {
  const next = `${file}.next`;
  fs.writeFileSync(next, content);
  try {
    if (platform === 'win32') fs.unlinkSync(file);
    fs.renameSync(next, file);
  } catch (err) {
    fs.rmSync(next, { force: true });
    throw err;
  }
}
