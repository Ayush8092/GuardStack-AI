import type { Confidence } from '../ast/rules.js';
import type { Dimension, EvidenceItem, Gate, MaturityAssessment, MaturityProfile, MaturitySignals } from './types.js';

// Deterministic classification of a workspace into bootstrap, growth or established.
//
// How it decides, in plain terms:
//   1. Six dimensions each add points for what the repository SHOWS: scale, structure, dependencies, tests, configuration and
//      public interfaces. Every dimension has a ceiling, so no single signal (and in particular size) can decide the result.
//   2. The total (0 to 100) falls into a band: below GROWTH_FROM is bootstrap, from GROWTH_FROM is growth, from ESTABLISHED_FROM is
//      established.
//   3. Established also has to pass gates: boundaries, shared modules and tests must be visible. A large repository without them is
//      growth, however many files it has. A small repository with clear structure can reach growth, and is never called poorly
//      designed: bootstrap only means the guidance keeps abstraction proportionate.
//   4. A workspace with almost no source files is bootstrap: there is nothing yet for an architecture to be visible in.
//
// The numbers below are defaults that the fixtures in test/maturity-*.test.ts pin down (an empty repository, minimal applications,
// a growing project, a modular application, a monorepo, unusual layouts). They have not been calibrated on a corpus of real
// repositories, which is why the result always carries its evidence, its confidence and its limits, and why the profile can be
// overridden in .guardianrc (maturity.profile).
export const THRESHOLDS = Object.freeze({
  growthFrom: 25,
  establishedFrom: 55,
  // Fewer non-test source files than this cannot show an architecture.
  tooLittleCode: 4,
  // A codebase this size already has a structure to stay consistent with, however little of it is visible: never bootstrap.
  growthFloorFiles: 30,
  // An established profile also needs at least this many source files, this many multi-file modules, and a test.
  establishedFiles: 10,
  establishedModules: 3,
  // Distance from a band boundary (in score points) under which the neighbouring profile is named as an alternative.
  closeCall: 5,
  clearMargin: 10,
});

const MAX: Record<Dimension, number> = { scale: 15, structure: 25, dependencies: 25, tests: 15, configuration: 10, interfaces: 10 };

type Add = (dimension: Dimension, detail: string, points: number) => void;

export function classify(signals: MaturitySignals): MaturityAssessment {
  const evidence: EvidenceItem[] = [];
  const totals = new Map<Dimension, number>();
  const add: Add = (dimension, detail, points) => {
    const room = MAX[dimension] - (totals.get(dimension) ?? 0);
    const given = Math.max(0, Math.min(points, room));
    totals.set(dimension, (totals.get(dimension) ?? 0) + given);
    evidence.push({ dimension, detail, points: given, max: MAX[dimension] });
  };
  const s = signals;

  // ---- scale: how much code there is. The weakest dimension on purpose.
  const scale = s.sourceFiles < 4 ? 0 : s.sourceFiles < 10 ? 4 : s.sourceFiles < 30 ? 8 : s.sourceFiles < 100 ? 12 : 15;
  add('scale', `${s.sourceFiles} source file${s.sourceFiles === 1 ? '' : 's'} (${s.sourceLines} lines) in ${s.languages.join(', ') || 'no supported language'}`, scale);

  // ---- structure: parts of the program that have their own place.
  const m = s.modulesWithSeveralFiles;
  add('structure', `${m} module director${m === 1 ? 'y' : 'ies'} with two or more source files (${s.modules} in total)`, m === 0 ? 0 : m === 1 ? 4 : m === 2 ? 10 : m <= 4 ? 16 : 20);
  if (s.layerDirectories.length >= 2) add('structure', `directories named for layers: ${s.layerDirectories.join(', ')}`, 3);
  if (s.maxDepth >= 3) add('structure', `source nested ${s.maxDepth} directories deep`, 2);

  // ---- dependencies: whether the import graph shows direction and shared code.
  add('dependencies', `${s.sharedModules} file${s.sharedModules === 1 ? '' : 's'} imported by three or more others`, s.sharedModules === 0 ? 0 : s.sharedModules <= 2 ? 6 : 10);
  if (s.crossModuleEdges > 0 && m >= 2) add('dependencies', `${s.crossModuleEdges} import${s.crossModuleEdges === 1 ? '' : 's'} between modules`, s.crossModuleEdges < 5 ? 3 : 6);
  if (s.moduleDependencies >= 2) {
    add('dependencies', s.moduleGraphAcyclic ? `modules depend on each other in one direction only (${s.moduleDependencies} dependencies, no cycle)` : `modules depend on each other (${s.moduleDependencies} dependencies) but the module graph has a cycle`, s.moduleGraphAcyclic ? 6 : 0);
  }
  if (s.sourceFiles > 0 && s.edges >= s.sourceFiles) add('dependencies', `${s.edges} import links across ${s.sourceFiles} files (at least one per file)`, 3);

  // ---- tests.
  const t = s.testFiles;
  add('tests', `${t} test file${t === 1 ? '' : 's'}`, t === 0 ? 0 : t <= 2 ? 5 : 9);
  if (s.sourceFiles > 0 && t / s.sourceFiles >= 0.2) add('tests', `tests are at least a fifth of the source file count (${t} against ${s.sourceFiles})`, 3);
  if (s.markers.includes('test-config')) add('tests', 'a test runner configuration file exists', 3);

  // ---- configuration and packaging.
  if (s.manifests > 0 || s.tsconfigs > 0) add('configuration', `${s.manifests} package manifest${s.manifests === 1 ? '' : 's'}, ${s.tsconfigs} tsconfig file${s.tsconfigs === 1 ? '' : 's'}`, 3);
  if (s.markers.includes('ci')) add('configuration', 'continuous integration is configured', 3);
  if (s.markers.includes('lint') || s.markers.includes('formatter')) add('configuration', 'a linter or formatter is configured', 2);
  if (s.markers.includes('lockfile')) add('configuration', 'a lockfile pins dependencies', 1);
  if (s.workspace) add('configuration', 'the repository is a multi-package workspace', 1);

  // ---- public interfaces.
  if (s.publicEntries > 0) add('interfaces', `${s.publicEntries} file${s.publicEntries === 1 ? '' : 's'} exposed as package entry points`, 5);
  if (s.barrels > 0) add('interfaces', `${s.barrels} index file${s.barrels === 1 ? '' : 's'} that re-export${s.barrels === 1 ? 's' : ''} a module's contents`, s.barrels >= 3 ? 5 : 3);

  const score = [...totals.values()].reduce((a, b) => a + b, 0);

  // ---- gates and the profile.
  const gates: Gate[] = [];
  let profile: MaturityProfile = score >= THRESHOLDS.establishedFrom ? 'established' : score >= THRESHOLDS.growthFrom ? 'growth' : 'bootstrap';
  const reasons: string[] = [];

  if (s.sourceFiles < THRESHOLDS.tooLittleCode) {
    gates.push({ name: 'enough code to show an architecture', passed: false, detail: `${s.sourceFiles} source file${s.sourceFiles === 1 ? '' : 's'}; at least ${THRESHOLDS.tooLittleCode} are needed before structure can be judged` });
    profile = 'bootstrap';
    reasons.push(s.sourceFiles === 0 ? 'No source files were found, so the workspace is treated as new.' : `Only ${s.sourceFiles} source file${s.sourceFiles === 1 ? '' : 's'}: too little code for an architecture to be visible, so the workspace is treated as new.`);
  }

  if (profile === 'bootstrap' && s.sourceFiles >= THRESHOLDS.growthFloorFiles) {
    gates.push({ name: 'growth: enough code to have a structure to keep consistent', passed: true, detail: `${s.sourceFiles} source files (growth floor ${THRESHOLDS.growthFloorFiles})` });
    profile = 'growth';
    reasons.push(`Score ${score} is in the bootstrap range, but ${s.sourceFiles} source files is too much code to treat as new: classified as growth, with little visible structure.`);
  }

  const scoreSaysEstablished = score >= THRESHOLDS.establishedFrom && s.sourceFiles >= THRESHOLDS.tooLittleCode;
  if (scoreSaysEstablished) {
    gates.push({ name: 'established: enough source files', passed: s.sourceFiles >= THRESHOLDS.establishedFiles, detail: `${s.sourceFiles} source files (needs ${THRESHOLDS.establishedFiles})` });
    gates.push({ name: 'established: several modules', passed: m >= THRESHOLDS.establishedModules, detail: `${m} module directories with two or more files (needs ${THRESHOLDS.establishedModules})` });
    gates.push({ name: 'established: shared code or module boundaries', passed: s.sharedModules >= 1 || s.crossModuleEdges >= 1, detail: `${s.sharedModules} shared file(s), ${s.crossModuleEdges} cross-module import(s)` });
    gates.push({ name: 'established: tests exist', passed: s.testFiles >= 1, detail: `${s.testFiles} test file(s)` });
    const failed = gates.filter((g) => !g.passed);
    if (failed.length > 0) {
      profile = 'growth';
      reasons.push(`The score (${score}) is in the established range, but ${failed.map((g) => g.name.replace('established: ', '')).join(', ')} not visible, so it is classified as growth.`);
    }
  }

  if (reasons.length === 0) {
    const top = [...totals].filter(([, points]) => points > 0).sort((a, b) => b[1] / MAX[b[0]] - a[1] / MAX[a[0]] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([d, p]) => `${d} ${p}/${MAX[d]}`);
    reasons.push(`Score ${score} of 100${top.length > 0 ? ` (strongest: ${top.join(', ')})` : ''} falls in the ${profile} range (growth from ${THRESHOLDS.growthFrom}, established from ${THRESHOLDS.establishedFrom}).`);
  }
  if (profile === 'growth' && s.sourceFiles < THRESHOLDS.establishedFiles && score >= THRESHOLDS.growthFrom) reasons.push('A small repository can show real structure: this does not mean its design is weak.');
  if (s.sourceFiles >= 100 && profile !== 'established') reasons.push('Size alone does not make a repository established: boundaries, shared modules and tests have to be visible.');

  // ---- confidence.
  const nearest = Math.max(0, profile === 'bootstrap' ? THRESHOLDS.growthFrom - score : profile === 'established' ? score - THRESHOLDS.establishedFrom : Math.min(score - THRESHOLDS.growthFrom, THRESHOLDS.establishedFrom - score));
  const gateCapped = scoreSaysEstablished && profile === 'growth';
  const margin = gateCapped ? Math.min(nearest, THRESHOLDS.closeCall - 1) : nearest;
  const leans = (d: Dimension): MaturityProfile => {
    const fraction = (totals.get(d) ?? 0) / MAX[d];
    return fraction < 0.25 ? 'bootstrap' : fraction < 0.6 ? 'growth' : 'established';
  };
  const dimensions = Object.keys(MAX) as Dimension[];
  const agreeing = dimensions.filter((d) => leans(d) === profile).length;

  let confidence: Confidence = margin >= THRESHOLDS.clearMargin && agreeing >= 4 ? 'high' : margin >= THRESHOLDS.closeCall || agreeing >= 3 ? 'medium' : 'low';
  if (s.sourceFiles < THRESHOLDS.tooLittleCode) confidence = s.complete ? 'high' : 'medium';
  const coverage = s.eligibleFiles > 0 ? s.indexedFiles / s.eligibleFiles : 1;
  if (!s.complete && confidence === 'high') confidence = 'medium';
  // Reading under half of the eligible files is low confidence. The "too little code" shortcut above does not apply to it: a handful of files
  // read out of many is an artefact of the limit, not evidence that the repository is small.
  if (coverage < 0.5 && (s.sourceFiles >= THRESHOLDS.tooLittleCode || !s.complete)) confidence = 'low';

  let alternative: MaturityProfile | undefined;
  if (margin < THRESHOLDS.closeCall && s.sourceFiles >= THRESHOLDS.tooLittleCode) {
    alternative = gateCapped ? 'established' : profile === 'bootstrap' ? 'growth' : profile === 'established' ? 'growth' : score - THRESHOLDS.growthFrom < THRESHOLDS.establishedFrom - score ? 'bootstrap' : 'established';
  }
  if (alternative) reasons.push(`The result is close to the boundary with ${alternative}; treat it as ${profile} with low certainty.`);

  return {
    profile,
    confidence,
    score,
    bands: { growthFrom: THRESHOLDS.growthFrom, establishedFrom: THRESHOLDS.establishedFrom },
    ...(alternative ? { alternative } : {}),
    evidence,
    gates,
    reasons,
    limitations: limitationsOf(s),
    signals: s,
  };
}

export function limitationsOf(s: MaturitySignals): string[] {
  const out = [
    'Only TypeScript, JavaScript and Python source files are read; code in other languages is not seen.',
    'Repository age and commit history are not used: only the code and files present now.',
    'The score weighs what is visible in the import graph and file layout; it cannot tell whether the design is good.',
  ];
  if (!s.complete) out.push(`The scan did not read the whole repository (${s.indexedFiles} of ${s.eligibleFiles} eligible files), so structure beyond what was read may be missing.`);
  if (s.parseIssues > 0) out.push(`${s.parseIssues} file(s) have syntax errors, so some imports may be missing from the graph.`);
  if (s.unsupportedImports > 0) out.push(`${s.unsupportedImports} import(s) use aliases the tool cannot resolve, so some links between modules are missing.`);
  if (s.foreignExtensions.length > 0) out.push(`The workspace has ${s.foreignExtensions.join(', ')} files, which are not analysed and may hold structure.`);
  if (s.workspace) out.push('A multi-package workspace is classified as a whole: packages at different stages are not classified one by one.');
  if (s.layerDirectories.length > 0) out.push('Layers are inferred from directory names unless maturity.layers is set in .guardianrc.');
  return out;
}
