import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_LINE_BYTES, classifyLine, createLifecycle, createMalformedResponder, type RpcError } from '../src/mcp/lifecycle.js';

const make = (overrides: Partial<Parameters<typeof createLifecycle>[0]> = {}) => {
  const calls: string[] = [];
  const exits: number[] = [];
  const lifecycle = createLifecycle({
    closeServer: () => { calls.push('server'); },
    closeDb: () => { calls.push('db'); },
    terminateChildren: () => { calls.push('children'); },
    exit: (code) => { exits.push(code); },
    graceMs: 30,
    hardMs: 500,
    ...overrides,
  });
  return { lifecycle, calls, exits };
};

test('shutdown runs in order, once, and exits with the first code', async () => {
  const { lifecycle, calls, exits } = make();
  assert.equal(lifecycle.state(), 'starting');
  lifecycle.markReady();
  assert.equal(lifecycle.state(), 'ready');
  await Promise.all([lifecycle.shutdown('a', 0), lifecycle.shutdown('b', 1)]);
  await lifecycle.shutdown('c', 1);
  assert.deepEqual(calls, ['children', 'server', 'children', 'db']);
  assert.deepEqual(exits, [0]);
  assert.equal(lifecycle.state(), 'closed');
  assert.equal(lifecycle.isClosing(), true);
});

test('a server that never closes does not block the cache or the exit', async () => {
  const { lifecycle, calls, exits } = make({ closeServer: () => new Promise<void>(() => undefined) });
  await lifecycle.shutdown('stuck', 0);
  assert.ok(calls.includes('db'));
  assert.deepEqual(exits, [0]);
});

test('a failing step is survived: the later steps and the exit still happen', async () => {
  const { lifecycle, calls, exits } = make({ closeServer: () => { throw new Error('transport'); }, terminateChildren: () => { throw new Error('git'); } });
  await lifecycle.shutdown('x', 0);
  assert.ok(calls.includes('db'));
  assert.deepEqual(exits, [0]);
});

test('fail exits non-zero', async () => {
  const errors: unknown[][] = [];
  const { lifecycle, exits } = make({ log: { info: () => undefined, error: (...a) => { errors.push(a); } } });
  await lifecycle.fail('Uncaught exception', new Error('x'));
  assert.deepEqual(exits, [1]);
  assert.equal(errors.length, 1);
});

test('text that is not JSON gets a parse error with a null id', () => {
  assert.deepEqual(classifyLine('{"jsonrpc":'), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the message is not valid JSON' } });
});

test('JSON that is not a valid request gets -32600, with the id when it can be read', () => {
  assert.equal(classifyLine('[1,2]')?.error.code, -32600);
  assert.equal(classifyLine('42')?.error.code, -32600);
  const noVersion = classifyLine('{"id":7,"method":"tools/list"}');
  assert.equal(noVersion?.id, 7);
  assert.equal(noVersion?.error.code, -32600);
  const noMethod = classifyLine('{"jsonrpc":"2.0","id":"a"}');
  assert.equal(noMethod?.id, 'a');
  const badId = classifyLine('{"jsonrpc":"2.0","id":{},"method":"x"}');
  assert.equal(badId?.id, null);
  const badParams = classifyLine('{"jsonrpc":"2.0","id":3,"method":"x","params":5}');
  assert.deepEqual([badParams?.id, badParams?.error.code], [3, -32602]);
});

test('valid messages, notifications, responses and blank lines get no extra answer', () => {
  for (const ok of ['{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}', '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":1,"result":{}}', '', '   ', '{"jsonrpc":"2.0","method":"notifications/x","params":5}']) assert.equal(classifyLine(ok), null, ok);
});

test('the responder reassembles split chunks, answers each bad line once and survives an oversized line', () => {
  const out: RpcError[] = [];
  const feed = createMalformedResponder((m) => out.push(m), 64);
  feed('{"jsonrpc":"2.0","id":1,"met');
  feed('hod":"ping"}\nnot json\n{"jsonrpc":"2.0","id":2,"method":"ping"}\r\n');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.error.code, -32700);
  feed('x'.repeat(200));
  feed('x'.repeat(200));
  assert.equal(out.length, 2, 'the oversized line is answered once');
  assert.equal(out[1]?.error.code, -32600);
  feed('tail\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n');
  assert.equal(out.length, 2, 'the rest of the oversized line is discarded, the next line is processed normally');
  feed(Buffer.from('oops\n'));
  assert.equal(out.length, 3);
});

// ---- agreement with the SDK's real parser ------------------------------------------------------------------------------------------
// The SDK's stdio transport calls deserializeMessage() and reports a rejected line only through onerror. For every line:
//   - the SDK accepts it      -> classifyLine must stay silent (otherwise the client gets two answers);
//   - the SDK rejects a request that has an id -> classifyLine must answer it (otherwise the client waits forever).
import { deserializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';

const sdkAccepts = (line: string): boolean => {
  try {
    deserializeMessage(line.replace(/\r$/, ''));
    return true;
  } catch {
    return false;
  }
};
const isRequestWithId = (line: string): boolean => {
  try {
    const v = JSON.parse(line) as Record<string, unknown>;
    return typeof v === 'object' && v !== null && !Array.isArray(v) && typeof v.method === 'string' && 'id' in v;
  } catch {
    return false;
  }
};
const agreement = (line: string): string | null => {
  const answer = classifyLine(line);
  if (line.trim() === '') return answer === null ? null : 'blank line answered';
  if (sdkAccepts(line) && answer !== null) return `double reply for ${line.slice(0, 80)}`;
  if (!sdkAccepts(line) && isRequestWithId(line) && answer === null) return `request left unanswered: ${line.slice(0, 80)}`;
  return null;
};

test('shapes the SDK rejects but a hand-written check accepted are now answered (array params, fractional id, bad _meta, request with result)', () => {
  const lines = [
    '{"jsonrpc":"2.0","id":1,"method":"x","params":[1,2]}',
    '{"jsonrpc":"2.0","id":1.5,"method":"x"}',
    '{"jsonrpc":"2.0","id":1,"method":"x","params":{"_meta":5}}',
    '{"jsonrpc":"2.0","id":1,"method":"x","params":{"_meta":{"progressToken":true}}}',
    '{"jsonrpc":"2.0","id":1,"method":"x","result":{}}',
  ];
  for (const line of lines) {
    assert.equal(sdkAccepts(line), false, `precondition: the SDK rejects ${line}`);
    const answer = classifyLine(line);
    assert.ok(answer, `answered: ${line}`);
    assert.equal(answer.id, line.includes('1.5') ? null : 1, line);
    assert.ok([-32600, -32602].includes(answer.error.code), line);
  }
});

test('classifyLine and the SDK parser agree on a corpus of valid, invalid and mutated messages (deterministic)', () => {
  const corpus: unknown[] = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'x', arguments: {} } },
    { jsonrpc: '2.0', id: 0, method: 'x' },
    { jsonrpc: '2.0', id: -1, method: 'x' },
    { jsonrpc: '2.0', id: null, method: 'x' },
    { jsonrpc: '2.0', id: true, method: 'x' },
    { jsonrpc: '2.0', id: {}, method: 'x' },
    { jsonrpc: '2.0', id: '', method: 'x' },
    { jsonrpc: '2.0', id: 1, method: '' },
    { jsonrpc: '2.0', id: 1, method: 5 },
    { jsonrpc: '2.0', id: 1, method: 'x', params: null },
    { jsonrpc: '2.0', id: 1, method: 'x', params: 'text' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/x', params: [] },
    { jsonrpc: '2.0', method: 'notifications/x', params: 5 },
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 1, result: 5 },
    { jsonrpc: '2.0', id: 1, result: null },
    { jsonrpc: '2.0', id: 1, error: { code: 1, message: 'm' } },
    { jsonrpc: '2.0', id: 1, error: { code: 'x', message: 'm' } },
    { jsonrpc: '2.0', id: 1, error: 5 },
    { jsonrpc: '2.0', error: { code: 1, message: 'm' } },
    { jsonrpc: '2.0', id: 1 },
    { jsonrpc: '1.0', id: 1, method: 'x' },
    { id: 1, method: 'x' },
    { jsonrpc: '2.0', id: 7.0, method: 'x' },
    { jsonrpc: '2.0', id: 2 ** 60, method: 'x' },
  ];
  const lines: string[] = [...corpus.map((c) => JSON.stringify(c)), '[]', '[{"jsonrpc":"2.0","id":1,"method":"x"}]', 'null', '5', '"s"', 'true', '{}', '{', '{"jsonrpc":"2.0","id":1,"method":"x"', 'not json', '', '   '];
  // Deterministic mutations: drop one key, or replace one value, of each object in the corpus.
  const values: unknown[] = [null, 0, 1.5, -3, 'text', '', true, [], [1], {}, { _meta: 1 }, { a: 1 }];
  for (const item of corpus) {
    if (typeof item !== 'object' || item === null) continue;
    for (const key of Object.keys(item)) {
      const without = { ...(item as Record<string, unknown>) };
      delete without[key];
      lines.push(JSON.stringify(without));
      for (const value of values) lines.push(JSON.stringify({ ...(item as Record<string, unknown>), [key]: value }));
    }
  }
  assert.ok(lines.length > 400, `corpus size ${lines.length}`);
  const problems = lines.map(agreement).filter((x): x is string => x !== null);
  assert.deepEqual(problems, []);
});

test('answers carry the request id only when it is a string or an integer, and never throw on hostile input', () => {
  for (const line of ['{"jsonrpc":"2.0","id":1e400,"method":"x","params":5}', '{"jsonrpc":"2.0","id":"\\ud800","method":"x","params":5}', '{"__proto__":{"a":1},"jsonrpc":"2.0","id":9,"method":"x","params":5}']) {
    let answer: RpcError | null = null;
    assert.doesNotThrow(() => { answer = classifyLine(line); }, line);
    if (answer) assert.ok(answer.id === null || typeof answer.id === 'string' || Number.isInteger(answer.id), line);
  }
});

test('a multi-byte character split across two chunks is neither corrupted nor miscounted', () => {
  const out: RpcError[] = [];
  const feed = createMalformedResponder((m) => out.push(m), 200);
  const line = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"text":"日本語日本語"}}\n', 'utf8');
  const cut = line.indexOf(Buffer.from('本')) + 1; // inside the 3-byte sequence
  feed(line.subarray(0, cut));
  feed(line.subarray(cut));
  assert.deepEqual(out, [], 'a valid line split inside a character gets no answer');
  // Bytes, not characters, are counted (the SDK limit is in bytes).
  const wide = Buffer.from(`${'日'.repeat(80)}\n`, 'utf8'); // 240 bytes, 80 characters: over a 200-byte limit although under 200 characters
  feed(wide);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.error.message, 'Invalid Request: the message is too large');
});

test('the responder limit is the SDK transport limit: a valid line below it is never answered as too large', () => {
  const out: RpcError[] = [];
  const feed = createMalformedResponder((m) => out.push(m));
  const padding = 'x'.repeat(9 * 1024 * 1024);
  const valid = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${padding}"}}\n`;
  assert.ok(Buffer.byteLength(valid) > 8 * 1024 * 1024 && Buffer.byteLength(valid) < MAX_LINE_BYTES);
  feed(valid);
  assert.deepEqual(out, [], 'the SDK processes this line, so no second answer is sent');
  feed(`${'y'.repeat(MAX_LINE_BYTES + 10)}\n`);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.error.code, -32600);
});
