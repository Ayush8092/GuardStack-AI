import type { Ctx } from '../../context.js';
import { FOREIGN_SOURCE, buildIgnoreFilter, readGitignore, sourceLanguage, type Project } from '../ast/indexer.js';
import { loadPackages, type PackageInfo } from '../ast/packages.js';
import { TSCONFIG_NAME, diskReader, loadTsConfigs, type ConfigReader, type TsConfigInfo } from '../ast/tsconfig.js';
import { markersOf } from '../maturity/markers.js';
import { listTreeAtCommit, readBlob, readAtCommitSync } from '../git/git.js';
import { configFileName, parseConfigText, type Config } from '../../utils/config.js';
import { errorMessage } from '../../utils/errors.js';
import { compareText } from '../../utils/text.js';

// What the project's own configuration said at the base commit. A baseline built from today's configuration
// would blame (or excuse) a change for effects of a tsconfig, ignore rule or path alias edited since.
export type BaselineRules = {
  // Eligible source files tracked at the base commit, after the ignore rules of that commit.
  paths: string[];
  tsconfigs: TsConfigInfo[];
  packages: PackageInfo[];
  foreignExtensions: string[];
  // Tooling file names at the base commit (see markers.ts), for classifying the base workspace.
  markers: string[];
  config: Config;
  // Human-readable list of configuration inputs that differ between the base commit and the working tree.
  changed: string[];
  notes: string[];
  // Configuration that exists at the base commit but could not be read back or parsed. Findings compared against a
  // baseline built without it may be wrong, so the validation is reported as partial.
  unreconstructable: string[];
};

const MAX_CONFIG_BYTES = 256 * 1024;

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => compareText(a, b)))
      : v,
  );
}

// Configuration files are small and the loaders that parse them are synchronous, but reading them from git must not be: every
// synchronous `git show` blocks the event loop (no cancellation, no other request is served) and a repository can hold thousands
// of tsconfig and package files. They are read first, asynchronously and cancellably, and the loaders then read from memory.
// A file the loaders reach that was not read up front (an `extends` target with an unusual name) falls back to one synchronous
// read, within a fixed budget; past it the file counts as unreadable, which the validation reports as a partial baseline.
const PREFETCH_CONCURRENCY = 8;
const MAX_SYNC_FALLBACKS = 32;

async function prefetchConfigs(ctx: Ctx, sha: string, files: string[], signal?: AbortSignal): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  const queue = [...new Set(files)];
  for (let i = 0; i < queue.length; i += PREFETCH_CONCURRENCY) {
    signal?.throwIfAborted();
    await Promise.all(
      queue.slice(i, i + PREFETCH_CONCURRENCY).map(async (rel) => {
        const blob = await readBlob(ctx.root, sha, rel, MAX_CONFIG_BYTES, signal);
        found.set(rel, blob.ok ? blob.data.toString('utf8') : null);
      }),
    );
  }
  signal?.throwIfAborted();
  return found;
}

// Config files resolved through node_modules are not tracked by git, so those come from the working tree.
function readerAt(ctx: Ctx, sha: string, prefetched: Map<string, string | null>, signal?: AbortSignal, external?: ReadonlyMap<string, string | null>): ConfigReader {
  const disk = diskReader(ctx.root);
  let fallbacks = 0;
  return (rel) => {
    // Staged analysis passes exactly the files the staged side read, so both sides see the same installed configuration and nothing else.
    if (rel.split('/').includes('node_modules')) return external ? (external.get(rel) ?? null) : disk(rel);
    const known = prefetched.get(rel);
    if (known !== undefined) return known;
    signal?.throwIfAborted();
    if (++fallbacks > MAX_SYNC_FALLBACKS) return null;
    return readAtCommitSync(ctx.root, sha, rel, MAX_CONFIG_BYTES)?.toString('utf8') ?? null;
  };
}

// `signal` cancels the Git reads (the child processes are killed) and is checked again before any synchronous fallback read.
// `gitRoot` is where git is run (the real repository). It differs from ctx.root only for staged analysis, where ctx.root is a snapshot of
// the index and the base commit still has to be read from the repository.
export async function reconstructBaseline(ctx: Ctx, sha: string, project: Pick<Project, 'tsconfigs' | 'packages'>, signal?: AbortSignal, gitRoot: string = ctx.root, external?: ReadonlyMap<string, string | null>): Promise<BaselineRules | null> {
  const git: Ctx = gitRoot === ctx.root ? ctx : { ...ctx, root: gitRoot };
  const tree = await listTreeAtCommit(gitRoot, sha, signal);
  if (!tree) return null;

  const notes: string[] = [];
  const changed: string[] = [];
  const unreconstructable: string[] = [];

  let historical: Config = parseConfigText('{}');
  if (tree.includes(configFileName)) {
    const blob = await readBlob(gitRoot, sha, configFileName, MAX_CONFIG_BYTES, signal);
    if (!blob.ok) {
      unreconstructable.push(`${configFileName} exists at the base commit but could not be read (${blob.reason}); defaults were used for it`);
    } else {
      try {
        historical = parseConfigText(blob.data.toString('utf8'));
      } catch (err) {
        unreconstructable.push(`${configFileName} at the base commit is invalid (${errorMessage(err).split('\n')[0]}); defaults were used for it`);
      }
    }
  }
  // Resource limits and LLM switches describe this run, not the project's rules.
  const config: Config = { ...historical, maxFiles: ctx.config.maxFiles, maxFileKb: ctx.config.maxFileKb, contextTokens: ctx.config.contextTokens, llm: ctx.config.llm };

  let gitignoreThen = '';
  if (tree.includes('.gitignore')) {
    const blob = await readBlob(gitRoot, sha, '.gitignore', 256 * 1024, signal);
    if (blob.ok) gitignoreThen = blob.data.toString('utf8');
    else unreconstructable.push(`.gitignore exists at the base commit but could not be read (${blob.reason}); the files it ignored then are unknown`);
  }
  const filter = buildIgnoreFilter(gitignoreThen, config.ignore);

  const paths = tree.filter((p) => sourceLanguage(p) && !filter.ignores(p)).sort(compareText);
  const configFiles = tree.filter((p) => TSCONFIG_NAME.test(p.split('/').pop() ?? '') && !filter.ignores(p));
  const packageFiles = tree.filter((p) => ['package.json', 'pyproject.toml'].includes(p.split('/').pop() ?? '') && !filter.ignores(p));
  // Read every configuration file the loaders start from now, asynchronously, so a cancel stops the git processes and the event
  // loop stays free; the loaders below then work on memory.
  const prefetched = await prefetchConfigs(git, sha, [...configFiles, ...packageFiles], signal);
  const reader = readerAt(git, sha, prefetched, signal, external);
  const tsconfigs = loadTsConfigs(reader, configFiles);
  const packages = loadPackages(reader, packageFiles);
  signal?.throwIfAborted();

  // A config file that loads today but not at the base (unreadable, invalid, or an `extends` that cannot be found)
  // leaves the baseline without aliases, references or framework signals it really had.
  const loadedNow = (files: { file: string }[]): Set<string> => new Set(files.map((f) => f.file));
  const missing = (wanted: string[], got: { file: string }[], now: Set<string>): string[] => {
    const have = loadedNow(got);
    return wanted.filter((f) => !have.has(f) && now.has(f));
  };
  for (const file of missing(configFiles, tsconfigs, loadedNow(project.tsconfigs))) unreconstructable.push(`${file} could not be read or parsed at the base commit`);
  for (const file of missing(packageFiles, packages, loadedNow(project.packages))) unreconstructable.push(`${file} could not be read or parsed at the base commit`);

  const ruleSettings = (c: Pick<Config, 'ignore' | 'pythonRoots' | 'profile' | 'entryPoints' | 'rules' | 'exceptions' | 'maturity'>): string =>
    stable({ ignore: c.ignore, pythonRoots: c.pythonRoots, profile: c.profile, entryPoints: c.entryPoints, rules: c.rules, exceptions: c.exceptions, maturity: c.maturity });
  // Only what resolution and entry-point detection read from a manifest: names, entry fields, exports/imports and detected frameworks.
  const manifestView = (list: PackageInfo[]): string => stable(list.map(({ file, name, main, module, types, bin, exports, imports, frameworks }) => ({ file, name, main, module, types, bin, exports, imports, frameworks })));

  if (ruleSettings(config) !== ruleSettings(ctx.config)) changed.push(configFileName);
  if (gitignoreThen !== readGitignore(ctx.root)) changed.push('.gitignore');
  if (stable(tsconfigs) !== stable(project.tsconfigs)) changed.push('tsconfig/jsconfig');
  if (manifestView(packages) !== manifestView(project.packages)) changed.push('package.json (frameworks, exports, workspaces)');

  if (changed.length > 0) {
    notes.push(`Project configuration differs from the base commit (${changed.join(', ')}). The baseline was rebuilt with the configuration that existed then.`);
  }
  const foreignExtensions = [...new Set(tree.filter((p) => !filter.ignores(p)).map((p) => (p.match(/\.[^./]+$/)?.[0] ?? '').toLowerCase()).filter((e) => FOREIGN_SOURCE.has(e)))].sort();
  return { paths, tsconfigs, packages, foreignExtensions, markers: markersOf(tree.filter((p) => !filter.ignores(p))), config, changed, notes, unreconstructable };
}
