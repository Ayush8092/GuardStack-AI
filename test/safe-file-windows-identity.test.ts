import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { UnsafeFileError, createFileByHardLink, createFileExclusive, replaceRegularFile, sameFile } from '../src/core/security/safe-file.js';
import { cleanup, workspace } from './helpers.js';

// Windows file identity and staged-file replacement: adversarial tests and evidence collection for src/core/security/safe-file.ts.
//
// STATUS: the Windows-only tests below have NOT been run on Windows by the author (no Windows machine was available). A test that is skipped
// is not evidence. On Windows every test in the "win32" group must run (not skip) and pass; the three tests that REPLAY the POSIX inode-reuse
// scenarios (W1-W3) are what must pass before `posixOnly` in safe-file-retry-hardening.test.ts may be removed or narrowed.
//
// GUARDSTACK_WINDOWS_IDENTITY_FORCE=1 runs the win32 group on another platform. That checks the MECHANICS of the tests only (hooks fire, helpers
// work); it says nothing about Windows and the NTFS-specific assertions stay skipped there.
// GUARDSTACK_WINDOWS_SLOW=1 adds the test that waits past the tunneling window (16 s).

after(cleanup);

const onWindows = process.platform === 'win32';
const forced = process.env.GUARDSTACK_WINDOWS_IDENTITY_FORCE === '1';
const winOnly = { skip: onWindows || forced ? false : 'Windows only: NTFS identity and sharing behaviour. A skip here is NOT Windows evidence.' } as const;

const unexpectedWarnings: Array<{ code: string; message: string }> = [];
const noteUnexpected = (w: Error & { code?: string }): void => {
  if (w.code?.startsWith('GUARDSTACK_')) unexpectedWarnings.push({ code: w.code, message: w.message });
};
process.on('warning', noteUnexpected);
after(async () => {
  await new Promise((r) => setImmediate(r));
  process.off('warning', noteUnexpected);
  assert.deepEqual(unexpectedWarnings, [], 'no GuardStack cleanup warning may occur outside the tests that provoke one on purpose');
});

const NAME = 'out.txt';
const err = (code: string): Error => Object.assign(new Error(code), { code });
const stageDir = (dir: string): string | undefined => fs.readdirSync(dir).find((n) => n.startsWith('.guardian-stage-'));
const tmpName = (dir: string): string | undefined => fs.readdirSync(dir).find((n) => n.startsWith('.guardian-out-'));
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-'));
const quiet = (): void => undefined;
const code = (e: unknown): string => (typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : String(e));
const attempt = (fn: () => void): string => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return code(e);
  }
};
const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

function fresh(): string {
  const dir = path.join(workspace(), 'ws');
  fs.mkdirSync(dir);
  return dir;
}

// Best effort: the file system name of the volume that holds `dir` ('NTFS', 'ReFS', 'exFAT', ...), or 'unknown'. Only the identity assertions that are
// specific to NTFS depend on it; everything else is recorded and not asserted.
function volumeFormat(dir: string): string {
  if (!onWindows) return 'not-windows';
  try {
    const root = path.parse(path.resolve(dir)).root;
    const drive = /^[A-Za-z]:\\$/.test(root) ? root[0] : undefined;
    if (drive === undefined) return 'unknown';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[System.IO.DriveInfo]::new('${drive}').DriveFormat`], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    return out.trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

// Replaces `file` with a NEW file written right after the old one was deleted: this is the case in which an allocator may hand the new file the
// old file's identity. Returns the identity of the deleted one.
function deleteThenRecreate(file: string, content = 'foreign'): fs.BigIntStats {
  const original = fs.lstatSync(file, { bigint: true });
  fs.rmSync(file);
  fs.writeFileSync(file, content);
  return original;
}

// ---- Portable: what a recycled or tunneled identity looks like to sameFile (runs everywhere) ---------------------------------------------------

test('sameFile (strict): a file re-created under the same name with the OLD creation time (NTFS tunneling) is told apart by its file reference alone', () => {
  const index = 4242n;
  const old = { dev: 9n, ino: (5n << 48n) | index, birthtimeNs: 1_700_000_000_000_000_000n };
  const recreated = { dev: 9n, ino: (6n << 48n) | index, birthtimeNs: old.birthtimeNs }; // same MFT record, sequence number + 1, tunneled creation time
  assert.equal(sameFile(recreated, old, true), false, 'a different sequence number is a different file even when the creation time was tunneled');
  assert.equal(sameFile(old, { ...old }, true), true);
  // The limit, stated as a test: if the file reference AND the creation time both repeat, sameFile cannot tell the files apart.
  assert.equal(sameFile({ ...recreated, ino: old.ino }, old, true), true, 'identical reference and creation time are indistinguishable by construction');
});

test('sameFile (strict): the creation time does not help against tunneling, it only catches a recycled reference WITHOUT tunneling', () => {
  const ino = (5n << 48n) | 7n;
  const a = { dev: 1n, ino, birthtimeNs: 10_000n };
  assert.equal(sameFile({ ...a, birthtimeNs: 20_000n }, a, true), false, 'same reference, different creation time: detected');
  assert.equal(sameFile({ ...a, birthtimeNs: 10_000n }, a, true), true, 'same reference, tunneled (equal) creation time: NOT detected');
});

test('identities must stay BigInt: a Number would drop the NTFS sequence number and the low index bits', () => {
  const a = (1000n << 48n) | 1n;
  const b = (1000n << 48n) | 2n;
  assert.notEqual(a, b);
  assert.equal(Number(a), Number(b), 'above 2^53 two adjacent file references collapse into one Number');
  const sequenceOnly = (1000n << 48n) | 5n;
  const otherSequence = (1001n << 48n) | 5n;
  assert.equal(Number(sequenceOnly) === Number(otherSequence), false, 'a sequence change of this size survives, but a stats object without {bigint: true} cannot be trusted for it');
});

// ---- Windows: identity facts ----------------------------------------------------------------------------------------------------------------------

test('win32: what dev, ino and birthtimeNs are on this volume, checked against fsutil', winOnly, (t: TestContext) => {
  const dir = fresh();
  const file = path.join(dir, 'probe.txt');
  fs.writeFileSync(file, 'x');
  const st = fs.lstatSync(file, { bigint: true });
  const fmt = volumeFormat(dir);
  const facts: Record<string, unknown> = {
    node: process.version,
    platform: process.platform,
    volume: fmt,
    dev: st.dev,
    ino: st.ino,
    inoHex: `0x${st.ino.toString(16)}`,
    index48: st.ino & ((1n << 48n) - 1n),
    sequence16: st.ino >> 48n,
    birthtimeNs: st.birthtimeNs,
    nlink: st.nlink,
    aboveNumberPrecision: st.ino > BigInt(Number.MAX_SAFE_INTEGER),
  };
  // fsutil may need elevation on some systems; when it works, it shows whether Node's ino is the full 64-bit NTFS file reference.
  if (onWindows) {
    try {
      const out = execFileSync('fsutil.exe', ['file', 'queryfileid', file], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
      const m = /0x([0-9a-fA-F]+)/.exec(out);
      if (m) {
        const id128 = BigInt(`0x${m[1]}`);
        facts.fsutilFileId = `0x${id128.toString(16)}`;
        facts.nodeInoEqualsLow64OfFileId = st.ino === (id128 & ((1n << 64n) - 1n));
        if (fmt === 'NTFS') assert.equal(st.ino, id128 & ((1n << 64n) - 1n), 'on NTFS Node reports the low 64 bits of the file id, sequence number included');
      }
    } catch (e) {
      facts.fsutil = `unavailable (${code(e)})`;
    }
    try {
      const out = execFileSync('reg.exe', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'MaximumTunnelEntryAgeInSeconds'], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
      facts.tunnelAgeRegistry = out.replace(/\s+/g, ' ').trim();
    } catch {
      facts.tunnelAgeRegistry = 'value not set (the system default applies)';
    }
  }
  t.diagnostic(json(facts));
  assert.notEqual(st.ino, 0n, 'a volume that reports inode 0 gives no identity at all');
  assert.notEqual(st.dev, 0n);
  if (onWindows && fmt === 'NTFS') assert.notEqual(st.birthtimeNs, 0n, 'NTFS reports a creation time');
});

test('win32: lstat, fstat and a hard link agree on dev, ino and creation time (strict sameFile)', winOnly, (t: TestContext) => {
  const dir = fresh();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  const fd = fs.openSync(file, 'r');
  try {
    const byFd = fs.fstatSync(fd, { bigint: true });
    const byPath = fs.lstatSync(file, { bigint: true });
    assert.equal(sameFile(byPath, byFd, true), true, 'path and handle name the same file');
    assert.equal(byPath.birthtimeNs, byFd.birthtimeNs);
    const alias = path.join(dir, 'b.txt');
    try {
      fs.linkSync(file, alias);
    } catch (e) {
      return void t.skip(`hard links are not available on this volume (${code(e)})`);
    }
    const viaAlias = fs.lstatSync(alias, { bigint: true });
    assert.equal(sameFile(viaAlias, byFd, true), true, 'a hard link is the same file (this is what the Windows publication step relies on)');
    assert.equal(viaAlias.nlink, 2n);
    fs.renameSync(alias, path.join(dir, 'c.txt'));
    assert.equal(sameFile(fs.lstatSync(path.join(dir, 'c.txt'), { bigint: true }), byFd, true), true, 'a rename keeps identity and creation time');
  } finally {
    fs.closeSync(fd);
  }
});

test('win32: rapid delete-and-recreate under the same pathname is never taken for the original (sameFile, strict)', winOnly, (t: TestContext) => {
  const dir = fresh();
  const file = path.join(dir, 'target.txt');
  const fmt = volumeFormat(dir);
  const cycles = 300;
  let sameIno = 0;
  let sameBirth = 0;
  let sameIndex = 0;
  let deemedSame = 0;
  let tunneledAndDetected = 0;
  const sequenceSteps = new Map<string, number>();
  fs.writeFileSync(file, 'original');
  for (let i = 0; i < cycles; i++) {
    const before = fs.lstatSync(file, { bigint: true });
    fs.rmSync(file);
    fs.writeFileSync(file, `recreated-${i}`);
    const after = fs.lstatSync(file, { bigint: true });
    const inoEqual = before.ino === after.ino;
    const birthEqual = before.birthtimeNs === after.birthtimeNs;
    if (inoEqual) sameIno++;
    if (birthEqual) sameBirth++;
    if ((before.ino & ((1n << 48n) - 1n)) === (after.ino & ((1n << 48n) - 1n))) sameIndex++;
    const verdict = sameFile(after, before, true);
    if (verdict) deemedSame++;
    if (birthEqual && !verdict) tunneledAndDetected++;
    const step = String(((after.ino >> 48n) - (before.ino >> 48n)) & 0xffffn);
    sequenceSteps.set(step, (sequenceSteps.get(step) ?? 0) + 1);
  }
  t.diagnostic(json({ volume: fmt, cycles, reusedSameMftIndex: sameIndex, identicalIno: sameIno, identicalCreationTime: sameBirth, creationTimeEqualButDetected: tunneledAndDetected, deemedSameBySameFile: deemedSame, sequenceStepHistogram: Object.fromEntries(sequenceSteps) }));
  if (!onWindows || fmt !== 'NTFS') return void t.skip(`identity strength is asserted on native NTFS only (volume: ${fmt}); the numbers above are recorded`);
  assert.equal(deemedSame, 0, 'NTFS gave a re-created file the identity of the deleted one: sameFile cannot protect the unpinned staged file on this system');
});

test('win32: tunneling is observed or not, and the answer is recorded (it never decides identity)', winOnly, (t: TestContext) => {
  const dir = fresh();
  const file = path.join(dir, 'tunnel.txt');
  fs.writeFileSync(file, 'one');
  const first = fs.lstatSync(file, { bigint: true });
  fs.rmSync(file);
  fs.writeFileSync(file, 'two');
  const second = fs.lstatSync(file, { bigint: true });
  t.diagnostic(json({ recreatedImmediatelyKeptCreationTime: first.birthtimeNs === second.birthtimeNs, inoChanged: first.ino !== second.ino }));
  if (onWindows && volumeFormat(dir) === 'NTFS') assert.notEqual(first.ino, second.ino, 'whatever happens to the creation time, the file reference must differ');
});

test('win32: after the tunneling window the creation time moves on (16 s; GUARDSTACK_WINDOWS_SLOW=1)', { skip: process.env.GUARDSTACK_WINDOWS_SLOW === '1' && (onWindows || forced) ? false : 'slow: set GUARDSTACK_WINDOWS_SLOW=1 on Windows' }, async (t: TestContext) => {
  const dir = fresh();
  const file = path.join(dir, 'late.txt');
  fs.writeFileSync(file, 'one');
  const first = fs.lstatSync(file, { bigint: true });
  fs.rmSync(file);
  await new Promise((r) => setTimeout(r, 16_000));
  fs.writeFileSync(file, 'two');
  const second = fs.lstatSync(file, { bigint: true });
  t.diagnostic(json({ creationTimeAdvanced: second.birthtimeNs > first.birthtimeNs }));
  assert.ok(second.birthtimeNs > first.birthtimeNs || second.birthtimeNs === 0n, 'outside the tunneling window the new file has its own creation time');
});

// ---- Windows: what an open Node descriptor (a pin candidate) does to rename, delete and cleanup -----------------------------------------------

test('win32: handle semantics of a pin candidate (an open Node descriptor): recorded, and a pinned identity can never be recycled', winOnly, (t: TestContext) => {
  const dir = fresh();
  const results: Record<string, string> = {};
  const file = path.join(dir, 'pinned.txt');
  fs.writeFileSync(file, 'data');
  const fd = fs.openSync(file, 'r');
  const pinned = fs.fstatSync(fd, { bigint: true });
  try {
    results['rename away'] = attempt(() => fs.renameSync(file, path.join(dir, 'moved.txt')));
    if (results['rename away'] === 'ok') results['rename back'] = attempt(() => fs.renameSync(path.join(dir, 'moved.txt'), file));
    fs.writeFileSync(path.join(dir, 'next.txt'), 'next');
    results['rename another file over it'] = attempt(() => fs.renameSync(path.join(dir, 'next.txt'), file));
    if (results['rename another file over it'] === 'ok') {
      // the pinned file is now an unlinked inode; put a file with the old name back to carry on
      fs.writeFileSync(file, 'again');
    }
    const alias = path.join(dir, 'alias.txt');
    results['link'] = attempt(() => fs.linkSync(file, alias));
    if (results['link'] === 'ok') fs.rmSync(alias);

    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'victim');
    const vfd = fs.openSync(victim, 'r');
    const vstat = fs.fstatSync(vfd, { bigint: true });
    try {
      results['unlink while open'] = attempt(() => fs.unlinkSync(victim));
      results['name after unlink'] = attempt(() => {
        fs.lstatSync(victim);
        throw err('STILL_VISIBLE');
      });
      results['create same name while old handle open'] = attempt(() => fs.writeFileSync(victim, 'new', { flag: 'wx' }));
      if (results['create same name while old handle open'] === 'ok') {
        const again = fs.lstatSync(victim, { bigint: true });
        assert.notEqual(again.ino, vstat.ino, 'a pinned identity must never be handed to another file');
        assert.equal(sameFile(again, vstat, true), false);
      }
    } finally {
      fs.closeSync(vfd);
    }

    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    const inner = path.join(sub, 'file');
    fs.writeFileSync(inner, 'x');
    const ifd = fs.openSync(inner, 'r');
    try {
      results['rename a directory that holds an open file'] = attempt(() => fs.renameSync(sub, `${sub}.moved`));
      const where = results['rename a directory that holds an open file'] === 'ok' ? `${sub}.moved` : sub;
      results['unlink the open file in a directory'] = attempt(() => fs.unlinkSync(path.join(where, 'file')));
      results['rmdir right after that unlink'] = attempt(() => fs.rmdirSync(where));
    } finally {
      fs.closeSync(ifd);
    }
    const adoptable = ['rename away', 'rename another file over it', 'link', 'unlink while open', 'rmdir right after that unlink'].every((k) => results[k] === 'ok');
    t.diagnostic(json({ results, pinnedIno: pinned.ino, pinAdoptableOnThisSystem: adoptable }));
  } finally {
    fs.closeSync(fd);
  }
});

// ---- Windows: the POSIX inode-reuse scenarios, replayed without a pin ------------------------------------------------------------------------
// W1-W3 are the Windows counterparts of the three `posixOnly` tests. They must pass on native Windows (NTFS) before posixOnly may change.

test('win32 W1: a staged output file deleted and re-created after a transient rename error is detected, not renamed', winOnly, (t: TestContext) => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'existing output');
  let renames = 0;
  let staged = '';
  let original: fs.BigIntStats | null = null;
  let hookFailure: unknown;
  let thrown: unknown;
  try {
    replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      beforeRenameCall: () => { staged = path.join(dir, tmpName(dir) as string); },
      rename: () => { renames++; throw err('EBUSY'); },
      pause: () => {
        if (original !== null) return;
        try {
          original = deleteThenRecreate(staged);
        } catch (e) {
          hookFailure = e;
          throw e;
        }
      },
    });
  } catch (e) {
    thrown = e;
  }
  if (hookFailure !== undefined) return void t.skip(`the attack could not be staged on this system (${code(hookFailure)}); this is a finding, not a pass`);
  assert.ok(thrown instanceof UnsafeFileError && /changed while it was being written/.test(thrown.message), `expected the replacement to be detected, got: ${String(thrown)}`);
  assert.equal(renames, 1, 'no second rename');
  const o = original as unknown as fs.BigIntStats;
  t.diagnostic(json({ originalIno: o.ino, replacementIno: fs.lstatSync(staged, { bigint: true }).ino }));
  assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign', 'the replacement was preserved');
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'existing output', 'the destination was not changed');
});

test('win32 W2: a staged file deleted and re-created after a transient link error is detected, not linked', winOnly, (t: TestContext) => {
  const dir = fresh();
  let linkCalls = 0;
  let replaced = '';
  let hookFailure: unknown;
  let thrown: unknown;
  try {
    createFileByHardLink(dir, NAME, 'data', 0o644, {
      diagnostic: quiet,
      link: () => { linkCalls++; throw err('EBUSY'); },
      pause: () => {
        replaced = path.join(dir, stageDir(dir) as string, 'file');
        if (fs.readFileSync(replaced, 'utf8') === 'foreign') return;
        try {
          deleteThenRecreate(replaced);
        } catch (e) {
          hookFailure = e;
          throw e;
        }
      },
    });
  } catch (e) {
    thrown = e;
  }
  if (hookFailure !== undefined) return void t.skip(`the attack could not be staged on this system (${code(hookFailure)}); this is a finding, not a pass`);
  assert.ok(thrown instanceof UnsafeFileError, `expected UnsafeFileError, got: ${String(thrown)}`);
  assert.equal(linkCalls, 1, 'the link was not attempted again');
  assert.equal(fs.existsSync(path.join(dir, NAME)), false, 'nothing was published');
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'foreign', 'the replacement was preserved');
});

test('win32 W3: a destination deleted and re-created at the instant before an incomplete file is discarded is not removed', winOnly, (t: TestContext) => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  let recreated = false;
  let hookFailure: unknown;
  let thrown: unknown;
  try {
    createFileExclusive(dir, NAME, 'data', 0o644, {
      diagnostic: quiet,
      afterOpen: () => { throw new UnsafeFileError('primary failure'); },
      // on Windows beforeRemove also fires for the staged file inside .guardian-stage-*: act on the destination only
      beforeRemove: (file) => {
        if (file !== dest || recreated) return;
        recreated = true;
        try {
          deleteThenRecreate(file);
        } catch (e) {
          hookFailure = e;
          throw e;
        }
      },
    });
  } catch (e) {
    thrown = e;
  }
  if (hookFailure !== undefined) return void t.skip(`the attack could not be staged on this system (${code(hookFailure)}); this is a finding, not a pass`);
  assert.ok(thrown instanceof UnsafeFileError && /primary failure/.test(thrown.message), `the primary error must survive, got: ${String(thrown)}`);
  assert.ok(recreated, 'the race was staged');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'foreign', 'the re-created file was not mistaken for the created one');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.guardian-rm-')), [], 'no private name was left behind');
  t.diagnostic(json({ leftovers: leftovers(dir) }));
});

test('win32 W4: delete-and-recreate of the staged output file between EVERY retry never lets a retry act on a replacement', winOnly, (t: TestContext) => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, NAME), 'existing output');
  let renames = 0;
  let pauses = 0;
  let staged = '';
  let hookFailure: unknown;
  let thrown: unknown;
  try {
    replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      beforeRenameCall: () => { staged = path.join(dir, tmpName(dir) as string); },
      rename: () => { renames++; throw err('EPERM'); },
      pause: () => {
        pauses++;
        try {
          deleteThenRecreate(staged, `foreign-${pauses}`);
        } catch (e) {
          hookFailure = e;
          throw e;
        }
      },
    });
  } catch (e) {
    thrown = e;
  }
  if (hookFailure !== undefined) return void t.skip(`the attack could not be staged on this system (${code(hookFailure)}); this is a finding, not a pass`);
  assert.ok(thrown instanceof UnsafeFileError, `expected UnsafeFileError, got: ${String(thrown)}`);
  assert.equal(renames, 1, 'the first replacement stopped every further attempt');
  assert.equal(pauses, 1);
  assert.equal(fs.readFileSync(staged, 'utf8'), 'foreign-1');
  assert.equal(fs.readFileSync(path.join(dir, NAME), 'utf8'), 'existing output');
  t.diagnostic(json({ leftovers: leftovers(dir) }));
});

// ---- Windows: real sharing violations (a program that has the destination open without FILE_SHARE_DELETE) ---------------------------------------

type Holder = { child: ChildProcess; release: () => Promise<void> };

// A PowerShell process that opens `file` with FileShare.Read (no delete, no write): what an indexer or scanner looks like to rename and unlink.
// holdMs = 0 keeps it open until release(). Node's own descriptors always allow sharing for delete, so a second process is the only way to get
// the real error codes.
async function holdOpen(file: string, holdMs: number): Promise<Holder> {
  const script = [
    '$fs = [System.IO.File]::Open($env:GS_HOLD_PATH, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)',
    '[Console]::Out.WriteLine("READY"); [Console]::Out.Flush()',
    'if ([int]$env:GS_HOLD_MS -gt 0) { Start-Sleep -Milliseconds ([int]$env:GS_HOLD_MS) } else { [Console]::In.ReadLine() | Out-Null }',
    '$fs.Close()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, GS_HOLD_PATH: file, GS_HOLD_MS: String(holdMs) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the holder process did not report READY in 30 s')), 30_000);
    let buffered = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      if (buffered.includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`the holder process exited early: ${buffered}`)); });
  });
  return {
    child,
    release: async () => {
      child.stdin?.end();
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 15_000))]);
      if (child.exitCode === null) child.kill();
    },
  };
}

test('win32 E1: a destination another program holds open (no delete sharing) is not replaced: bounded retry, original intact, staged file removed', { skip: onWindows ? false : 'Windows only: needs a second process with a real sharing mode' }, async (t: TestContext) => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  fs.writeFileSync(dest, 'existing output');
  const holder = await holdOpen(dest, 0);
  const codes: string[] = [];
  let thrown: unknown;
  try {
    replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, {
      rename: (from, to) => {
        try {
          fs.renameSync(from, to);
          codes.push('ok');
        } catch (e) {
          codes.push(code(e));
          throw e;
        }
      },
    });
  } catch (e) {
    thrown = e;
  } finally {
    await holder.release();
  }
  t.diagnostic(json({ attempts: codes.length, codes: [...new Set(codes)] }));
  assert.ok(thrown instanceof UnsafeFileError, `expected UnsafeFileError, got: ${String(thrown)}`);
  assert.ok(codes.length > 1, 'the sharing violation was treated as transient and retried');
  assert.ok(codes.length <= 20, 'and the retries are bounded');
  assert.ok(codes.every((c) => ['EPERM', 'EACCES', 'EBUSY'].includes(c)), `unexpected error codes: ${codes.join(',')}`);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'existing output', 'the destination was not changed');
  assert.equal(tmpName(dir), undefined, 'the staged file was removed');
  assert.deepEqual(leftovers(dir), []);
});

test('win32 E2: a sharing violation that ends during the retries is retried through and the file is replaced', { skip: onWindows ? false : 'Windows only: needs a second process with a real sharing mode' }, async (t: TestContext) => {
  const dir = fresh();
  const dest = path.join(dir, NAME);
  fs.writeFileSync(dest, 'existing output');
  const holder = await holdOpen(dest, 300);
  let attempts = 0;
  let existed: boolean | undefined;
  let thrown: unknown;
  try {
    existed = replaceRegularFile(dir, NAME, 'new data', 0o644, undefined, { rename: (from, to) => { attempts++; fs.renameSync(from, to); } });
  } catch (e) {
    thrown = e;
  } finally {
    await holder.release();
  }
  t.diagnostic(json({ attempts, thrown: thrown === undefined ? null : String(thrown) }));
  assert.equal(thrown, undefined, 'a 300 ms hold is well inside the retry budget');
  assert.equal(existed, true);
  assert.ok(attempts > 1, 'the first attempt really met the holder');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'new data');
  assert.deepEqual(leftovers(dir), []);
});

// ---- Windows: creation through the hard-link strategy leaves nothing behind and names nothing foreign ---------------------------------------------

test('win32: createFileExclusive over a dangling symlink or an existing file never follows or overwrites it (the Windows strategy is the hard-link one)', winOnly, (t: TestContext) => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, 'present.txt'), 'keep');
  assert.equal(createFileExclusive(dir, 'present.txt', 'new', 0o644, {}), false);
  assert.equal(fs.readFileSync(path.join(dir, 'present.txt'), 'utf8'), 'keep');
  const link = path.join(dir, 'dangling.txt');
  try {
    fs.symlinkSync(path.join(dir, 'nowhere.txt'), link);
  } catch (e) {
    return void t.skip(`symlinks need a privilege on this Windows account (${code(e)})`);
  }
  assert.throws(() => createFileExclusive(dir, 'dangling.txt', 'new', 0o644, {}), UnsafeFileError);
  assert.equal(fs.existsSync(path.join(dir, 'nowhere.txt')), false, 'the link target was not created');
  assert.deepEqual(leftovers(dir), []);
});
