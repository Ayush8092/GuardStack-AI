import { findCycles } from '../ast/graph.js';
import { isTest, type Finding } from '../ast/analysis.js';
import { compareText } from '../../utils/text.js';
import type { MaturityConfig } from '../../utils/config.js';
import { layeringFor, type Layering } from './layers.js';
import { finding, lower, sample } from './make.js';
import { baseName, dirOf, moduleKey, packageDirOf } from './modules.js';
import type { WorkspaceView } from './resolve.js';
import type { MaturityProfile } from './types.js';

// Profile-specific analysis of one workspace (one side of a comparison, or today's workspace for a scan).
//
//   bootstrap    premature-abstraction
//   growth       layer-violation (low severity), module-cycle, module-fragmentation, cross-module duplicates raised to medium
//   established  layer-violation, boundary-bypass, module-cycle, cross-module duplicates raised to medium
//
// Everything here reads the index and the import graph that already exist. A finding says what was compared and what it rests on;
// naming-based inferences (layers, wrappers) are reported with lower confidence than structural facts (an import cycle).

type Link = { source: string; target: string; runtime: boolean };

const sourceLinks = (view: WorkspaceView): Link[] => view.analysis.graph.links.filter((l) => !isTest(l.source) && !isTest(l.target));
const nonTest = (view: WorkspaceView): WorkspaceView['files'] => view.files.filter((f) => !isTest(f.path));
const inside = (file: string, dir: string): boolean => dir === '' || dirOf(file) === dir || dirOf(file).startsWith(`${dir}/`);

// ---- layers -------------------------------------------------------------------------------------------------------------------

function layerViolations(layering: Layering, profile: MaturityProfile, links: Link[]): Finding[] {
  if (layering.source === 'none') return [];
  const out: Finding[] = [];
  const names = layering.layers.map((l) => l.name).join(' → ');
  const how = layering.source === 'configured' ? 'layers are set in .guardianrc (maturity.layers)' : 'layers are inferred from directory names, not declared';
  const severity = profile === 'established' ? 'medium' : 'low';

  for (const link of links) {
    const from = layering.layerOf(link.source);
    const to = layering.layerOf(link.target);
    if (!from || !to || from.name === to.name || to.rank >= from.rank) continue;
    const base = layering.source === 'configured' ? 'high' : 'medium';
    out.push(
      finding({
        rule: 'layer-violation',
        severity,
        confidence: link.runtime ? base : lower(base),
        method: 'layer-inference',
        file: link.source,
        message: `${link.source} (${from.name}) imports ${link.target} (${to.name}), against the direction of the layers`,
        key: `layer-violation|${link.source}|${link.target}`,
        evidence: [`${link.source} is in layer ${from.name}; ${link.target} is in layer ${to.name}, which sits above it`, `order, highest first: ${names}`, how, ...(link.runtime ? [] : ['the import is type-only or lazy, so it adds no load-time dependency'])],
      }),
    );
  }

  // A route or controller that reaches the data layer directly, when the workspace routes through services elsewhere.
  const { serviceRank, dataRank, presentationRank } = layering;
  if (layering.source === 'inferred' && serviceRank !== undefined && dataRank !== undefined && presentationRank !== undefined) {
    const throughService = links.filter((l) => layering.layerOf(l.source)?.rank === presentationRank && layering.layerOf(l.target)?.rank === serviceRank);
    const serviceToData = links.some((l) => layering.layerOf(l.source)?.rank === serviceRank && layering.layerOf(l.target)?.rank === dataRank);
    if (throughService.length > 0 && serviceToData) {
      for (const link of links) {
        if (layering.layerOf(link.source)?.rank !== presentationRank || layering.layerOf(link.target)?.rank !== dataRank) continue;
        out.push(
          finding({
            rule: 'layer-violation',
            severity,
            confidence: link.runtime ? 'medium' : 'low',
            method: 'layer-inference',
            file: link.source,
            message: `${link.source} reaches the data layer (${link.target}) directly, bypassing the service layer`,
            key: `layer-violation|${link.source}|${link.target}|service-bypass`,
            evidence: [`${throughService.length} import(s) from the ${layering.layers.find((l) => l.rank === presentationRank)?.name} layer go through the service layer, and services use the data layer`, `${link.source} imports ${link.target} instead`, how],
          }),
        );
      }
    }
  }
  return out;
}

// ---- boundaries ---------------------------------------------------------------------------------------------------------------

function boundaryBypasses(view: WorkspaceView, links: Link[]): Finding[] {
  const out: Finding[] = [];
  const byPath = new Map(view.files.map((f) => [f.path, f]));
  const isBarrel = (p: string): boolean => (byPath.get(p)?.reexports.length ?? 0) > 0 && /^(?:index|__init__)\.[a-z]+$/.test(p.split('/').pop() ?? '');

  // A barrel is the module's declared surface: it explicitly re-exports files of its own directory. Importing one of those files
  // from outside the directory goes around it.
  for (const barrel of nonTest(view).filter((f) => isBarrel(f.path))) {
    const dir = dirOf(barrel.path);
    if (dir === '') continue;
    const exposed = new Set(links.filter((l) => l.source === barrel.path && l.target !== barrel.path && inside(l.target, dir)).map((l) => l.target));
    if (exposed.size === 0) continue;
    const viaBarrel = new Set(links.filter((l) => l.target === barrel.path && !inside(l.source, dir)).map((l) => l.source));
    for (const link of links) {
      if (!exposed.has(link.target) || inside(link.source, dir) || isBarrel(link.source)) continue;
      out.push(
        finding({
          rule: 'boundary-bypass',
          severity: 'medium',
          confidence: viaBarrel.size > 0 ? 'medium' : 'low',
          method: 'import-graph',
          file: link.source,
          message: `${link.source} imports ${link.target} directly, around ${barrel.path}`,
          key: `boundary-bypass|${link.source}|${link.target}`,
          evidence: [`${barrel.path} re-exports ${link.target}, so it is part of the declared surface of ${dir}/`, viaBarrel.size > 0 ? `${viaBarrel.size} file(s) outside ${dir}/ import through ${barrel.path}${viaBarrel.has(link.source) ? ' (this one also does)' : ''}` : `no file outside ${dir}/ imports ${barrel.path}, so the barrel may not be the intended entry point`, `${link.source} is outside ${dir}/`],
        }),
      );
    }
  }

  // Across workspace packages: reaching a file the other package does not expose as an entry point.
  const dirs = [...new Set(view.packages.map((p) => p.dir))];
  if (dirs.length >= 2) {
    const entriesByPackage = new Map<string, number>();
    for (const entry of view.analysis.publicEntries) {
      const pkg = packageDirOf(entry, dirs);
      if (pkg !== undefined) entriesByPackage.set(pkg, (entriesByPackage.get(pkg) ?? 0) + 1);
    }
    const entries = new Set(view.analysis.publicEntries);
    for (const link of links) {
      const from = packageDirOf(link.source, dirs);
      const to = packageDirOf(link.target, dirs);
      if (from === undefined || to === undefined || from === to) continue;
      if (byPath.get(link.source)?.lang === 'python' || byPath.get(link.target)?.lang === 'python') continue;
      if (entries.has(link.target) || !entriesByPackage.has(to)) continue;
      out.push(
        finding({
          rule: 'boundary-bypass',
          severity: 'medium',
          confidence: 'medium',
          method: 'import-graph',
          file: link.source,
          message: `${link.source} reaches into the internals of another package: ${link.target}`,
          key: `boundary-bypass|${link.source}|${link.target}`,
          evidence: [`${link.target} belongs to the package at ${to || '(root)'}, which exposes ${entriesByPackage.get(to)} file(s) as entry points; this is not one of them`, `${link.source} belongs to the package at ${from || '(root)'}`],
        }),
      );
    }
  }
  return out;
}

// ---- module cycles ------------------------------------------------------------------------------------------------------------

function moduleCycles(view: WorkspaceView, links: Link[]): Finding[] {
  const adjacency = new Map<string, string[]>();
  const examples = new Map<string, Link[]>();
  const modules = new Set<string>();
  for (const f of nonTest(view)) modules.add(moduleKey(f.path));
  for (const link of links) {
    if (!link.runtime) continue;
    const from = moduleKey(link.source);
    const to = moduleKey(link.target);
    if (from === to) continue;
    adjacency.set(from, [...(adjacency.get(from) ?? []), to]);
    examples.set(`${from}\0${to}`, [...(examples.get(`${from}\0${to}`) ?? []), link]);
  }
  // A cycle of files is already a circular-dependency finding; a module cycle is reported when it adds something to it.
  const inFileCycle = new Set(view.analysis.cycles.flatMap((c) => c.modules.map(moduleKey)));
  const out: Finding[] = [];
  for (const cycle of findCycles([...modules].sort(compareText), adjacency)) {
    if (cycle.modules.every((m) => inFileCycle.has(m))) continue;
    const steps = cycle.path.slice(0, -1).map((m, i) => ({ from: m, to: cycle.path[i + 1] }));
    const shown = steps.flatMap((s) => (examples.get(`${s.from}\0${s.to}`) ?? []).slice(0, 1)).slice(0, 3);
    const file = shown[0]?.source ?? [...view.files].map((f) => f.path).find((p) => moduleKey(p) === cycle.modules[0]) ?? cycle.modules[0];
    out.push(
      finding({
        rule: 'module-cycle',
        severity: 'medium',
        confidence: 'medium',
        method: 'import-graph',
        file,
        message: `Modules depend on each other in a circle: ${cycle.path.join(' → ')}${cycle.modules.length > cycle.path.length - 1 ? ` (${cycle.modules.length} modules take part)` : ''}`,
        key: `module-cycle|${[...cycle.modules].sort(compareText).join(',')}`,
        evidence: [cycle.path.join(' → '), ...shown.map((l) => `${l.source} imports ${l.target}`), 'no single file imports its way back, so the file-level cycle check does not see it', 'modules are the first directory under the source root; type-only and lazy imports are not counted'],
      }),
    );
  }
  return out;
}

// ---- bootstrap: abstractions ahead of need -----------------------------------------------------------------------------------------

const FACTORY = /Factory$/;
const ABSTRACT_NAME = /^(?:Abstract|Base)[A-Z]/;
const CLASS_JS = /\bclass\s+(\w+)(?:<[^>{]*>)?(?:\s+extends\s+([\w.]+))?(?:\s+implements\s+([\w.,\s]+?))?\s*(?:\{|$)/;
const CLASS_PY = /^class\s+(\w+)\s*\(([^)]*)\)/;

function relations(view: WorkspaceView): Map<string, { by: string; file: string }[]> {
  const out = new Map<string, { by: string; file: string }[]>();
  const link = (base: string, by: string, file: string): void => {
    const name = base.trim().split('.').pop() ?? '';
    if (!name || name === 'object' || name === 'Object' || name === 'Exception') return;
    out.set(name, [...(out.get(name) ?? []), { by, file }]);
  };
  for (const f of nonTest(view)) {
    for (const s of f.symbols) {
      if (s.kind !== 'class') continue;
      if (f.lang === 'python') {
        const py = CLASS_PY.exec(s.signature);
        if (py) for (const base of py[2].split(',')) link(base.replace(/\[.*$/, '').replace(/^\w+=.*/, ''), s.name, f.path);
        continue;
      }
      const js = CLASS_JS.exec(s.signature);
      if (!js) continue;
      if (js[2]) link(js[2], s.name, f.path);
      for (const base of (js[3] ?? '').split(',')) if (base.trim()) link(base, s.name, f.path);
    }
  }
  return out;
}

function prematureAbstractions(view: WorkspaceView, links: Link[]): Finding[] {
  const out: Finding[] = [];
  const consumers = (file: string, name: string): number => view.analysis.consumers.get(file)?.get(name)?.size ?? 0;
  const related = relations(view);

  for (const f of nonTest(view)) {
    for (const s of f.symbols) {
      if (!s.exportName || s.kind === 'reexport') continue;
      if (FACTORY.test(s.name) && ['class', 'function', 'const'].includes(s.kind) && consumers(f.path, s.exportName) <= 1) {
        const n = consumers(f.path, s.exportName);
        out.push(
          finding({
            rule: 'premature-abstraction',
            severity: 'low',
            confidence: 'medium',
            method: 'convention-analysis',
            file: f.path,
            line: s.line,
            message: `${s.name} is a factory with ${n === 0 ? 'no other file using it' : 'a single user'}`,
            key: `premature-abstraction|${f.path}|${s.name}`,
            evidence: [`${s.name} is named as a factory and is imported by ${n} file(s)`, 'a factory pays off when several implementations are chosen between; none is visible here', 'the workspace is classified as bootstrap, where direct construction is preferred until a second use exists'],
          }),
        );
        continue;
      }
      const users = related.get(s.name) ?? [];
      const abstract = s.kind === 'interface' || (s.kind === 'class' && (ABSTRACT_NAME.test(s.name) || /\babstract\b/.test(s.signature)));
      if (abstract && users.length === 1) {
        out.push(
          finding({
            rule: 'premature-abstraction',
            severity: 'low',
            confidence: 'medium',
            method: 'convention-analysis',
            file: f.path,
            line: s.line,
            message: `${s.name} has a single implementation (${users[0].by} in ${users[0].file})`,
            key: `premature-abstraction|${f.path}|${s.name}`,
            evidence: [`${users[0].by} is the only indexed class that ${s.kind === 'interface' ? 'implements' : 'extends'} ${s.name}`, 'an abstraction with one implementation adds a layer to read through without enabling anything yet', 'the workspace is classified as bootstrap'],
          }),
        );
      }
    }
  }

  // A services/ directory whose files are each used by one caller: a layer before there are several callers.
  const byDir = new Map<string, string[]>();
  for (const f of nonTest(view)) if (/(?:^|\/)services?$/i.test(dirOf(f.path))) byDir.set(dirOf(f.path), [...(byDir.get(dirOf(f.path)) ?? []), f.path]);
  for (const [dir, files] of byDir) {
    const callers = files.map((p) => new Set(links.filter((l) => l.target === p && !files.includes(l.source)).map((l) => l.source)));
    if (files.length >= 2 && callers.every((c) => c.size === 1)) {
      out.push(
        finding({
          rule: 'premature-abstraction',
          severity: 'low',
          confidence: 'low',
          method: 'import-graph',
          file: [...files].sort(compareText)[0],
          message: `${dir}/ is a service layer where each of its ${files.length} files has one caller`,
          key: `premature-abstraction|${dir}|service-layer`,
          count: files.length,
          evidence: [`${files.length} files in ${dir}/, each imported by exactly one other file`, 'a service layer helps when several callers share it; with one caller each it only adds indirection', 'the workspace is classified as bootstrap, and this is a hint, not a defect'],
        }),
      );
    }
  }
  return out;
}

// ---- growth: modules too small to stand alone -----------------------------------------------------------------------------------

const FRAGMENT_MIN_PER_DIRECTORY = 3;
const NOT_A_FRAGMENT = /^(?:index|__init__|main|cli|app|server|setup|conftest|types?|constants?)$/;

function fragmentation(view: WorkspaceView, links: Link[], maxLines: number): Finding[] {
  const importers = new Map<string, Set<string>>();
  for (const l of links) importers.set(l.target, (importers.get(l.target) ?? new Set()).add(l.source));
  const entries = new Set(view.analysis.publicEntries);
  const byDir = new Map<string, string[]>();
  const byPath = new Map(view.files.map((f) => [f.path, f]));

  for (const f of nonTest(view)) {
    const who = importers.get(f.path);
    if (!who || who.size !== 1 || f.lines > maxLines || f.script || f.decorated || entries.has(f.path) || NOT_A_FRAGMENT.test(baseName(f.path))) continue;
    if (f.symbols.filter((s) => s.exportName).length > 1) continue;
    const [only] = [...who];
    // A file reached only through a barrel is part of a module's public surface: other modules import it through the barrel.
    if (byPath.get(only)?.reexports.length && /^(?:index|__init__)\./.test(only.split('/').pop() ?? '')) continue;
    // A tiny file used from another module is a boundary, not a fragment.
    if (moduleKey(only) !== moduleKey(f.path)) continue;
    byDir.set(dirOf(f.path), [...(byDir.get(dirOf(f.path)) ?? []), f.path]);
  }

  const out: Finding[] = [];
  for (const [dir, files] of byDir) {
    if (files.length < FRAGMENT_MIN_PER_DIRECTORY) continue;
    const sorted = [...files].sort(compareText);
    out.push(
      finding({
        rule: 'module-fragmentation',
        severity: 'low',
        confidence: 'medium',
        method: 'import-graph',
        file: sorted[0],
        message: `${files.length} very small files in ${dir || '(root)'} are each used by one file only: ${sample(sorted.map((p) => p.split('/').pop() ?? p), 3)}`,
        key: `module-fragmentation|${dir}`,
        count: files.length,
        evidence: [`each has ${maxLines} lines or fewer, exports at most one symbol and is imported by exactly one file of the same module`, `listed: ${sample(sorted, 5)}`, `the limit is maturity.fragmentMaxLines (${maxLines}); modules meant to be shared are not affected`, 'the workspace is classified as growth, where splitting should follow reuse rather than precede it'],
      }),
    );
  }
  return out;
}

// ---- growth and established: duplicated logic across modules ---------------------------------------------------------------------

const DUPLICATE_RULES = new Set(['duplicate-body', 'similar-structure', 'near-duplicate']);
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 } as const;

// Duplicates whose copies live in different modules are raised to at least medium and say why. The finding's key does not change, so
// a comparison with the base commit still matches the same finding on both sides. Returns copies; the input is not modified.
export function gradeCore(findings: readonly Finding[], profile: MaturityProfile): Finding[] {
  if (profile === 'bootstrap') return [...findings];
  return findings.map((f) => {
    const locations = f.duplicate?.locations ?? [];
    if (!DUPLICATE_RULES.has(f.rule) || locations.length < 2 || locations.some((l) => isTest(l.file))) return f;
    const modules = [...new Set(locations.map((l) => moduleKey(l.file)))].sort(compareText);
    if (modules.length < 2) return f;
    return {
      ...f,
      severity: SEVERITY_RANK[f.severity] > SEVERITY_RANK.medium ? 'medium' : f.severity,
      evidence: [...f.evidence, `the copies are in different modules (${sample(modules, 4)}): logic duplicated across modules drifts apart when one copy is fixed (${profile} profile)`],
    };
  });
}

// ---- entry point ----------------------------------------------------------------------------------------------------------------

// `identify` maps a path of this view to the identity used for comparison (a base view passes its renames, so a file that only moved
// keeps the keys of its findings). It is applied to every path inside a finding key, so a layer violation, boundary bypass or
// premature abstraction that existed before a rename is the same finding after it. Messages and `file` keep the view's own paths.
export function profileFindings(view: WorkspaceView, profile: MaturityProfile, config: Pick<MaturityConfig, 'layers' | 'fragmentMaxLines'>, identify?: (path: string) => string): Finding[] {
  const links = sourceLinks(view);
  const source = nonTest(view).map((f) => f.path);
  const found: Finding[] = [];
  if (profile === 'bootstrap') found.push(...prematureAbstractions(view, links));
  if (profile === 'growth' || profile === 'established') {
    found.push(...layerViolations(layeringFor(config, source), profile, links), ...moduleCycles(view, links));
  }
  if (profile === 'growth') found.push(...fragmentation(view, links, config.fragmentMaxLines));
  if (profile === 'established') found.push(...boundaryBypasses(view, links));
  if (!identify) return found;
  return canonicalKeys(found, view, identify);
}

// A directory or a module has the identity its files give it: when every file of a base directory (or module) now lives in one single
// directory (module), the base name is the current name, so renaming `src/old` to `src/new` does not turn a finding about it into a new
// one. A directory whose files went to several places, or only partly moved, keeps its own name (the comparison then reports it as new,
// which is the cautious reading, never a silent match).
function groupIdentity(files: string[], keyOf: (path: string) => string, identify: (path: string) => string): Map<string, string> {
  const targets = new Map<string, Set<string>>();
  for (const file of files) {
    const set = targets.get(keyOf(file)) ?? new Set<string>();
    set.add(keyOf(identify(file)));
    targets.set(keyOf(file), set);
  }
  const out = new Map<string, string>();
  for (const [from, to] of targets) if (to.size === 1) out.set(from, [...to][0]);
  return out;
}

function canonicalKeys(found: Finding[], view: WorkspaceView, identify: (path: string) => string): Finding[] {
  const paths = view.files.map((f) => f.path);
  const known = new Set(paths);
  const dirs = groupIdentity(paths, dirOf, identify);
  const modules = groupIdentity(paths, moduleKey, identify);
  return found.map((f) => {
    const [rule, ...rest] = f.key.split('|');
    const parts = rest.map((part) => {
      if (known.has(part)) return identify(part);
      if ((rule === 'module-fragmentation' || rule === 'premature-abstraction') && dirs.has(part)) return dirs.get(part) as string;
      if (rule === 'module-cycle') return part.split(',').map((m) => modules.get(m) ?? m).sort(compareText).join(',');
      return part;
    });
    return { ...f, key: [rule, ...parts].join('|') };
  });
}
