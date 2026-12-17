import type { Project } from '../ast/indexer.js';
import { createResolver } from '../ast/resolver.js';
import { usageIndexFor, type UsageIndex } from './usage.js';

// The usage index of a project, built with the same import resolution the analysis uses and reused while the project's file
// list is. Every context tool goes through here, so they agree on who imports what.
export function projectUsage(project: Pick<Project, 'files' | 'knownPaths' | 'tsconfigs' | 'packages'>, pythonRoots: string[] = ['', 'src']): UsageIndex {
  return usageIndexFor(project.files, () =>
    createResolver({ files: project.files.map((f) => f.path), known: project.knownPaths, tsconfigs: project.tsconfigs, packages: project.packages, pythonRoots }),
  );
}
