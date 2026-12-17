import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { analyzeProject } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { closeDb, openDb } from '../src/db/client.js';
import { CACHE_VERSION } from '../src/db/schema.js';
import { cleanup, context, privateStateHome, workspace } from './helpers.js';

after(cleanup);

// A body of at least 120 characters, so it gets an exact-duplicate hash; the two copies differ only in their comments.
const body = (note: string): string => `  ${note}\n  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n  const rounded = Math.round(total * 100) / 100;\n  return rounded;\n`;
const FILES = {
  'src/orders.ts': `export function orderTotal(items: { price: number; quantity: number }[]): number {\n${body('// total of the order')}}\n`,
  'src/cart.ts': `export function cartTotal(items: { price: number; quantity: number }[]): number {\n${body('/* cart sum */')}}\n`,
};

test('a version 13 cache is rebuilt on open: its file rows (hashes of the old text) are dropped, its statistics kept, and the next scan finds the comment-only duplicate', async () => {
  const home = privateStateHome('guardian-v14-home-');
  const saved = process.env.GUARDIAN_STATE_HOME;
  process.env.GUARDIAN_STATE_HOME = home;
  try {
    assert.equal(CACHE_VERSION, 14);
    const root = workspace(FILES);
    fs.mkdirSync(path.join(root, '.guardian'), { mode: 0o700 });
    const raw = new Database(path.join(root, '.guardian', 'cache.db'));
    raw.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, info TEXT NOT NULL);
      CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tool TEXT NOT NULL, raw_tokens INTEGER NOT NULL, sent_tokens INTEGER NOT NULL);
      CREATE TABLE usage_archive (id INTEGER PRIMARY KEY, calls INTEGER NOT NULL, raw_tokens INTEGER NOT NULL, sent_tokens INTEGER NOT NULL)`);
    raw.prepare('INSERT INTO files VALUES (?, ?, 1, 1, ?)').run('src/orders.ts', 'stale', JSON.stringify({ path: 'src/orders.ts', lang: 'typescript', bytes: 1, lines: 1, symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false }));
    raw.prepare('INSERT INTO usage (at, tool, raw_tokens, sent_tokens) VALUES (1, ?, 100, 40)').run('optimize_prompt');
    raw.pragma('user_version = 13');
    raw.close();

    const db = openDb(root);
    assert.equal(db.pragma('user_version', { simple: true }), 14);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n, 0, 'the version 13 file results are gone');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM usage').get() as { n: number }).n, 1, 'statistics survive');
    closeDb(db);

    const ctx = context(root);
    const findings = analyzeProject(await indexProject(ctx), ctx.config).findings;
    const exact = findings.filter((f) => f.rule === 'duplicate-body');
    assert.equal(exact.length, 1, 'the two bodies differ only in a comment, so they are an exact duplicate now');
    assert.equal(exact[0].confidence, 'high');
  } finally {
    if (saved === undefined) delete process.env.GUARDIAN_STATE_HOME;
    else process.env.GUARDIAN_STATE_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a cache from this release is reused as it is: a second scan reads the stored hashes and reports the same finding', async () => {
  const root = workspace(FILES);
  const first = context(root);
  const a = analyzeProject(await indexProject(first), first.config).findings.filter((f) => f.rule === 'duplicate-body').map((f) => f.key);
  const second = context(root);
  const b = analyzeProject(await indexProject(second), second.config).findings.filter((f) => f.rule === 'duplicate-body').map((f) => f.key);
  assert.equal(a.length, 1);
  assert.deepEqual(b, a);
});
