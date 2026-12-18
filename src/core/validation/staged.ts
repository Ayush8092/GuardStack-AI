import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from '../../context.js';
import { analyzeProject, type Analysis } from '../ast/analysis.js';
import { FOREIGN_SOURCE, indexProject, sourceLanguage, type Project } from '../ast/indexer.js';
import { TSCONFIG_NAME, loadTsConfigs } from '../ast/tsconfig.js';
import { detectRepo, listIndex, readBlobs, type IndexEntry } from '../git/git.js';
import { configFileName, effectiveLimit, loadConfig, type Config } from '../../utils/config.js';
import { InputError, errorMessage } from '../../utils/errors.js';
import { validateChanges, type Validation } from './delta.js';
import { SNAPSHOT_PREFIX, containedSnapshotPath, removeSnapshot, snapshotNameProblem, sweepStaleSnapshots, trackSnapshot } from './snapshot-names.js';

// Staged-only analysis.
//
// `guardian check` looks at the working tree. A commit is made from the index, which can differ from the working tree in both
// directions (partial staging, unstaged edits, untracked files), so the guard analyses the index itself:
//   1. the index is listed with `git ls-files -s -z` and the blobs the analysis can use are read raw with `git cat-file --batch`
//      (no smudge filters, no end-of-line conversion);
//   2. they are written into a private temporary directory: a snapshot of exactly what would be committed;
//   3. the existing indexer, analysis and baseline comparison run on that snapshot, with HEAD as the baseline and the staged
//      configuration (.guardianrc, .gitignore, tsconfig, package.json) as the current configuration.
// Nothing outside the index can reach the result, and the repository is only ever read.

const MODES = new Set(['100644', '100755']);
const NAMED_CONFIGS = new Set(['package.json', 'pyproject.toml', 'setup.cfg']);

// Names that could leave the snapshot directory, collide on the platform's filesystem or hit a device are refused (see snapshot-names.ts).
const isUsable = (rel: string, windows: boolean): boolean => snapshotNameProblem(rel, windows) === null;

export type Wanted = 'source' | 'foreign' | 'config';

// What the analysis reads from disk: source files, configuration that changes how they are read, and (as empty files, because only
// their existence matters) component files of other frameworks.
export function wantedKind(rel: string): Wanted | undefined {
  const name = path.posix.basename(rel);
  if (TSCONFIG_NAME.test(name) || NAMED_CONFIGS.has(name) || rel === '.gitignore' || rel === configFileName) return 'config';
  if (sourceLanguage(rel)) return 'source';
  return FOREIGN_SOURCE.has(path.posix.extname(rel).toLowerCase()) ? 'foreign' : undefined;
}

export type SnapshotSkip = { path: string; reason: 'too-large' | 'unreadable' | 'unsupported-name' | 'case-collision' };
// A configuration file read through node_modules. 'installed' content is NOT part of the index (it is whatever is installed in the
// workspace); 'staged-link' is a workspace package linked into node_modules, whose content comes from the index.
export type ExternalConfig = { path: string; origin: 'installed' | 'staged-link' | 'rejected' };
export type Snapshot = {
  root: string;
  written: number;
  skipped: SnapshotSkip[];
  external: ExternalConfig[];
  externalContent: Map<string, string | null>;
  // Paths the analysis asked for beyond MAX_EXTERNAL_FILES. They were REFUSED (read as absent, never copied, never part of the
  // analysis); the validation is reported as partial because of them.
  refusedExternal: string[];
  cleanup: () => void;
};
// `onSnapshotCreated` is a test seam: it runs synchronously, in the same tick, right after the snapshot directory exists and is tracked, before
// any blob is read. A test that aborts from it cancels the operation at a point where a snapshot is guaranteed to exist, with no timer or polling.
// It never runs in the product. If it throws, the snapshot is removed like for any other failure.
export type MaterializeOptions = { signal?: AbortSignal; caseInsensitive?: boolean; onSnapshotCreated?: (root: string) => void };

const MAX_EXTERNAL_BYTES = 256 * 1024;
export const MAX_EXTERNAL_FILES = 64;
const foldPath = (rel: string): string => rel.normalize('NFC').toLowerCase();

// Whether names that differ only by case are the same file in `dir`.
export function directoryIsCaseInsensitive(dir: string): boolean {
  const probe = path.join(dir, `.Guardian-Case-Probe-${process.pid}`);
  try {
    fs.writeFileSync(probe, '');
    return fs.existsSync(probe.toLowerCase());
  } catch {
    return process.platform === 'win32' || process.platform === 'darwin';
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // nothing to remove
    }
  }
}

const insideDir = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// Reads the configuration the staged analysis needs from outside the index, and nothing else. A path through node_modules is followed
// to its real location: inside the workspace but outside any node_modules it is a linked workspace package, so the STAGED copy is used
// (an unstaged edit to it must not matter); under an installed node_modules it is read from the installation (bounded, regular files
// only) and reported; anything that leads elsewhere is refused. Only `.json` files can be read.
function externalReader(workspaceRoot: string, snapshotRoot: string, record: Map<string, string | null>, origins: Map<string, ExternalConfig['origin']>, refused: Set<string>): (rel: string) => string | null {
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspaceRoot);
  } catch {
    realWorkspace = workspaceRoot;
  }
  const readSnapshot = (rel: string): string | null => {
    try {
      const target = path.join(snapshotRoot, ...rel.split('/'));
      const stat = fs.lstatSync(target);
      return stat.isFile() && stat.size <= MAX_EXTERNAL_BYTES ? fs.readFileSync(target, 'utf8') : null;
    } catch {
      return null;
    }
  };
  return (rel) => {
    if (!rel.split('/').includes('node_modules')) return readSnapshot(rel);
    if (record.has(rel)) return record.get(rel) ?? null;
    const done = (value: string | null, origin: ExternalConfig['origin']): string | null => {
      record.set(rel, value);
      origins.set(rel, origin);
      return value;
    };
    // A path that does not exist is a probe (module resolution tries several candidates): it is neither recorded nor an influence, and
    // it does not count against the limit.
    let real: string;
    try {
      real = fs.realpathSync(path.join(workspaceRoot, ...rel.split('/')));
    } catch {
      return null;
    }
    // Past the limit a read is REFUSED: the path is remembered (to report it), nothing is read, and the analysis sees the file as
    // absent. Returning the content without recording it would let it influence the result unseen and uncopied.
    if (refused.has(rel)) return null;
    if (record.size >= MAX_EXTERNAL_FILES) {
      refused.add(rel);
      return null;
    }
    if (!/\.json$/i.test(rel)) return done(null, 'rejected');
    const relReal = path.relative(realWorkspace, real).split(path.sep).join('/');
    if (insideDir(real, realWorkspace) && !relReal.split('/').includes('node_modules')) {
      const staged = readSnapshot(relReal);
      return done(staged, 'staged-link');
    }
    if (!real.split(path.sep).includes('node_modules')) return done(null, 'rejected');
    try {
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > MAX_EXTERNAL_BYTES) return done(null, 'rejected');
      return done(fs.readFileSync(real, 'utf8'), 'installed');
    } catch {
      return done(null, 'rejected');
    }
  };
}

export async function materializeIndex(workspace: Ctx, entries: IndexEntry[], signalOrOptions?: AbortSignal | MaterializeOptions): Promise<Snapshot> {
  const options: MaterializeOptions = signalOrOptions instanceof AbortSignal ? { signal: signalOrOptions } : (signalOrOptions ?? {});
  const signal = options.signal;
  const windows = process.platform === 'win32';
  const maxBytes = effectiveLimit(workspace.config, 'maxFileKb') * 1024;
  const skipped: SnapshotSkip[] = [];
  const chosen: { entry: IndexEntry; kind: Wanted }[] = [];
  for (const entry of entries) {
    if (!MODES.has(entry.mode)) continue; // symbolic links and submodules, left out like the working-tree walk leaves them out
    const kind = wantedKind(entry.path);
    if (!kind) continue;
    if (!isUsable(entry.path, windows)) skipped.push({ path: entry.path, reason: 'unsupported-name' });
    else chosen.push({ entry, kind });
  }

  // Snapshots an earlier, killed process left behind are removed first (only our own, old, real directories; never throws).
  sweepStaleSnapshots();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), SNAPSHOT_PREFIX)));
  const untrack = trackSnapshot(root);
  // Idempotent and never throws, so it is safe in a `finally` and cannot hide the error that led there.
  const cleanup = (): void => {
    removeSnapshot(root);
    untrack();
  };

  // Everything after the directory exists runs inside this try: a cancellation or a git failure while the blobs are read must not leave the
  // snapshot behind (the readBlobs call used to sit outside it).
  try {
    options.onSnapshotCreated?.(root);
    signal?.throwIfAborted();
    // Two staged paths that differ only by case cannot both exist on a case-insensitive filesystem: the second write would silently replace
    // the first and the analysis would judge a file that is not the one staged. Both are left out and the result is reported as partial.
    const insensitive = options.caseInsensitive ?? directoryIsCaseInsensitive(root);
    if (insensitive) {
      const groups = new Map<string, typeof chosen>();
      for (const item of chosen) {
        const key = foldPath(item.entry.path);
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
      const colliding = new Set<(typeof chosen)[number]>();
      for (const group of groups.values()) if (group.length > 1) for (const item of group) colliding.add(item);
      if (colliding.size > 0) {
        for (const item of colliding) skipped.push({ path: item.entry.path, reason: 'case-collision' });
        for (let i = chosen.length - 1; i >= 0; i--) if (colliding.has(chosen[i])) chosen.splice(i, 1);
      }
    }

    const blobs = await readBlobs(workspace.root, chosen.filter((c) => c.kind !== 'foreign').map((c) => c.entry.sha), maxBytes, signal);

    let written = 0;
    for (const { entry, kind } of chosen) {
      if ((written & 255) === 255) signal?.throwIfAborted();
      let data: Buffer = Buffer.alloc(0);
      if (kind !== 'foreign') {
        const blob = blobs.get(entry.sha);
        if (!blob || !blob.ok) {
          skipped.push({ path: entry.path, reason: blob && !blob.ok ? blob.reason : 'unreadable' });
          continue;
        }
        data = blob.data;
      }
      const target = containedSnapshotPath(root, entry.path, windows);
      if (target === null) {
        skipped.push({ path: entry.path, reason: 'unsupported-name' });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      written++;
    }
    // Configuration reached through node_modules (a tsconfig that extends an installed package) is not in the index. The workspace's
    // node_modules is NOT linked into the snapshot: the staged tsconfig files are loaded once here through a reader that follows only
    // the paths those files ask for (see externalReader), and exactly the files it read are copied into the snapshot. Nothing else in
    // node_modules, and nothing unstaged, can influence the analysis.
    const content = new Map<string, string | null>();
    const origins = new Map<string, ExternalConfig['origin']>();
    const refused = new Set<string>();
    const configs = chosen.filter((c) => c.kind === 'config' && TSCONFIG_NAME.test(path.posix.basename(c.entry.path))).map((c) => c.entry.path);
    if (configs.length > 0) loadTsConfigs(externalReader(workspace.root, root, content, origins, refused), configs);
    const external: ExternalConfig[] = [];
    for (const [rel, value] of content) {
      const origin = origins.get(rel) ?? 'rejected';
      external.push({ path: rel, origin });
      if (value === null) continue;
      const target = containedSnapshotPath(root, rel, windows);
      if (target === null) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, value);
    }
    return { root, written, skipped, external: external.sort((a, b) => (a.path < b.path ? -1 : 1)), externalContent: content, refusedExternal: [...refused].sort(), cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export type StagedResult = {
  // Configuration read from outside the index (see ExternalConfig). Empty for most projects.
  externalConfig: ExternalConfig[];
  // External configuration paths refused for exceeding MAX_EXTERNAL_FILES (the result is partial because of them).
  refusedExternalConfig: string[];
  project: Project;
  analysis: Analysis;
  validation: Validation;
  // The configuration as staged: what the commit would contain.
  config: Config;
  stagedFiles: number;
};

export type StagedOptions = { signal?: AbortSignal; maxChangedFiles?: number; maturity?: boolean; caseInsensitive?: boolean; onSnapshotCreated?: (root: string) => void };

export async function validateStaged(workspace: Ctx, options: StagedOptions = {}): Promise<StagedResult> {
  const repo = await detectRepo(workspace.root, options.signal);
  if (!repo.ok) {
    throw new InputError(repo.reason === 'git-not-found' ? 'Staged analysis needs git, which is not installed or not on PATH' : 'Staged analysis needs a git repository: this directory is not inside one', 'git_unavailable');
  }
  const { entries, unmerged } = await listIndex(workspace.root, options.signal);
  if (unmerged.length > 0) {
    throw new InputError(`The index has unresolved merge conflicts (${unmerged.slice(0, 5).join(', ')}${unmerged.length > 5 ? ', ...' : ''}); resolve and stage them first`, 'unmerged_index');
  }

  const snapshot = await materializeIndex(workspace, entries, { signal: options.signal, ...(options.caseInsensitive !== undefined ? { caseInsensitive: options.caseInsensitive } : {}), ...(options.onSnapshotCreated ? { onSnapshotCreated: options.onSnapshotCreated } : {}) });
  try {
    let config: Config;
    try {
      config = loadConfig(snapshot.root);
    } catch (err) {
      throw new InputError(`The staged ${configFileName} cannot be used: ${errorMessage(err)}`, 'invalid_config');
    }
    const ctx: Ctx = { root: snapshot.root, config, db: workspace.db };
    const project = await indexProject(ctx, { signal: options.signal });
    const analysis = analyzeProject(project, config);
    const validation = await validateChanges(ctx, project, analysis, { staged: true, gitRoot: workspace.root, signal: options.signal, maxChangedFiles: options.maxChangedFiles, maturity: options.maturity, externalConfig: snapshot.externalContent });

    const reasons = snapshot.skipped.map((s) => (s.reason === 'too-large' ? `${s.path} is staged but larger than maxFileKb, so it was not analysed` : s.reason === 'case-collision' ? `${s.path} is staged under a name that differs only by case from another staged file, which this filesystem cannot hold as two files, so it was not analysed` : s.reason === 'unsupported-name' ? `${s.path} is staged under a name that cannot be written to a snapshot on this platform, so it was not analysed` : `${s.path} is staged but its content could not be read from the index, so it was not analysed`));
    if (reasons.length > 0) {
      validation.partial = true;
      validation.partialReasons.push(...reasons.slice(0, 20), ...(reasons.length > 20 ? [`${reasons.length - 20} more staged file(s) were not analysed`] : []));
    }
    if (snapshot.refusedExternal.length > 0) {
      const shown = snapshot.refusedExternal.slice(0, 5).join(', ');
      validation.partial = true;
      validation.partialReasons.push(`${snapshot.refusedExternal.length} external configuration file(s) beyond the limit of ${MAX_EXTERNAL_FILES} were refused and did not influence the analysis (${shown}${snapshot.refusedExternal.length > 5 ? ', ...' : ''}); reduce the node_modules configuration chain or split the workspace`);
    }
    const installed = snapshot.external.filter((e) => e.origin === 'installed');
    if (installed.length > 0) {
      validation.baselineNotes.push(`Configuration read from the installed node_modules, not from the index (limitation: it is whatever is installed now, for the staged and the base side alike): ${installed.slice(0, 5).map((e) => e.path).join(', ')}${installed.length > 5 ? `, and ${installed.length - 5} more` : ''}.`);
    }
    return { project, analysis, validation, config, stagedFiles: validation.changes.length, externalConfig: snapshot.external, refusedExternalConfig: snapshot.refusedExternal };
  } finally {
    snapshot.cleanup();
  }
}
