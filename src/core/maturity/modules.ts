import path from 'node:path';

// A "module" is the unit a person would call one part of the program: the first directory under the source root, inside a
// monorepo package when there is one. The same function serves the classifier, the conventions and drift detection, so they
// agree on what crosses a boundary.

const CONTAINER = /^(?:packages|apps|libs|services|modules|plugins|crates)$/;

export type ModuleRef = { pkg: string | null; module: string };

export function moduleOf(file: string): ModuleRef {
  const parts = file.split('/');
  let pkg: string | null = null;
  if (parts.length >= 3 && CONTAINER.test(parts[0])) {
    pkg = `${parts[0]}/${parts[1]}`;
    parts.splice(0, 2);
  }
  if (parts[0] === 'src' && parts.length > 1) parts.shift();
  return { pkg, module: parts.length > 1 ? parts[0] : '(root)' };
}

export function moduleKey(file: string): string {
  const { pkg, module } = moduleOf(file);
  return pkg ? `${pkg}::${module}` : module;
}

export const dirOf = (file: string): string => {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
};

export const baseName = (file: string): string => path.posix.basename(file).replace(/\.[^.]+$/, '');

export const depthOf = (file: string): number => file.split('/').length - 1;

// The workspace package a file belongs to: the deepest package directory that contains it. The root package has directory ''.
export function packageDirOf(file: string, dirs: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const dir of dirs) {
    if ((dir === '' || file.startsWith(`${dir}/`)) && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best;
}
