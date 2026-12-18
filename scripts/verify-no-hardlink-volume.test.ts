import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { acquireLock, LOCK_DIR, LockTimeoutError, readLockOwner, type LockOptions } from '../src/integrations/lock.js';
import { UnsafeFileError, createFileByHardLink, createFileExclusive, replaceRegularFile, type SafeFileDiagnostic } from '../src/core/security/safe-file.js';

// REAL-VOLUME VERIFICATION of the directory fallback and of the safe-file strategies on a file system WITHOUT hard links (exFAT, FAT, some
// network shares). Nothing here fakes the missing hard links: the lock's fallback engages because the volume's link() really fails.
//
//   GUARDSTACK_NO_HARDLINK_DIR=<a directory on such a volume> node --import tsx --test scripts/verify-no-hardlink-volume.test.ts
//
// It is NOT part of `test/*.test.ts` (an ordinary run has no such volume), and it does not skip: without a qualifying directory it FAILS, so
// it can never be mistaken for a pass. Errors are injected only where a failure cannot be provoked any other way (an EIO after the directory
// was really made); everything else is real file system behaviour. Unexpected GuardStack warnings fail the run.
//
// How to get a volume (Linux, root):  dd if=/dev/zero of=vol.img bs=1M count=64 && mkfs.exfat vol.img && L=$(losetup -f --show vol.img) &&
//   mount.exfat-fuse -o uid=0,gid=0,umask=000 $L /mnt/nohl        (apt: exfatprogs exfat-fuse fuse3)
// Windows: a FAT32/exFAT USB stick or VHD (`format X: /fs:exFAT`), then set the variable to a folder on it.

const VOLUME = process.env.GUARDSTACK_NO_HARDLINK_DIR ?? '';
// An ES module import in a child process needs a file: URL (a raw Windows path D:\... fails with ERR_UNSUPPORTED_ESM_URL_SCHEME); resolved from this file, not the cwd.
const LOCK_TS = pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', 'integrations', 'lock.ts')).href;
const made: string[] = [];
const fresh = (): string => {
  if (VOLUME === '') throw new Error('GUARDSTACK_NO_HARDLINK_DIR is not set (see the header of this file); nothing was created');
  const d = fs.mkdtempSync(path.join(VOLUME, 't-'));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// Any GuardStack warning is unexpected unless a test collects it with collectWarnings().
const unexpected: Array<{ code: string; message: string }> = [];
const note = (w: Error & { code?: string }): void => {
  if (w.code?.startsWith('GUARDSTACK_')) unexpected.push({ code: w.code, message: w.message });
};
process.on('warning', note);
after(async () => {
  await new Promise((r) => setImmediate(r));
  process.off('warning', note);
  assert.deepEqual(unexpected, [], 'no GuardStack warning may occur outside the steps that provoke one on purpose');
});
function collectWarnings(step: () => void): string[] {
  const codes: string[] = [];
  const original = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    const code = (rest[0] as { code?: string } | undefined)?.code;
    if (code?.startsWith('GUARDSTACK_')) { codes.push(code); return; }
    return (original as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try { step(); } finally { process.emitWarning = original; }
  return codes;
}

const ENOTSUP = (): never => { throw Object.assign(new Error('x'), { code: 'ENOTSUP' }); };
const eio = (): never => { throw Object.assign(new Error('boom'), { code: 'EIO' }); };
const rec = (token: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ pid: process.ppid, host: os.hostname(), token, createdAt: Date.now(), ...extra });
const STALE_PID = 2 ** 22 + 77;
const lockOf = (d: string): string => path.join(d, LOCK_DIR);
const decl = (d: string, n: number, base = LOCK_DIR): string => path.join(d, `${base}.pending-${8000 + n}-${n.toString(16).padStart(8, '0')}`);
const aliveParent = (pid: number): boolean => pid === process.ppid;
const quick = (extra: Partial<LockOptions> = {}): LockOptions => ({ timeoutMs: 60, sleep: () => undefined, isAlive: aliveParent, ...extra });

test('0. the directory really is on a volume without hard links', () => {
  assert.ok(VOLUME !== '', 'set GUARDSTACK_NO_HARDLINK_DIR to a directory on a volume without hard links (see the header of this file)');
  const d = fresh();
  fs.writeFileSync(path.join(d, 'a'), 'x');
  assert.throws(() => fs.linkSync(path.join(d, 'a'), path.join(d, 'b')), (e: NodeJS.ErrnoException) => typeof e.code === 'string', 'link() must fail here');
  assert.equal(fs.existsSync(path.join(d, 'b')), false);
});

test('1. the fallback engages by itself: a complete owner record, no leftovers, a clean release', () => {
  const d = fresh();
  const lock = acquireLock(d);
  assert.ok(fs.statSync(lock.path).isDirectory(), 'the lock is a directory (no hooks involved)');
  assert.equal(readLockOwner(lock.path)?.token, lock.token);
  assert.deepEqual(fs.readdirSync(d), [LOCK_DIR], 'no temporary or declaration is left');
  lock.release();
  assert.equal(lock.outcome()?.status, 'released');
  assert.deepEqual(fs.readdirSync(d), []);
});

test('2. competing publishers: real processes, mutual exclusion holds and no update is lost', async () => {
  const d = fresh();
  fs.writeFileSync(path.join(d, 'counter'), '0');
  const PROCS = 5;
  const ITERATIONS = 12;
  const script = `
    import fs from 'node:fs';
    import { acquireLock } from ${JSON.stringify(LOCK_TS)};
    const dir = ${JSON.stringify(d)};
    for (let i = 0; i < ${ITERATIONS}; i++) {
      const lock = acquireLock(dir, { timeoutMs: 60000 });
      try {
        try { fs.writeFileSync(dir + '/inside', String(process.pid), { flag: 'wx' }); } catch { process.exit(3); } // two holders at once
        fs.writeFileSync(dir + '/counter', String(Number(fs.readFileSync(dir + '/counter', 'utf8')) + 1));
        fs.rmSync(dir + '/inside');
      } finally { lock.release(); }
    }`;
  const codes = await Promise.all(Array.from({ length: PROCS }, () => new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: 'ignore' });
    child.on('exit', (c) => resolve(c ?? -1));
  })));
  assert.deepEqual(codes, Array(PROCS).fill(0), 'every process finished; none saw another holder inside');
  assert.equal(fs.readFileSync(path.join(d, 'counter'), 'utf8'), String(PROCS * ITERATIONS), 'no update was lost');
  assert.deepEqual(fs.readdirSync(d).sort(), ['counter'], 'no lock, claim, declaration or temporary is left behind');
});

test('3. an empty destination that appears during publication is never replaced', () => {
  const d = fresh();
  let planted: bigint | null = null;
  assert.throws(() => acquireLock(d, quick({ hooks: { beforePublishDirectory: (t) => { if (planted === null) { fs.mkdirSync(t); planted = fs.lstatSync(t, { bigint: true }).ino; } } } })), LockTimeoutError);
  assert.ok(planted !== null);
  assert.equal(fs.lstatSync(lockOf(d), { bigint: true }).ino, planted, 'the very directory that appeared');
  assert.deepEqual(fs.readdirSync(lockOf(d)), []);
  assert.deepEqual(fs.readdirSync(d), [LOCK_DIR], 'no declaration or temporary is left');
});

test('4. foreign entries at the lock path (file, non-empty directory, newer lock) are never overwritten', () => {
  const kinds: Array<[string, (p: string) => void, (p: string) => void]> = [
    ['file', (p) => fs.writeFileSync(p, 'user data'), (p) => assert.equal(fs.readFileSync(p, 'utf8'), 'user data')],
    ['non-empty directory', (p) => { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'keep'), 'k'); }, (p) => assert.equal(fs.readFileSync(path.join(p, 'keep'), 'utf8'), 'k')],
    ['newer lock', (p) => { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'owner.json'), JSON.stringify(rec('newer'))); }, (p) => assert.equal(readLockOwner(p)?.token, 'newer')],
  ];
  for (const [label, make, check] of kinds) {
    const d = fresh();
    assert.throws(() => acquireLock(d, quick({ hooks: { beforePublishDirectory: (t) => { if (!fs.existsSync(t)) make(t); } } })), LockTimeoutError, label);
    check(lockOf(d));
    assert.deepEqual(fs.readdirSync(d).filter((n) => n !== LOCK_DIR), [], `${label}: no leftovers`);
  }
});

test('5. process death during publication: the orphaned empty directory is recovered by the next process (real liveness check)', () => {
  const d = fresh();
  const script = `
    import { acquireLock } from ${JSON.stringify(LOCK_TS)};
    acquireLock(${JSON.stringify(d)}, { hooks: { rename: () => process.kill(process.pid, 'SIGKILL') } });`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(child.status, 0, 'the publisher was killed');
  assert.deepEqual(fs.readdirSync(lockOf(d)), [], 'it left an empty lock directory');
  assert.equal(fs.readdirSync(d).filter((n) => n.includes('.pending-')).length, 1, 'and its declaration');
  const lock = acquireLock(d, { timeoutMs: 10_000 });
  assert.equal(readLockOwner(lock.path)?.token, lock.token, 'the next process recovered it');
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.includes('.pending-')), [], 'the consumed declaration is gone');
  lock.release();
});

test('6. abandoned declarations: swept when nothing needs them, kept as proof only while the empty directory they vouch for exists', () => {
  // a dead declaration beside a live lock is just swept
  let d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.writeFileSync(path.join(lockOf(d), 'owner.json'), JSON.stringify(rec('live-holder')));
  fs.writeFileSync(decl(d, 1), JSON.stringify(rec('dead', { pid: STALE_PID })));
  assert.throws(() => acquireLock(d, quick()), LockTimeoutError);
  assert.equal(fs.existsSync(decl(d, 1)), false, 'a dead declaration with nothing to vouch for is removed');
  assert.equal(readLockOwner(lockOf(d))?.token, 'live-holder');
  // a live or unreadable declaration beside an empty directory blocks recovery
  for (const body of [JSON.stringify(rec('alive')), 'garbage']) {
    d = fresh();
    fs.mkdirSync(lockOf(d));
    fs.writeFileSync(decl(d, 1), body);
    assert.throws(() => acquireLock(d, quick()), LockTimeoutError);
    assert.ok(fs.statSync(lockOf(d)).isDirectory());
    assert.ok(fs.existsSync(decl(d, 1)));
  }
  // a dead declaration + empty directory is recovered
  d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.writeFileSync(decl(d, 1), JSON.stringify(rec('dead', { pid: STALE_PID })));
  const lock = acquireLock(d, quick());
  assert.equal(readLockOwner(lock.path)?.token, lock.token);
  lock.release();
});

test('7. foreign and unreadable entries beside the lock are preserved: graveyard entries are never swept on age', () => {
  const d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.writeFileSync(path.join(lockOf(d), 'owner.json'), JSON.stringify(rec('busy')));
  const graveFile = path.join(d, `${LOCK_DIR}.gone-4001-00000001`);
  const graveDir = path.join(d, `${LOCK_DIR}.gone-4002-00000002`);
  const oldTemp = path.join(d, `${LOCK_DIR}.new-5001-00000003`);
  fs.writeFileSync(graveFile, 'not json');
  fs.mkdirSync(graveDir);
  fs.writeFileSync(oldTemp, 'half written');
  const old = new Date(Date.now() - 3 * 3_600_000);
  for (const p of [graveFile, graveDir, oldTemp]) fs.utimesSync(p, old, old);
  let t = Date.now() + 2 * 3_600_000;
  const codes = collectWarnings(() => assert.throws(() => acquireLock(d, quick({ now: () => (t += 20) })), LockTimeoutError));
  assert.equal(fs.readFileSync(graveFile, 'utf8'), 'not json');
  assert.ok(fs.statSync(graveDir).isDirectory());
  assert.equal(fs.existsSync(oldTemp), false, 'an old unreadable temporary is still removed');
  assert.deepEqual(codes, ['GUARDSTACK_LOCK_GRAVE_PRESERVED', 'GUARDSTACK_LOCK_GRAVE_PRESERVED'], 'keeping them is reported, once each');
});

test('8. partial-failure cleanup: nothing is left after a failed publication; a foreign entry in the new directory is kept and reported', () => {
  let d = fresh();
  assert.throws(() => acquireLock(d, quick({ hooks: { rename: eio } })), (e: NodeJS.ErrnoException) => e.code === 'EIO');
  assert.deepEqual(fs.readdirSync(d), [], 'no directory, declaration or temporary');

  d = fresh();
  const codes = collectWarnings(() => assert.throws(() => acquireLock(d, quick({ hooks: { rename: () => { fs.writeFileSync(path.join(lockOf(d), 'foreign'), 'f'); eio(); } } })), (e: NodeJS.ErrnoException) => e.code === 'EIO'));
  assert.equal(fs.readFileSync(path.join(lockOf(d), 'foreign'), 'utf8'), 'f', 'the foreign entry was not removed');
  assert.deepEqual(codes, ['GUARDSTACK_LOCK_CLEANUP_FAILED']);
  assert.equal(fs.readdirSync(d).filter((n) => n.includes('.pending-')).length, 1, 'its declaration is kept as the proof');
});

test('9. a displaced directory lock is restored by an exclusive mkdir and never over an empty directory that appears meanwhile', () => {
  const d = fresh();
  let armed = false;
  let planted: bigint | null = null;
  const reports: unknown[] = [];
  const lock = acquireLock(d, {
    onReleaseFailure: (o) => reports.push(o),
    hooks: {
      beforeRemove: (target) => { fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'owner.json'), JSON.stringify(rec('newer'))); armed = true; },
      mkdir: (target) => { if (armed && planted === null) { fs.mkdirSync(target); planted = fs.lstatSync(target, { bigint: true }).ino; } fs.mkdirSync(target); },
    },
  });
  lock.release();
  assert.ok(planted !== null);
  assert.equal(lock.outcome()?.status, 'failed');
  assert.equal(reports.length, 1);
  assert.equal(fs.lstatSync(lockOf(d), { bigint: true }).ino, planted, 'the empty directory was not replaced');
  const graves = fs.readdirSync(d).filter((n) => n.includes('.gone-'));
  assert.equal(graves.length, 1);
  assert.equal(readLockOwner(path.join(d, graves[0] as string))?.token, 'newer', 'the displaced lock is preserved intact');
});

test('10. safe-file on this volume: hard-link publication fails closed and says why; exclusive create and replace work', () => {
  const d = fresh();
  assert.throws(() => createFileByHardLink(d, 'a.txt', 'x'), (e: unknown) => e instanceof UnsafeFileError && /hard links/.test(e.message));
  assert.deepEqual(fs.readdirSync(d), [], 'nothing was created and no staging directory is left');

  assert.equal(createFileExclusive(d, 'b.txt', 'one'), true);
  assert.equal(createFileExclusive(d, 'b.txt', 'two'), false, 'an existing file is never replaced by an exclusive create');
  assert.equal(fs.readFileSync(path.join(d, 'b.txt'), 'utf8'), 'one');

  assert.equal(replaceRegularFile(d, 'b.txt', 'three'), true);
  assert.equal(fs.readFileSync(path.join(d, 'b.txt'), 'utf8'), 'three');
  assert.deepEqual(fs.readdirSync(d), ['b.txt'], 'no staged file is left');
});

test('11. safe-file on this volume: a foreign file swapped in before a removal is kept (it cannot be linked back without hard links) and reported, never deleted', () => {
  const d = fresh();
  const diagnostics: SafeFileDiagnostic[] = [];
  let swapped = false;
  assert.throws(
    () => createFileExclusive(d, 'out.txt', 'data', 0o644, {
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      diagnostic: (x) => diagnostics.push(x),
      beforeRemove: (file) => {
        if (swapped) return;
        swapped = true;
        fs.writeFileSync(`${file}.replacement`, 'foreign');
        fs.rmSync(file);
        fs.renameSync(`${file}.replacement`, file);
      },
    }),
    /primary failure/,
  );
  assert.ok(swapped);
  const names = fs.readdirSync(d);
  const keptAt = names.includes('out.txt') ? 'out.txt' : names.find((n) => n.startsWith('.guardian-rm-'));
  assert.ok(keptAt, 'the foreign file still exists');
  assert.equal(fs.readFileSync(path.join(d, keptAt as string), 'utf8'), 'foreign', 'with its content');
  if (keptAt !== 'out.txt') assert.ok(diagnostics.some((x) => /put back a foreign file/.test(x.operation)), 'and its relocation is reported');
});

test('12. declaration integrity on a real volume: a directory or foreign-claim declaration proves nothing; an orphaned reclaim claim is recovered on proof', () => {
  // a directory "declaration" holding a forged dead record
  let d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.mkdirSync(decl(d, 1));
  fs.writeFileSync(path.join(decl(d, 1), 'owner.json'), JSON.stringify(rec('forged', { pid: STALE_PID })));
  assert.throws(() => acquireLock(d, quick()), LockTimeoutError);
  assert.ok(fs.statSync(lockOf(d)).isDirectory(), 'the empty lock directory is left alone');
  assert.ok(fs.statSync(decl(d, 1)).isDirectory(), 'and the forged declaration is not consumed');

  // a dead declaration written for the reclaim CLAIM does not vouch for the lock directory
  d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.writeFileSync(decl(d, 1, `${LOCK_DIR}.reclaim`), JSON.stringify(rec('claim-publisher', { pid: STALE_PID })));
  assert.throws(() => acquireLock(d, quick()), LockTimeoutError);
  assert.ok(fs.statSync(lockOf(d)).isDirectory());

  // an orphaned claim directory (empty + dead declaration) beside a dead lock: recovered, the lock is acquired
  d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.writeFileSync(path.join(lockOf(d), 'owner.json'), JSON.stringify(rec('dead-holder', { pid: STALE_PID })));
  fs.mkdirSync(`${lockOf(d)}.reclaim`);
  fs.writeFileSync(decl(d, 1, `${LOCK_DIR}.reclaim`), JSON.stringify(rec('crashed-claimer', { pid: STALE_PID })));
  const lock = acquireLock(d, quick());
  assert.equal(readLockOwner(lock.path)?.token, lock.token);
  lock.release();
  assert.deepEqual(fs.readdirSync(d), [], 'the orphaned claim and its declaration are gone');

  // without the proof the orphaned claim keeps blocking
  d = fresh();
  fs.mkdirSync(lockOf(d));
  fs.writeFileSync(path.join(lockOf(d), 'owner.json'), JSON.stringify(rec('dead-holder', { pid: STALE_PID })));
  fs.mkdirSync(`${lockOf(d)}.reclaim`);
  assert.throws(() => acquireLock(d, quick()), LockTimeoutError);
  assert.equal(readLockOwner(lockOf(d))?.token, 'dead-holder', 'the dead lock is not touched behind an unprovable claim');
});
