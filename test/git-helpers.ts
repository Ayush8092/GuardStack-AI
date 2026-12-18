import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspace } from './helpers.js';

export const git = (root: string, ...args: string[]): string =>
  execFileSync(GIT_EXECUTABLE, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Git is resolved ONCE, here, to an absolute path on every platform. Some tests run `git commit` with a deliberately restricted PATH (for example to prove that
// the hook reports a missing Guardian command); a bare 'git' would then not be found at all and spawnSync would return status null instead of running git.
const findOnPath = (name: string): string | undefined => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // not here: try the next PATH entry
    }
  }
  return undefined;
};
const resolveGit = (): string => {
  if (process.platform === 'win32') return execFileSync('where.exe', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim();
  const found = findOnPath('git');
  if (found === undefined) throw new Error('git was not found on PATH: the tests need an absolute path to a git executable');
  return fs.realpathSync(found);
};
export const GIT_EXECUTABLE = resolveGit();

// A function long enough for the duplicate rules (more than 120 characters and 40 tokens).
export const bodyOf = (name: string): string =>
  `export function ${name}(items: number[]) {\n  let sum = 0;\n  const limit = 100;\n  for (const item of items) {\n    if (item > 0) {\n      sum += item * 2;\n    }\n  }\n  return sum > limit ? limit : sum;\n}\n`;

export const unrelated = (name: string): string => `export function ${name}(a: string) {\n  return a.trim().toUpperCase() + '!';\n}\n`;

export function repo(files: Record<string, string | Buffer>, prefix?: string): string {
  const root = workspace(files, prefix);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'baseline');
  return root;
}

export const baseFiles = (): Record<string, string> => ({
  'src/a.ts': bodyOf('totalA'),
  'src/main.ts': "import { totalA } from './a';\nconsole.log(totalA([1]));\n",
});

const ROOT = path.resolve(import.meta.dirname, '..');
export const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const TSX = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs')).href;

// The command a hook should run in tests: this checkout's CLI through tsx, by absolute path, so it works from any repository.
export const HOOK_COMMAND = [process.execPath, '--import', TSX, CLI];

export function guardian(cwd: string, args: string[], env: Record<string, string | undefined> = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, GUARDIAN_LLM: 'off', GUARDIAN_HOOK_COMMAND: JSON.stringify(HOOK_COMMAND), ...env } as NodeJS.ProcessEnv });
}

export const stage = (root: string, rel: string, content: string | Buffer): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
  git(root, 'add', '--', rel);
};
