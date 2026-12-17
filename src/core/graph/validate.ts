import { GRAPH_JSON_SCHEMA, GRAPH_SCHEMA, GRAPH_SCHEMA_VERSION, type GraphDocument } from './schema.js';

type Json = unknown;
type Rec = Record<string, unknown>;
const isRec = (v: Json): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

// A validator for the subset of JSON Schema that GRAPH_JSON_SCHEMA uses (type, const, enum, pattern, minimum, maximum, minItems,
// required, properties, items, $ref into #/$defs). It exists so that the schema is checked by this tool without a new dependency, and
// so that `guardian graph validate` can check a file written by another tool. Returns the problems found, at most `limit`.
export function validateAgainstSchema(value: Json, schema: Rec = GRAPH_JSON_SCHEMA as unknown as Rec, limit = 50): string[] {
  const problems: string[] = [];
  const defs = (schema.$defs ?? {}) as Rec;
  const fail = (at: string, why: string): void => {
    if (problems.length < limit) problems.push(`${at || '(root)'}: ${why}`);
  };

  const check = (v: Json, s: Rec, at: string): void => {
    if (problems.length >= limit) return;
    if (typeof s.$ref === 'string') {
      const target = defs[s.$ref.replace('#/$defs/', '')];
      if (!isRec(target)) return fail(at, `unknown schema reference ${s.$ref}`);
      return check(v, target, at);
    }
    if ('const' in s && v !== s.const) return fail(at, `must be ${JSON.stringify(s.const)}`);
    if (Array.isArray(s.enum) && !s.enum.includes(v)) return fail(at, `must be one of ${s.enum.join(', ')}`);
    const type = s.type as string | undefined;
    if (type === 'object') {
      if (!isRec(v)) return fail(at, 'must be an object');
      for (const key of (s.required as string[] | undefined) ?? []) if (!(key in v)) fail(`${at}.${key}`, 'is required');
      const props = (s.properties ?? {}) as Record<string, Rec>;
      for (const [key, sub] of Object.entries(props)) if (key in v && v[key] !== undefined) check(v[key], sub, `${at}.${key}`);
      if (isRec(s.additionalProperties)) for (const [key, item] of Object.entries(v)) if (!(key in props)) check(item, s.additionalProperties, `${at}.${key}`);
    } else if (type === 'array') {
      if (!Array.isArray(v)) return fail(at, 'must be an array');
      if (typeof s.minItems === 'number' && v.length < s.minItems) fail(at, `must have at least ${s.minItems} item(s)`);
      if (isRec(s.items)) for (let i = 0; i < v.length && problems.length < limit; i++) check(v[i], s.items, `${at}[${i}]`);
    } else if (type === 'string') {
      if (typeof v !== 'string') return fail(at, 'must be a string');
      if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(v)) fail(at, `must match ${s.pattern}`);
    } else if (type === 'integer' || type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (type === 'integer' && !Number.isInteger(v))) return fail(at, `must be ${type === 'integer' ? 'an integer' : 'a number'}`);
      if (typeof s.minimum === 'number' && v < s.minimum) fail(at, `must be at least ${s.minimum}`);
      if (typeof s.maximum === 'number' && v > s.maximum) fail(at, `must be at most ${s.maximum}`);
    } else if (type === 'boolean') {
      if (typeof v !== 'boolean') fail(at, 'must be a boolean');
    }
  };

  check(value, schema, '');
  return problems;
}

// What the JSON Schema cannot say: ids are unique, every reference points at something, and the sections that are sorted are sorted.
export function checkGraphDocument(doc: GraphDocument): string[] {
  const problems: string[] = [];
  const add = (message: string): void => void (problems.length < 100 && problems.push(message));
  if (doc.schema !== GRAPH_SCHEMA) add(`schema is ${String(doc.schema)}, expected ${GRAPH_SCHEMA}`);
  if (doc.schemaVersion.split('.')[0] !== GRAPH_SCHEMA_VERSION.split('.')[0]) add(`schemaVersion ${doc.schemaVersion} has another major version than ${GRAPH_SCHEMA_VERSION}`);

  const unique = (what: string, ids: readonly string[]): Set<string> => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) add(`${what} id ${id} is not unique`);
      seen.add(id);
    }
    return seen;
  };
  const nodeIds = unique('node', doc.nodes.map((n) => n.id));
  unique('edge', doc.edges.map((e) => e.id));
  const groupIds = unique('group', doc.groups.map((g) => g.id));
  const findingIds = unique('finding', doc.findings.map((f) => f.id));
  unique('dead', doc.dead.map((d) => d.id));
  unique('duplicate', doc.duplicates.map((d) => d.id));
  unique('cycle', doc.cycles.map((c) => c.id));
  unique('function', doc.complexity.functions.map((f) => f.id));
  unique('hotspot', doc.hotspots.map((h) => h.id));

  for (const e of doc.edges) {
    if (!nodeIds.has(e.source)) add(`edge ${e.id} starts at ${e.source}, which is not a node`);
    if (!nodeIds.has(e.target)) add(`edge ${e.id} ends at ${e.target}, which is not a node`);
  }
  for (const n of doc.nodes) {
    if (n.module && !groupIds.has(n.module)) add(`node ${n.id} is in ${n.module}, which is not a group`);
    if (n.package && !groupIds.has(n.package)) add(`node ${n.id} is in ${n.package}, which is not a group`);
  }
  for (const e of doc.moduleEdges) if (!groupIds.has(e.source) || !groupIds.has(e.target)) add(`module edge ${e.source} -> ${e.target} names a group that does not exist`);
  const truncated = Object.values(doc.metrics.sections).some((s) => s.included < s.total) || doc.options.filter !== undefined;
  if (!truncated) {
    for (const d of doc.dead) if (d.findingId && !findingIds.has(d.findingId)) add(`dead item ${d.id} refers to finding ${d.findingId}, which is not in the document`);
    for (const c of doc.duplicates) if (!findingIds.has(c.findingId)) add(`duplicate cluster ${c.id} refers to finding ${c.findingId}, which is not in the document`);
  }
  // The edge figures describe the whole analysis: they must add up, and in an unfiltered document they must match the list itself.
  const em = doc.metrics.edges;
  const kindSum = Object.values(em.byKind).reduce((a, b) => a + b, 0);
  if (kindSum !== em.total) add(`metrics.edges.byKind adds up to ${kindSum}, but metrics.edges.total is ${em.total}`);
  if (doc.options.filter === undefined) {
    if (em.total !== doc.edges.length) add(`metrics.edges.total is ${em.total}, but the document has ${doc.edges.length} edges`);
    for (const [kind, n] of Object.entries(em.byKind)) {
      const actual = doc.edges.filter((e) => e.kind === kind).length;
      if (actual !== n) add(`metrics.edges.byKind.${kind} is ${n}, but the document has ${actual} edges of that kind`);
    }
  }
  for (const e of doc.edges) if (e.via !== undefined && e.kind !== 'external' && e.kind !== 'unresolved') add(`edge ${e.id} has via but is not an external or unresolved edge`);
  for (const f of doc.complexity.functions) if (!nodeIds.has(f.node)) add(`function ${f.id} refers to node ${f.node}, which does not exist`);
  for (const h of doc.hotspots) if (!nodeIds.has(h.node)) add(`hotspot ${h.id} refers to node ${h.node}, which does not exist`);
  for (const c of doc.duplicates) if (c.members.length < 2) add(`duplicate cluster ${c.id} has fewer than two members`);

  const sorted = (what: string, items: readonly string[]): void => {
    for (let i = 1; i < items.length; i++) if (items[i - 1] > items[i]) return add(`${what} are not in sorted order (at ${items[i]})`);
  };
  sorted('file nodes', doc.nodes.filter((n) => n.kind === 'file').map((n) => n.id));
  sorted('groups of one kind', doc.groups.filter((g) => g.kind === 'module').map((g) => g.id));
  return problems;
}
