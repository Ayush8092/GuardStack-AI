import fs from 'node:fs';
import path from 'node:path';

// Repository-level files that show tooling. Only NAMES are looked at, never contents: nothing here opens a file, and files that
// can hold secrets (.env and friends) are not listed. The same function reads the markers of the working tree (from a directory
// listing) and of a base commit (from its file list), so a before/after comparison classifies both sides the same way.

const MARKERS: [name: string, pattern: RegExp][] = [
  ['ci', /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.ya?ml|azure-pipelines\.ya?ml|Jenkinsfile|\.travis\.ya?ml|bitbucket-pipelines\.ya?ml)$/],
  ['lint', /^(?:\.eslintrc(?:\.[a-z]+)?|eslint\.config\.[cm]?[jt]s|\.flake8|ruff\.toml|\.ruff\.toml|\.pylintrc|biome\.jsonc?|tslint\.json)$/],
  ['formatter', /^(?:\.prettierrc(?:\.[a-z]+)?|prettier\.config\.[cm]?[jt]s|\.editorconfig|\.clang-format)$/],
  ['test-config', /^(?:jest\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|pytest\.ini|tox\.ini|conftest\.py|\.mocharc(?:\.[a-z]+)?|playwright\.config\.[cm]?[jt]s|cypress\.config\.[cm]?[jt]s)$/],
  ['lockfile', /^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|uv\.lock|bun\.lockb?)$/],
  ['monorepo-tool', /^(?:pnpm-workspace\.yaml|lerna\.json|nx\.json|turbo\.json|rush\.json)$/],
  ['container', /^(?:Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/],
  ['docs', /^(?:docs\/.+|CONTRIBUTING\.md|ARCHITECTURE\.md|CHANGELOG\.md)$/],
];

const SKIPPED = /(?:^|\/)\.env(?:\.|$)/;

// Marker names found in a list of repository-relative paths (forward slashes). Only paths that sit at the top level, in
// .github/workflows, or under docs/ can match, so a vendored copy of a tool deep in the tree does not count.
export function markersOf(paths: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const rel of paths) {
    if (SKIPPED.test(rel)) continue;
    const shallow = !rel.includes('/') || rel.startsWith('.github/workflows/') || rel.startsWith('.circleci/') || rel.startsWith('docs/');
    if (!shallow) continue;
    for (const [name, pattern] of MARKERS) if (pattern.test(rel)) found.add(name);
  }
  return [...found].sort();
}

const MAX_ENTRIES = 400;

// The paths markersOf needs from a working tree: the root listing, plus the files of the few directories above. Bounded, and a
// directory that cannot be read just contributes nothing.
export function listMarkerPaths(root: string): string[] {
  const out: string[] = [];
  const read = (rel: string): void => {
    try {
      for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).slice(0, MAX_ENTRIES)) {
        if (entry.isFile()) out.push(rel ? `${rel}/${entry.name}` : entry.name);
        else if (entry.isDirectory() && rel === '' && ['docs'].includes(entry.name)) read(entry.name);
      }
    } catch {
      // Unreadable or missing: no markers from here.
    }
  };
  read('');
  read('.github/workflows');
  read('.circleci');
  return out;
}
