export const RULES = [
  'duplicate-body',
  'similar-structure',
  'near-duplicate',
  'repeated-logic',
  'redundant-wrapper',
  'compat-shim',
  'duplicate-symbol',
  'circular-dependency',
  'unused-import',
  'unresolved-import',
  'dead-export',
  'orphan-file',
  'suppression',
  // Workspace maturity rules (see src/core/maturity). They are produced only when the maturity analysis runs, and each one
  // belongs to the profiles that make it meaningful: the profile decides whether it is evaluated at all.
  'premature-abstraction',
  'module-fragmentation',
  'layer-violation',
  'boundary-bypass',
  'module-cycle',
  'package-bypass',
  'shared-bypass',
  'pattern-divergence',
  'public-api-change',
] as const;
export type Rule = (typeof RULES)[number];

// Minimum token-shingle similarity for a near-duplicate finding. A reviewed default, NOT calibrated on a real-world corpus: the margin
// on the labelled fixtures is narrow (see docs/ACCURACY.md, "Threshold review"). Configurable as nearDuplicateThreshold.
export const DEFAULT_NEAR_THRESHOLD = 0.82;

export type Severity = 'high' | 'medium' | 'low';
export type Confidence = 'high' | 'medium' | 'low';

// How a finding was produced. Confidence is derived from this, so a label always says what was actually compared.
export type Method =
  | 'exact-text-match'
  | 'normalized-structure-match'
  | 'token-similarity'
  | 'forwarding-shape'
  | 'name-match'
  | 'import-graph'
  | 'scope-analysis'
  | 'comment-scan'
  | 'import-resolution'
  | 'layer-inference'
  | 'convention-analysis'
  | 'baseline-comparison';

// unreferenced: nothing indexed imports it, and the scan cannot say more.
// potentially-unused: nothing imports it, but runtime loading, registration or a launch-on-load script could still reach it.
// confidently-unused: nothing imports it, the scan is complete, and no runtime or framework signal points at it.
export type Classification = 'unreferenced' | 'potentially-unused' | 'confidently-unused';

export const PROFILES = ['auto', 'none', 'next', 'nuxt', 'sveltekit', 'vite', 'astro', 'node', 'library'] as const;
export type Profile = (typeof PROFILES)[number];

// gitignore-style patterns for files a framework loads by convention, with no import statement pointing at them.
export const PROFILE_ENTRIES: Record<Exclude<Profile, 'auto' | 'none'>, string[]> = {
  next: [
    '**/app/**/page.*', '**/app/**/layout.*', '**/app/**/route.*', '**/app/**/loading.*', '**/app/**/error.*',
    '**/app/**/not-found.*', '**/app/**/template.*', '**/app/**/default.*', '**/app/**/global-error.*',
    '**/pages/**', '**/middleware.*', '**/instrumentation.*', 'next.config.*', '**/_app.*', '**/_document.*',
  ],
  nuxt: ['**/pages/**', '**/layouts/**', '**/middleware/**', '**/plugins/**', '**/server/**', '**/composables/**', '**/components/**', '**/utils/**', '**/stores/**', 'nuxt.config.*'],
  sveltekit: ['src/routes/**', 'src/hooks.*', 'src/hooks/**', 'svelte.config.*'],
  vite: ['vite.config.*', 'src/main.*', 'vitest.config.*'],
  astro: ['src/pages/**', 'src/middleware.*', 'astro.config.*', 'src/content/**'],
  node: ['src/index.*', 'src/main.*', 'src/server.*', 'src/app.*', 'bin/**', 'scripts/**', 'migrations/**', 'seeds/**'],
  library: ['src/index.*', 'index.*'],
};

export const REMEDIATION: Record<Rule, string> = {
  'duplicate-body': 'Keep one implementation and import it from the other places.',
  'similar-structure': 'Compare the listed functions; if they do the same job, extract one shared function and call it from each.',
  'near-duplicate': 'Compare the two functions. If the listed differences are not intentional, extract the shared part and call it from both; if they are, leave them (raise nearDuplicateThreshold or turn the rule off in .guardianrc if this keeps firing).',
  'repeated-logic': 'Compare the listed blocks. If they implement the same rule, extract the repeated statements into one function and call it from each place; if the similarity is only a common idiom, leave it (turn the rule off in .guardianrc if it keeps firing).',
  'redundant-wrapper': 'Call the wrapped function directly and delete the wrapper, unless the wrapper is a public name that must stay stable.',
  'compat-shim': 'Point the importers at the module the shim re-exports and delete the shim, unless it is published for outside consumers (then keep it and mark it with a deprecation date).',
  'duplicate-symbol': 'Check whether these are the same concept. If so reuse one; if not, rename one so they are not confused.',
  'circular-dependency': 'Move the shared code into a third module, or make one direction a type-only import.',
  'unused-import': 'Remove the import. If it is re-exported on purpose, export it explicitly.',
  'unresolved-import': 'Fix the path or alias, or add the missing file or package.',
  'dead-export': 'Remove the export (or the symbol), or import it where it is meant to be used.',
  'orphan-file': 'Delete the file, or import it where it is needed. If it is loaded at runtime, add it to entryPoints in .guardianrc.',
  suppression: 'Fix the underlying type or lint error and remove the suppression, or leave a comment saying why it is needed.',
  'premature-abstraction': 'Use the concrete implementation directly. Introduce the abstraction when a second real use exists.',
  'module-fragmentation': 'Fold the tiny module into the one file that uses it, unless it is meant to be shared. Merge only when it keeps the code easier to read.',
  'layer-violation': 'Import from the layer below instead, or move the shared code down into a layer both sides may use. If the dependency is deliberate, add an exception (maturity rules in .guardianrc exceptions).',
  'boundary-bypass': "Import through the module's public entry point (its index or package entry) instead of reaching into its internals. If the entry point lacks what you need, export it there.",
  'module-cycle': 'Break the cycle: move the shared code into a module both can depend on, or invert one direction so the dependency runs one way.',
  'package-bypass': 'Use the internal module that already wraps this package, so configuration, error handling and replacement stay in one place. Add an exception if the direct use is deliberate.',
  'shared-bypass': 'Import and call the existing shared implementation instead of keeping a second copy.',
  'pattern-divergence': 'Follow the naming and structure used by the surrounding files, or add an exception if the new convention is intentional.',
  'public-api-change': 'Keep the exported signature compatible, or update every importer in the same change. If the change is intentional, add an exception.',
};
