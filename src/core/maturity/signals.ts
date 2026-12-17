import type { Analysis } from '../ast/analysis.js';
import { isTest } from '../ast/analysis.js';
import { findCycles } from '../ast/graph.js';
import type { PackageInfo } from '../ast/packages.js';
import type { TsConfigInfo } from '../ast/tsconfig.js';
import type { FileInfo } from '../ast/types.js';
import { compareText } from '../../utils/text.js';
import { layerNamesIn } from './layers.js';
import { depthOf, moduleKey } from './modules.js';
import type { MaturitySignals } from './types.js';

// What the classifier is given. It is everything the scan already knows, so classification adds no new reading of the repository,
// plus `markers` (file names only, see markers.ts). `index` describes how much of the repository the files represent.
export type SignalInput = {
  files: readonly FileInfo[];
  analysis: Pick<Analysis, 'graph' | 'unsupported' | 'publicEntries'>;
  packages: readonly PackageInfo[];
  tsconfigs: readonly TsConfigInfo[];
  markers: readonly string[];
  index: { eligible: number; complete: boolean; parseIssues: number; foreignExtensions: readonly string[] };
};

const SHARED_MIN_IMPORTERS = 3;

export function collectSignals(input: SignalInput): MaturitySignals {
  const source = input.files.filter((f) => !isTest(f.path));
  const sourcePaths = new Set(source.map((f) => f.path));
  const modules = new Map<string, number>();
  for (const f of source) modules.set(moduleKey(f.path), (modules.get(moduleKey(f.path)) ?? 0) + 1);

  // Links between source files only: a test importing a module says nothing about how the program is structured.
  const links = input.analysis.graph.links.filter((l) => sourcePaths.has(l.source) && sourcePaths.has(l.target));
  const importers = new Map<string, Set<string>>();
  const moduleEdges = new Map<string, Set<string>>();
  let cross = 0;
  for (const link of links) {
    const set = importers.get(link.target) ?? new Set<string>();
    set.add(link.source);
    importers.set(link.target, set);
    const from = moduleKey(link.source);
    const to = moduleKey(link.target);
    if (from !== to) {
      cross++;
      const targets = moduleEdges.get(from) ?? new Set<string>();
      targets.add(to);
      moduleEdges.set(from, targets);
    }
  }
  const adjacency = new Map([...moduleEdges].map(([from, to]) => [from, [...to].sort(compareText)]));
  const moduleDependencies = [...moduleEdges.values()].reduce((n, set) => n + set.size, 0);

  const manifestDirs = new Set(input.packages.map((p) => p.dir));
  const languages = [...new Set(source.map((f) => f.lang === 'tsx' ? 'typescript' : f.lang))].sort();

  return {
    sourceFiles: source.length,
    sourceLines: source.reduce((n, f) => n + f.lines, 0),
    testFiles: input.files.length - source.length,
    languages,
    modules: modules.size,
    modulesWithSeveralFiles: [...modules.values()].filter((n) => n >= 2).length,
    maxDepth: source.reduce((d, f) => Math.max(d, depthOf(f.path)), 0),
    edges: links.length,
    crossModuleEdges: cross,
    sharedModules: [...importers.values()].filter((set) => set.size >= SHARED_MIN_IMPORTERS).length,
    moduleDependencies,
    moduleGraphAcyclic: findCycles([...modules.keys()], adjacency).length === 0,
    layerDirectories: layerNamesIn(source.map((f) => f.path)),
    barrels: source.filter((f) => /^(?:index|__init__)\.[a-z]+$/.test(f.path.split('/').pop() ?? '') && f.reexports.length > 0).length,
    manifests: input.packages.length,
    tsconfigs: input.tsconfigs.length,
    publicEntries: input.analysis.publicEntries.length,
    workspace: manifestDirs.size >= 2 || input.markers.includes('monorepo-tool'),
    markers: [...input.markers],
    indexedFiles: input.files.length,
    eligibleFiles: input.index.eligible,
    complete: input.index.complete,
    parseIssues: input.index.parseIssues,
    foreignExtensions: [...input.index.foreignExtensions],
    unsupportedImports: input.analysis.unsupported.length,
  };
}
