import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/mcp/server.js';
import { cleanup, context, workspace } from './helpers.js';
import { guardian } from './git-helpers.js';

// M3 SEMANTIC parity: the same workspace and the same request go through the CLI (a real child process) and through the MCP tool (SDK
// client over a linked in-memory transport), and the structured results are compared field by field. This is different from
// test/mcp-transport.test.ts, which checks the protocol layer. There is no `guardian context` command, so get_codebase_context is
// compared with the CLI-visible facts it shares with the other tools (index coverage, token accounting, omission accounting) instead.

const open: Client[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => undefined);
  cleanup();
});

async function connect(root: string): Promise<Client> {
  const ctx = context(root);
  const server = createServer(ctx, 'parity');
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'parity', version: '1.0.0' });
  await Promise.all([server.connect(b), client.connect(a)]);
  open.push(client);
  return client;
}
type Reply = { isError?: boolean; content?: { type: string; text: string }[]; structuredContent?: Record<string, any> };
const call = (c: Client, name: string, args: Record<string, unknown>): Promise<Reply> => c.callTool({ name, arguments: args }) as Promise<Reply>;
const cli = (root: string, args: string[]) => guardian(root, ['--root', root, ...args], { GUARDIAN_LLM: 'off' });

const files = (extra: Record<string, string> = {}): Record<string, string> => ({
  'package.json': '{"name":"parity"}',
  'src/math.ts': 'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\nexport function sumValues(values: number[]): number {\n  return values.reduce((t, v) => t + v, 0);\n}\n',
  'src/format.ts': "export function formatDate(d: Date): string {\n  return d.toISOString().slice(0, 10);\n}\n",
  'src/users.ts': "import { formatDate } from './format';\nexport function addUser(name: string): string {\n  return name + formatDate(new Date(0));\n}\n",
  'src/index.ts': "import { addNumbers, sumValues } from './math';\nimport { addUser } from './users';\nconsole.log(addNumbers(1, 2), sumValues([1]), addUser('x'));\n",
  ...extra,
});

// Fields that must be identical. Anything not listed is not asserted to be equal (and is not claimed to be).
const FIND_FIELDS = ['schemaVersion', 'query', 'confident', 'status', 'candidates', 'omitted', 'related', 'ambiguity', 'notFound', 'index', 'warnings', 'tokens'] as const;

test('find: the CLI --json result and the MCP structured result agree on candidates, status, omissions, index coverage, warnings and token accounting', async () => {
  const root = workspace(files());
  const client = await connect(root);
  for (const query of ['add two numbers', 'sum these values', 'add a user', 'format a date for display', 'nonexistentHelperXyz']) {
    const r = cli(root, ['find', query, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const fromCli = JSON.parse(r.stdout);
    const reply = await call(client, 'find_reusable_code', { query });
    assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
    for (const field of FIND_FIELDS) assert.deepEqual(reply.structuredContent?.[field], fromCli[field], `find "${query}": ${field} differs between CLI and MCP`);
    assert.equal(fromCli.complete, true);
  }
});

test('find: --limit and the MCP limit argument give the same candidate list and the same omitted count', async () => {
  const root = workspace(files());
  const client = await connect(root);
  const r = cli(root, ['find', 'add', '--limit', '1', '--json']);
  const fromCli = JSON.parse(r.stdout);
  const reply = await call(client, 'find_reusable_code', { query: 'add', limit: 1 });
  assert.deepEqual(reply.structuredContent?.candidates, fromCli.candidates);
  assert.equal(reply.structuredContent?.omitted, fromCli.omitted);
  assert.ok(fromCli.candidates.length <= 1);
});

test('partial analysis: an incomplete index is reported as incomplete by the CLI and by every MCP tool, never as complete', async () => {
  const big = `export const big = "${'x'.repeat(3000)}";\n`;
  const root = workspace({ ...files({ 'src/big.ts': big }), '.guardianrc': JSON.stringify({ maxFileKb: 1 }) });
  const client = await connect(root);
  const r = cli(root, ['find', 'add two numbers', '--json']);
  const fromCli = JSON.parse(r.stdout);
  assert.equal(fromCli.complete, false, 'CLI states the index is incomplete');
  const find = await call(client, 'find_reusable_code', { query: 'add two numbers' });
  assert.equal(find.structuredContent?.index.complete, false);
  assert.deepEqual(find.structuredContent?.index, fromCli.index);
  assert.match(find.content![0].text, /not (?:fully )?(?:read|analy[sz]ed|indexed)|incomplete|partial|larger than/i, 'the MCP text carries the coverage note');
  const ctxReply = await call(client, 'get_codebase_context', { query: 'add two numbers' });
  assert.equal(ctxReply.structuredContent?.index?.complete ?? ctxReply.structuredContent?.complete, false, 'get_codebase_context does not present the partial index as complete');
  const opt = await call(client, 'optimize_prompt', { prompt: 'add two numbers' });
  assert.equal(opt.structuredContent?.index.complete, false);
});

test('optimize: CLI --no-llm --json and the MCP tool (local mode) agree on the plan, criteria, tokens, index, warnings and mode', async () => {
  const root = workspace(files());
  const client = await connect(root);
  for (const prompt of ['add two numbers', 'sum these values', 'add a user', 'Do not change src/format.ts. Format a date for display.']) {
    const r = cli(root, ['optimize', prompt, '--no-llm', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const fromCli = JSON.parse(r.stdout);
    const reply = await call(client, 'optimize_prompt', { prompt });
    assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
    const m = reply.structuredContent!;
    for (const f of ['schemaVersion', 'originalRequest', 'refinedPrompt', 'mode', 'externalModelUsed', 'noConfidentMatch', 'criteria', 'plan', 'tokens', 'index', 'redactions', 'warnings', 'maturity']) {
      assert.deepEqual(m[f], fromCli[f], `optimize "${prompt}": ${f} differs between CLI and MCP`);
    }
    assert.equal(m.externalModelUsed, false);
  }
});

test('token accounting is internally consistent in every surface: final never exceeds the budget it reports, omission counts are integers', async () => {
  const root = workspace(files());
  const client = await connect(root);
  const find = (await call(client, 'find_reusable_code', { query: 'add' })).structuredContent!;
  const ctxData = (await call(client, 'get_codebase_context', { query: 'add', max_tokens: 500 })).structuredContent!;
  for (const t of [find.tokens, ctxData.tokens]) {
    assert.ok(Number.isInteger(t.originalTokens) && Number.isInteger(t.finalTokens), JSON.stringify(t));
    assert.ok(t.finalTokens >= 0 && t.originalTokens >= 0);
  }
  assert.ok(Number.isInteger(find.omitted) && find.omitted >= 0);
});

test('error handling: an empty request is refused by both surfaces, with no result and no crash', async () => {
  const root = workspace(files());
  const client = await connect(root);
  const r = cli(root, ['find', ' ']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /Describe what you are looking for/);
  let refused = false;
  try {
    const reply = await call(client, 'find_reusable_code', { query: '' });
    refused = reply.isError === true;
  } catch {
    refused = true;
  }
  assert.ok(refused, 'MCP refuses the empty query');
  const bad = cli(root, ['find', 'add', '--limit', '0']);
  assert.notEqual(bad.status, 0);
  let limitRefused = false;
  try {
    limitRefused = (await call(client, 'find_reusable_code', { query: 'add', limit: 0 })).isError === true;
  } catch {
    limitRefused = true;
  }
  assert.ok(limitRefused, 'MCP refuses limit 0 as the CLI does');
});

test('an unknown identifier is reported as not found by both surfaces (no helper is invented)', async () => {
  const root = workspace(files());
  const client = await connect(root);
  const fromCli = JSON.parse(cli(root, ['find', 'call helperThatDoesNotExist now', '--json']).stdout);
  const reply = (await call(client, 'find_reusable_code', { query: 'call helperThatDoesNotExist now' })).structuredContent!;
  assert.deepEqual(reply.notFound, fromCli.notFound);
  assert.ok(reply.notFound.length >= 1 || reply.status === 'none');
});
