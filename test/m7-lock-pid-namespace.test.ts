import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { acquireLock, LOCK_DIR, LockTimeoutError, ownerStatus, pidNamespace, readLockOwner } from '../src/integrations/lock.js';

// A pid is only meaningful inside its own PID namespace. Two containers can share the hostname, the boot id and a mounted state
// directory; there the owner's pid is absent from OUR process table, and "no such pid" must not be read as "the owner is dead".

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-lock-ns-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const writeOwner = (dir: string, owner: Record<string, unknown>): void => {
  fs.mkdirSync(path.join(dir, LOCK_DIR));
  fs.writeFileSync(path.join(dir, LOCK_DIR, 'owner.json'), JSON.stringify(owner));
};
const host = os.hostname();

test('a lock from ANOTHER PID namespace is never reclaimed, even though its pid does not exist here', () => {
  const dir = tmp();
  writeOwner(dir, { pid: 424242, host, token: 'theirs', createdAt: Date.now(), pidNs: 'pid:[4026532001]' });
  let t = 0;
  assert.throws(
    () => acquireLock(dir, { timeoutMs: 100, now: () => (t += 40), sleep: () => undefined, isAlive: () => false, pidNamespaceOf: () => 'pid:[4026531836]' }),
    (error: unknown) => error instanceof LockTimeoutError && /another PID namespace/.test(error.message) && /left alone/.test(error.message),
  );
  assert.ok(fs.existsSync(path.join(dir, LOCK_DIR, 'owner.json')), 'the other namespace\'s lock is intact');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_DIR, 'owner.json'), 'utf8')).token, 'theirs');
});

test('the same PID namespace with a dead pid is still reclaimed (the fix does not disable recovery)', () => {
  const dir = tmp();
  writeOwner(dir, { pid: 424242, host, token: 'dead', createdAt: Date.now(), pidNs: 'pid:[4026531836]' });
  const lock = acquireLock(dir, { isAlive: () => false, pidNamespaceOf: () => 'pid:[4026531836]' });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid);
  lock.release();
});

test('a record without a namespace (older writer) is judged as before; a recorded namespace that the reader cannot compare is never "dead"', () => {
  const env = { isAlive: () => false, startKeyOf: () => null, host };
  const base = { pid: 5, host, token: 't', createdAt: 1 };
  assert.equal(ownerStatus({ ...base }, { ...env, pidNs: 'pid:[1]' }), 'dead');
  // The reader cannot read its own namespace (restricted /proc, another environment): the owner's pid says nothing here, so it is not proof of death.
  assert.equal(ownerStatus({ ...base, pidNs: 'pid:[2]' }, { ...env, pidNs: null }), 'unknown');
  assert.equal(ownerStatus({ ...base, pidNs: 'pid:[2]' }, { ...env, pidNs: undefined }), 'unknown');
  assert.equal(ownerStatus({ ...base, pidNs: 'pid:[2]' }, { ...env, pidNs: 'pid:[1]' }), 'unknown');
  assert.equal(ownerStatus({ ...base, pidNs: 'pid:[1]' }, { ...env, pidNs: 'pid:[1]' }), 'dead');
});

test('a new lock records the namespace of its owner, and pidNamespace() has the documented shape', () => {
  const dir = tmp();
  const lock = acquireLock(dir, { pidNamespaceOf: () => 'pid:[4026531836]' });
  assert.equal(readLockOwner(lock.path)?.pidNs, 'pid:[4026531836]');
  lock.release();
  const ns = pidNamespace();
  if (process.platform === 'linux') assert.match(ns ?? '', /^pid:\[\d+\]$/);
  else assert.equal(ns, null);
});

test('a lock that recorded a PID namespace is never reclaimed by a process that cannot read its own namespace', () => {
  const dir = tmp();
  writeOwner(dir, { pid: 424242, host, token: 'theirs', createdAt: Date.now(), pidNs: 'pid:[4026532001]' });
  let t = 0;
  assert.throws(
    () => acquireLock(dir, { timeoutMs: 100, now: () => (t += 40), sleep: () => undefined, isAlive: () => false, pidNamespaceOf: () => null }),
    (error: unknown) => error instanceof LockTimeoutError && /cannot read its own PID namespace/.test(error.message) && /left alone/.test(error.message),
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_DIR, 'owner.json'), 'utf8')).token, 'theirs', 'the lock is intact');
});

test('a reader that cannot read its namespace still reclaims a dead lock that recorded none (older writer)', () => {
  const dir = tmp();
  writeOwner(dir, { pid: 424242, host, token: 'old', createdAt: Date.now() });
  const lock = acquireLock(dir, { isAlive: () => false, pidNamespaceOf: () => null });
  assert.equal(readLockOwner(lock.path)?.pid, process.pid);
  lock.release();
});
