import { createRequire } from 'node:module';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createContext } from './context.js';
import { closeDb } from './db/client.js';
import { terminateGitChildren } from './core/git/git.js';
import { MAX_LINE_BYTES, createLifecycle, createMalformedResponder } from './mcp/lifecycle.js';
import { createServer } from './mcp/server.js';
import { errorCode } from './utils/errors.js';
import { log } from './utils/logger.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

export async function startServer(rootArg?: string): Promise<void> {
  const ctx = createContext(rootArg);
  const server = createServer(ctx, version);

  const lifecycle = createLifecycle({
    closeServer: () => server.close(),
    closeDb: () => closeDb(ctx.db),
    // Running git processes would otherwise outlive the server: their timeout and cancellation signal die with it.
    terminateChildren: terminateGitChildren,
    exit: (code) => process.exit(code),
    log,
  });
  const shutdown = (reason: string) => () => void lifecycle.shutdown(reason, 0);

  process.on('SIGINT', shutdown('SIGINT'));
  process.on('SIGTERM', shutdown('SIGTERM'));
  process.stdin.on('end', shutdown('stdin ended'));
  process.stdin.on('close', shutdown('stdin closed'));
  process.stdin.on('error', (err) => (errorCode(err) === 'EPIPE' || errorCode(err) === 'ECONNRESET' ? void lifecycle.shutdown('stdin error', 0) : log.error(err)));
  process.stdout.on('error', (err) => (errorCode(err) === 'EPIPE' ? void lifecycle.shutdown('stdout closed', 0) : log.error(err)));
  // After an uncaught exception or an unhandled rejection the process state is unknown (a half-finished write, a stuck
  // request). Log it, close the cache and exit non-zero instead of serving further requests from that state; the MCP client
  // restarts the server. Tool errors are handled per request and never reach here.
  process.on('unhandledRejection', (reason) => void lifecycle.fail('Unhandled rejection', reason));
  process.on('uncaughtException', (reason) => void lifecycle.fail('Uncaught exception', reason));

  server.server.onerror = (err) => log.error('Protocol error:', err);
  server.server.onclose = () => void lifecycle.shutdown('connection closed', 0);
  server.server.oninitialized = () => {
    lifecycle.markReady();
    log.info('MCP client initialized');
  };

  // Lines the SDK cannot parse get no answer from it; answer them with the JSON-RPC error a client is waiting for.
  process.stdin.on(
    'data',
    createMalformedResponder((message) => {
      if (!lifecycle.isClosing()) process.stdout.write(`${JSON.stringify(message)}\n`);
    }),
  );

  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_LINE_BYTES }));
  log.info(`MCP server ready, workspace: ${ctx.root}`);
}
