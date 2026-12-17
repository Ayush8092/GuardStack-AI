import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PROFILE_GUIDANCE } from '../src/core/maturity/guidance.js';
import type { MaturityProfile } from '../src/core/maturity/types.js';
import { createServer } from '../src/mcp/server.js';
import { guardian, repo, stage } from './git-helpers.js';
import { cleanup, context } from './helpers.js';
import * as F from './fixtures/maturity.js';

// Milestone 4: the same workspace must read the same on every public surface that exposes maturity.
//
//   exposes maturity (structured + readable):  guardian scan, guardian maturity, guardian check, guardian guard, guardian optimize,
//                                              MCP get_codebase_context, MCP optimize_prompt
//   exposes maturity (readable only):          MCP validate_rules (its reply is text; the structured form is `guardian check --json`)
//   deliberately does NOT expose maturity:     guardian find / MCP find_reusable_code (retrieval of existing code; the profile does not
//                                              change what exists), guardian doctor, guardian hook *
// The last group is asserted below so that "not exposed" stays a decision and cannot become an accident in either direction.

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => undefined);
  cleanup();
});

type Reply = { isError?: boolean; content?: { type: string; text: string }[]; structuredContent?: Record<string, any> };

async function connect(root: string): Promise<Client> {
  const server = createServer(context(root), 'surfaces');
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'surfaces', version: '1.0.0' });
  await Promise.all([server.connect(b), client.connect(a)]);
  open.push(client);
  return client;
}
const call = (c: Client, name: string, args: Record<string, unknown>): Promise<Reply> => c.callTool({ name, arguments: args }) as Promise<Reply>;
const cli = (root: string, args: string[]) => guardian(root, ['--root', root, ...args], { GUARDIAN_LLM: 'off' });
const json = (root: string, args: string[]): any => {
  const r = cli(root, args);
  assert.ok(r.status === 0 || r.status === 1, `${args.join(' ')}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
const text = (reply: Reply): string => (reply.content ?? []).map((c) => c.text).join('\n');

// The profile facts every surface that carries a full structured record must agree on.
type Facts = { profile: MaturityProfile; mode: string; confidence: string; detected: MaturityProfile };

const NEW_FILE = "export function slugify(input: string): string {\n  return input.trim().toLowerCase().split(' ').join('-');\n}\n";

async function allSurfaces(root: string): Promise<Record<string, Facts>> {
  const client = await connect(root);
  const scan = json(root, ['scan', '--json']).maturity;
  const shown = json(root, ['maturity', '--json']);
  const optimize = json(root, ['optimize', 'add a new helper to format money', '--no-llm', '--json']).maturity;
  const mcpContext = (await call(client, 'get_codebase_context', { query: 'format money' })).structuredContent?.maturity;
  const mcpOptimize = (await call(client, 'optimize_prompt', { prompt: 'add a new helper to format money' })).structuredContent?.maturity;
  const pick = (m: any): Facts => ({ profile: m.profile, mode: m.mode, confidence: m.confidence, detected: m.detected });
  return { scan: pick(scan), maturity: pick(shown), optimize: pick(optimize), mcpContext: pick(mcpContext), mcpOptimize: pick(mcpOptimize) };
}

async function gate(root: string): Promise<{ check: any; guard: any }> {
  stage(root, 'src/utils/slug.ts', NEW_FILE);
  return { check: json(root, ['check', '--staged', '--json']), guard: json(root, ['guard', '--staged', '--json']) };
}

test('automatic mode: scan, maturity, optimize and both MCP tools report the same profile, mode, confidence and detected profile', async () => {
  const root = repo(F.modular.tree);
  const facts = await allSurfaces(root);
  const first = facts.scan;
  assert.equal(first.profile, 'established');
  assert.equal(first.mode, 'auto');
  assert.equal(first.detected, 'established');
  for (const [surface, f] of Object.entries(facts)) assert.deepEqual(f, first, `${surface} disagrees with scan`);
});

test('automatic mode: check and guard judge a change under the same profile and confidence the other surfaces report for the base commit', async () => {
  const root = repo(F.modular.tree);
  const base = (await allSurfaces(root)).scan;
  const { check, guard } = await gate(root);
  for (const [surface, m] of [['check', check.maturity], ['guard', guard.maturity]] as const) {
    assert.ok(m, `${surface} carries maturity`);
    assert.equal(m.profile, base.profile, surface);
    assert.equal(m.mode, base.mode, surface);
    assert.equal(m.confidence, base.confidence, surface);
    assert.equal(typeof m.note, 'string');
  }
  assert.deepEqual(check.maturity, guard.maturity, 'check and guard describe the same decision identically');
});

test('manual override: every surface honours maturity.profile, and each still says what detection would have chosen', async () => {
  const root = repo({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'bootstrap' } }) });
  const facts = await allSurfaces(root);
  for (const [surface, f] of Object.entries(facts)) {
    assert.equal(f.profile, 'bootstrap', surface);
    assert.equal(f.mode, 'override', surface);
    assert.equal(f.detected, 'established', `${surface} still reports the automatic classification`);
  }
  const { check, guard } = await gate(root);
  for (const m of [check.maturity, guard.maturity]) {
    assert.equal(m.profile, 'bootstrap');
    assert.equal(m.mode, 'override');
  }
  const scan = json(root, ['scan', '--json']).maturity;
  assert.ok(scan.warnings.length > 0, 'a profile looser than the evidence is flagged');
  assert.match(scan.warnings.join(' '), /evidence reads as established/);
});

test('manual override upward is flagged too, and the other surfaces carry the same warning', async () => {
  const root = repo({ ...F.minimalTs.tree, '.guardianrc': JSON.stringify({ maturity: { profile: 'established' } }) });
  const client = await connect(root);
  const scan = json(root, ['scan', '--json']).maturity;
  const mcp = (await call(client, 'get_codebase_context', {})).structuredContent?.maturity;
  assert.equal(scan.profile, 'established');
  assert.equal(scan.detected, 'bootstrap');
  assert.deepEqual(mcp.warnings, scan.warnings);
  assert.match(scan.warnings.join(' '), /more mature workspace than the one that was found/);
});

test('a partial index lowers confidence on every surface and the limitation is not dropped', async () => {
  const root = repo({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maxFiles: 8 }) });
  const facts = await allSurfaces(root);
  assert.notEqual(facts.scan.confidence, 'high');
  for (const [surface, f] of Object.entries(facts)) assert.deepEqual(f, facts.scan, `${surface} reads the partial index differently from scan`);

  const scan = json(root, ['scan', '--json']);
  assert.equal(scan.complete, false);
  assert.match(scan.maturity.limitations.join(' '), /did not read the whole repository/);
  const mcp = (await call(await connect(root), 'get_codebase_context', {})).structuredContent?.maturity;
  assert.deepEqual(mcp.limitations, scan.maturity.limitations);

  // check and guard classify the BASE COMMIT after restoring every tracked file from git (up to the file limit), so they can read more of
  // the base than a truncated working-tree scan did. The contract is therefore: never above medium while the run is partial, never below
  // what the truncated scan could establish, and identical between check and guard.
  const { check, guard } = await gate(root);
  const rank = { low: 0, medium: 1, high: 2 } as const;
  for (const m of [check.maturity, guard.maturity]) {
    assert.ok(rank[m.confidence as keyof typeof rank] >= rank[facts.scan.confidence as keyof typeof rank], 'not lower than the truncated scan');
    assert.notEqual(m.confidence, 'high', 'a partial run never reports high confidence');
  }
  // Because the base commit is read back in full, check and guard give the profile an UNRESTRICTED scan of the same commit gives, even
  // though the truncated scan above saw only part of the repository (and says so through its lowered confidence and its limitation).
  const unrestricted = json(repo(F.modular.tree), ['scan', '--json']).maturity;
  assert.equal(check.maturity.profile, unrestricted.profile);
  assert.equal(guard.maturity.profile, unrestricted.profile);
  assert.deepEqual(check.maturity, guard.maturity);
  assert.equal(check.partial, true, 'a partial index never yields a complete validation');
  assert.equal(guard.partial, true);
  assert.ok(guard.partialReasons.length > 0);
});

test('structured and readable output agree on every surface that has both', async () => {
  const root = repo(F.modular.tree);
  const facts = (await allSurfaces(root)).scan;
  const upper = facts.profile.toUpperCase();

  const scan = cli(root, ['scan']);
  assert.match(scan.stdout, new RegExp(`Workspace maturity: ${facts.profile} \\(detected, ${facts.confidence} confidence\\)`));

  const shown = cli(root, ['maturity']);
  assert.match(shown.stdout, new RegExp(`Workspace maturity: ${upper} \\(detected automatically\\)`));
  assert.match(shown.stdout, new RegExp(`Confidence: ${facts.confidence}; score ${json(root, ['maturity', '--json']).score}/100`));
  assert.match(shown.stdout, /Limits of this classification:/);

  stage(root, 'src/utils/slug.ts', NEW_FILE);
  assert.match(cli(root, ['check', '--staged']).stdout, new RegExp(`Workspace maturity: ${facts.profile}`));
  const guard = cli(root, ['guard', '--staged']);
  assert.match(guard.stdout, new RegExp(`Workspace maturity: ${facts.profile} \\(detected at the base commit; ${facts.confidence} confidence\\)`));

  const client = await connect(root);
  const mcpContext = await call(client, 'get_codebase_context', { query: 'format money' });
  assert.match(text(mcpContext), new RegExp(`Workspace maturity is ${facts.profile} \\(detected, ${facts.confidence} confidence\\)`));
  const validate = await call(client, 'validate_rules', {});
  assert.match(text(validate), new RegExp(`Workspace maturity: ${facts.profile}`));
});

test('recommendations follow the active profile on optimize and MCP, and never quote the guidance of another profile', async () => {
  const lineOf = (p: MaturityProfile): string => PROFILE_GUIDANCE[p][0];
  for (const profile of ['growth', 'established'] as const) {
    const root = repo({ ...F.modular.tree, '.guardianrc': JSON.stringify({ maturity: { profile } }) });
    const prompt = cli(root, ['optimize', 'add a new helper to format money', '--no-llm']).stdout;
    const mcpPrompt = text(await call(await connect(root), 'optimize_prompt', { prompt: 'add a new helper to format money' }));
    const mcpContext = text(await call(await connect(root), 'get_codebase_context', { query: 'format money' }));
    for (const [surface, body] of [['optimize', prompt], ['optimize_prompt', mcpPrompt], ['get_codebase_context', mcpContext]] as const) {
      assert.ok(body.includes(`Workspace maturity is ${profile}`), `${surface} names the ${profile} profile`);
      for (const other of ['bootstrap', 'growth', 'established'] as const) {
        if (other === profile) continue;
        assert.ok(!body.includes(lineOf(other)), `${surface} under ${profile} must not carry the ${other} guidance`);
      }
    }
  }
  const bootstrap = repo({ ...F.minimalTs.tree });
  const body = cli(bootstrap, ['optimize', 'add a greeting', '--no-llm']).stdout;
  assert.ok(!body.includes(PROFILE_GUIDANCE.established[0]), 'a bootstrap workspace is not told to preserve an established architecture');
  assert.ok(!body.includes(PROFILE_GUIDANCE.growth[0]));
});

test('no surface invents information it does not have: an empty repository has no layers, barrels or shared modules to cite', async () => {
  const root = repo(F.empty.tree);
  const client = await connect(root);
  const mcp = await call(client, 'get_codebase_context', {});
  const body = text(mcp);
  assert.equal(mcp.structuredContent?.maturity.profile, 'bootstrap');
  assert.ok(!/Layers \(/.test(body) && !/public entry point/.test(body) && !/Shared modules used across modules/.test(body), 'no architecture is claimed when none exists');
  const scan = json(root, ['scan', '--json']).maturity;
  assert.equal(scan.profile, 'bootstrap');
  assert.ok(scan.limitations.length > 0, 'the limits are stated even for an empty repository');
});

test('surfaces that deliberately omit maturity keep omitting it (find, MCP find_reusable_code, validate_rules structure)', async () => {
  const root = repo(F.modular.tree);
  const find = json(root, ['find', 'format money', '--json']);
  assert.ok(!('maturity' in find), 'guardian find does not carry maturity');
  const client = await connect(root);
  const mcpFind = await call(client, 'find_reusable_code', { query: 'format money' });
  assert.ok(!('maturity' in (mcpFind.structuredContent ?? {})), 'find_reusable_code does not carry maturity');
  const validate = await call(client, 'validate_rules', {});
  assert.equal(validate.structuredContent, undefined, 'validate_rules replies with text only; guardian check --json is the structured form');
});

test('check and guard without any git history say so instead of inventing a base profile', () => {
  const plain = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'guardian-nogit-'));
  try {
    fs.writeFileSync(path.join(plain, 'a.ts'), 'export const a = 1;\n');
    const guard = cli(plain, ['guard', '--staged', '--json']);
    assert.equal(guard.status, 2, 'guard cannot judge new findings without git history');
    assert.equal(guard.stdout.trim(), '', 'no verdict and no maturity record are printed');
    const check = JSON.parse(cli(plain, ['check', '--json']).stdout);
    assert.equal(check.scope, 'workspace', 'check falls back to classifying the workspace itself and says why');
    assert.ok(check.fallback, 'the reason is given');
    assert.equal(check.maturity.profile, 'bootstrap', 'the workspace is classified from what is there');
    assert.equal(check.partial, false);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});
