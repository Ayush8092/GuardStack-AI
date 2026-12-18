import ignore from 'ignore';
import type { MaturityConfig } from '../../utils/config.js';
import { dirOf } from './modules.js';

// Layers say which way imports may run. Two sources:
//   configured  maturity.layers in .guardianrc, highest layer first. Authoritative: nothing is inferred when they are given.
//   inferred    directory names that are widely used for a layer (routes, services, models, utils). Only used when the workspace
//               shows it is organised that way (at least two such layers, each with at least two files), and always reported as
//               an inference, with lower confidence, because a name proves nothing about intent.
// A file may import its own layer and the layers below it. An import that goes up is a layer violation.

export type Layer = { name: string; rank: number };
export type Layering = {
  source: 'configured' | 'inferred' | 'none';
  layers: Layer[];
  layerOf: (file: string) => Layer | null;
  // For inferred layers: the rank of the service layer, when the workspace has one in use.
  serviceRank?: number;
  dataRank?: number;
  presentationRank?: number;
};

const INFERRED: { name: string; rank: number; dirs: RegExp }[] = [
  { name: 'presentation', rank: 0, dirs: /^(?:routes?|controllers?|handlers?|cli|commands?|pages|views|components|ui|screens|web|endpoints|resolvers)$/i },
  { name: 'application', rank: 1, dirs: /^(?:services?|use-?cases?|application)$/i },
  { name: 'data', rank: 2, dirs: /^(?:models?|entities|domain|repositories|repository|repos|dao|db|database|schemas?|persistence)$/i },
  { name: 'shared', rank: 3, dirs: /^(?:utils?|helpers?|lib|common|shared|types|constants?)$/i },
];

const MIN_FILES_PER_LAYER = 2;

function inferredLayerOf(file: string): Layer | null {
  for (const segment of dirOf(file).split('/')) {
    const hit = INFERRED.find((l) => l.dirs.test(segment));
    if (hit) return { name: hit.name, rank: hit.rank };
  }
  return null;
}

export function noLayering(): Layering {
  return { source: 'none', layers: [], layerOf: () => null };
}

export function configuredLayering(config: Pick<MaturityConfig, 'layers'>): Layering {
  const layers = config.layers.map((l, rank) => ({ name: l.name, rank, matcher: ignore().add(l.paths) }));
  return {
    source: 'configured',
    layers: layers.map(({ name, rank }) => ({ name, rank })),
    layerOf: (file) => {
      const hit = layers.find((l) => l.matcher.ignores(file));
      return hit ? { name: hit.name, rank: hit.rank } : null;
    },
  };
}

// Layers the workspace appears to use, from the directory names of its source files.
export function inferLayering(sourceFiles: readonly string[]): Layering {
  const counts = new Map<string, number>();
  for (const file of sourceFiles) {
    const layer = inferredLayerOf(file);
    if (layer) counts.set(layer.name, (counts.get(layer.name) ?? 0) + 1);
  }
  const present = INFERRED.filter((l) => (counts.get(l.name) ?? 0) >= MIN_FILES_PER_LAYER);
  if (present.length < 2) return noLayering();
  const rankOf = (name: string): number | undefined => present.find((l) => l.name === name)?.rank;
  return {
    source: 'inferred',
    layers: present.map(({ name, rank }) => ({ name, rank })),
    layerOf: (file) => {
      const layer = inferredLayerOf(file);
      return layer && rankOf(layer.name) !== undefined ? layer : null;
    },
    serviceRank: rankOf('application'),
    dataRank: rankOf('data'),
    presentationRank: rankOf('presentation'),
  };
}

export function layeringFor(config: Pick<MaturityConfig, 'layers'>, sourceFiles: readonly string[]): Layering {
  return config.layers.length > 0 ? configuredLayering(config) : inferLayering(sourceFiles);
}

// Layer names that are present in the file list, for the classifier (it only needs to know that layering is visible).
export function layerNamesIn(sourceFiles: readonly string[]): string[] {
  return [...new Set(sourceFiles.map(inferredLayerOf).filter((l): l is Layer => l !== null).map((l) => l.name))].sort();
}
