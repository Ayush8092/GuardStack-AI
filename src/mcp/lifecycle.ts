import { deserializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';

// MCP server lifecycle: state machine, ordered idempotent shutdown, and the JSON-RPC error responses the SDK's stdio framing does not send.
//
// Everything here is free of process-global side effects (process.exit, signals, stdin) so it can be tested directly; src/index.ts wires
// it to the real process.

export type LifecycleState = 'starting' | 'ready' | 'closing' | 'closed';

export type LifecycleDeps = {
  // Closes the protocol layer. This aborts the signal of every in-flight request (so cancellation reaches the indexer and git helpers).
  closeServer: () => Promise<void> | void;
  closeDb: () => void;
  terminateChildren: () => void;
  exit: (code: number) => void;
  log?: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
  // How long to wait for closeServer before closing the cache anyway, and how long until the process is exited regardless.
  graceMs?: number;
  hardMs?: number;
};

export type Lifecycle = {
  state: () => LifecycleState;
  markReady: () => void;
  isClosing: () => boolean;
  // Idempotent: the first call decides the exit code; later calls return the same promise.
  shutdown: (reason: string, code?: number) => Promise<void>;
  // For fatal errors: same ordering, non-zero exit code, synchronous fallbacks if the process cannot wait.
  fail: (what: string, reason: unknown) => Promise<void>;
};

export const DEFAULT_GRACE_MS = 2000;
export const DEFAULT_HARD_MS = 5000;

export function createLifecycle(deps: LifecycleDeps): Lifecycle {
  let state: LifecycleState = 'starting';
  let pending: Promise<void> | null = null;
  const grace = deps.graceMs ?? DEFAULT_GRACE_MS;
  const hard = deps.hardMs ?? DEFAULT_HARD_MS;

  const run = async (reason: string, code: number): Promise<void> => {
    state = 'closing';
    // Force the exit even if a step below hangs: the client restarts the server, a wedged process would block it.
    // Deliberately NOT unref'd: both timers are short and bounded, and an unref'd timer would let the event loop drain while a step is
    // still pending, ending the process before the cache is closed.
    const forced = setTimeout(() => deps.exit(code === 0 ? 1 : code), hard);
    try {
      // 1. Stop what runs on behalf of requests, so nothing outlives the server.
      try {
        deps.terminateChildren();
      } catch (err) {
        deps.log?.error('Stopping child processes failed:', err);
      }
      // 2. Close the protocol layer (aborts in-flight requests); bounded, because a transport can fail to close.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve(deps.closeServer()),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, grace);
          }),
        ]);
      } catch (err) {
        deps.log?.error(`Closing the server failed (${reason}):`, err);
      } finally {
        if (timer) clearTimeout(timer);
      }
      // 3. Anything started by requests that were aborted in step 2.
      try {
        deps.terminateChildren();
      } catch {
        // already reported above
      }
      // 4. The cache last, once nothing can be writing to it.
      try {
        deps.closeDb();
      } catch (err) {
        deps.log?.error('Closing the cache failed:', err);
      }
    } finally {
      clearTimeout(forced);
      state = 'closed';
      deps.exit(code);
    }
  };

  const shutdown = (reason: string, code = 0): Promise<void> => {
    pending ??= run(reason, code);
    return pending;
  };
  return {
    state: () => state,
    markReady: () => {
      if (state === 'starting') state = 'ready';
    },
    isClosing: () => state === 'closing' || state === 'closed',
    shutdown,
    fail: (what, reason) => {
      deps.log?.error(`${what}:`, reason);
      return shutdown(what, 1);
    },
  };
}

// ---- malformed input -------------------------------------------------------------------------------------------------------------
//
// The SDK's stdio transport reports a line that is not valid JSON, or not a JSON-RPC message, only through `onerror`: the client never
// gets a response and waits for it. JSON-RPC 2.0 requires an error response (code -32700 for text that is not JSON, -32600 for JSON that
// is not a request, -32602 for bad params) with the request's id when one can be read, or null.
//
// Whether a line is "rejected" is decided by the SDK's own parser (`deserializeMessage`, the function its transport calls), never by a
// copy of its rules: a hand-written check disagreed with it (array params, a non-integer id, a bad `_meta`, a request that also carries
// `result` were rejected by the SDK and left unanswered by us). A line the SDK accepts returns null and is handled by it as before.
// classifyLine only chooses the code and the id for the lines the SDK rejected. It never throws.

// The SDK's transport drops the connection when unprocessed input exceeds its buffer; the transport is given this same limit
// (src/index.ts), so a line is either handled by the SDK or answered here as too large, never both.
export const MAX_LINE_BYTES = 10 * 1024 * 1024;

export type RpcError = { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } };

const rpcError = (id: string | number | null, code: number, message: string): RpcError => ({ jsonrpc: '2.0', id, error: { code, message } });

export function classifyLine(line: string, accepts: (text: string) => boolean = sdkAccepts): RpcError | null {
  const text = line.replace(/\r$/, '');
  if (text.trim() === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, 'Parse error: the message is not valid JSON');
  }
  if (accepts(text)) return null;
  if (Array.isArray(value)) return rpcError(null, -32600, 'Invalid Request: batches are not supported');
  if (typeof value !== 'object' || value === null) return rpcError(null, -32600, 'Invalid Request: a JSON-RPC message must be an object');
  const msg = value as Record<string, unknown>;
  const id = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isInteger(msg.id)) ? msg.id : null;
  const isRequest = typeof msg.method === 'string';
  const isResponse = 'result' in msg || 'error' in msg;
  // A notification (a method and no id) that is malformed gets no response by definition; a response from the client is never answered.
  if (isRequest && !('id' in msg)) return null;
  if (!isRequest && isResponse && msg.jsonrpc === '2.0') return null;
  if (msg.jsonrpc !== '2.0') return rpcError(id, -32600, 'Invalid Request: "jsonrpc" must be "2.0"');
  if (!isRequest) return rpcError(id, -32600, 'Invalid Request: "method" is missing');
  if (id === null) return rpcError(null, -32600, 'Invalid Request: "id" must be a string or an integer');
  if (isResponse) return rpcError(id, -32600, 'Invalid Request: a request cannot carry "result" or "error"');
  return rpcError(id, -32602, 'Invalid params: "params" must be an object with a valid "_meta"');
}

function sdkAccepts(text: string): boolean {
  try {
    deserializeMessage(text);
    return true;
  } catch {
    return false;
  }
}

// Splits a byte stream into lines, answering every malformed one through `reply`. Lines longer than `maxLine` BYTES are discarded up to
// the next newline (and answered once), so a client cannot make this buffer grow without bound. Works on bytes, so a multi-byte
// character split across two chunks is neither corrupted nor miscounted. Never throws.
export function createMalformedResponder(reply: (message: RpcError) => void, maxLine = MAX_LINE_BYTES): (chunk: Buffer | string) => void {
  let pending: Buffer = Buffer.alloc(0);
  let discarding = false;
  const tooLarge = (): void => {
    try {
      reply(rpcError(null, -32600, 'Invalid Request: the message is too large'));
    } catch {
      // never let a diagnostic helper break the server
    }
  };
  return (chunk) => {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let start = 0;
    for (;;) {
      const newline = data.indexOf(0x0a, start);
      if (newline === -1) {
        const rest = data.subarray(start);
        if (discarding) return;
        if (pending.length + rest.length > maxLine) {
          pending = Buffer.alloc(0);
          discarding = true;
          tooLarge();
        } else if (rest.length > 0) {
          pending = pending.length === 0 ? Buffer.from(rest) : Buffer.concat([pending, rest]);
        }
        return;
      }
      const piece = data.subarray(start, newline);
      start = newline + 1;
      if (discarding) {
        discarding = false;
        continue;
      }
      if (pending.length + piece.length > maxLine) {
        pending = Buffer.alloc(0);
        tooLarge();
        continue;
      }
      const line = (pending.length === 0 ? piece : Buffer.concat([pending, piece])).toString('utf8');
      pending = Buffer.alloc(0);
      try {
        const error = classifyLine(line);
        if (error) reply(error);
      } catch {
        // never let a diagnostic helper break the server
      }
    }
  };
}
