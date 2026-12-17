import assert from 'node:assert/strict';
import { test } from 'node:test';
import type Database from 'better-sqlite3';
import { CACHE_VERSION } from '../src/db/schema.js';
import { inspectSchema } from '../src/db/schema-check.js';

// What the cache layer decides for each stored version, without a database file: an empty schema (no tables) is enough to see the
// version rules, because they are applied before any table is read. Opening a real version 13 file, dropping its rows and keeping its
// statistics is covered by test/m1-cache-v14-rebuild.test.ts, which needs better-sqlite3.

const emptyDb = { prepare: () => ({ all: () => [] }), pragma: () => [] } as unknown as Database.Database;

test('the cache version is 14 (comment-insensitive exact-duplicate hashes)', () => {
  assert.equal(CACHE_VERSION, 14);
});

test('a version 13 cache is a supported older layout: it is migrated (rebuilt), not refused and not reused', () => {
  assert.deepEqual(inspectSchema(emptyDb, 13), { state: 'migrate', problem: null });
});

test('every older supported version is migrated, and the current one is current', () => {
  for (let v = 5; v < CACHE_VERSION; v++) assert.equal(inspectSchema(emptyDb, v).state, 'migrate', `version ${v}`);
  assert.equal(inspectSchema(emptyDb, CACHE_VERSION).state, 'current');
});

test('a cache written by a newer release than this one is refused, and so are versions older than the oldest supported', () => {
  for (const v of [CACHE_VERSION + 1, 4, -1, 1.5]) {
    const result = inspectSchema(emptyDb, v);
    assert.equal(result.state, null, `version ${v}`);
    assert.match(String(result.problem), /is not supported \(supported: 5 to 14\)/, `version ${v}`);
  }
});
