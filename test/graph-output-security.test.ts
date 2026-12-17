import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { writeOutput } from '../src/cli/commands/graph-output.js';
import { prepareOutputDirectory, replaceRegularFile } from '../src/core/security/safe-file.js';

// Security tests for the file `guardian graph export -o` and `guardian graph report` write. They use no database, no parser and no
// helper that needs one, so they run anywhere Node does. Symbolic links to directories are made as junctions on Windows (no privilege
// needed there); a file symbolic link needs a privilege on some Windows setups, and where it is refused the test says so and checks the
// closest equivalent instead of passing silently.

const made: string[] = [];
const tmp = (prefix = 'guardian-out-'): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const linkDir = (target: string, link: string): void => fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
function linkFile(target: string, link: string, t: TestContext): boolean {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.diagnostic(`file symbolic links are not permitted here (${code}); the closest supported equivalent is checked instead`);
      return false;
    }
    throw error;
  }
}
const names = (dir: string): string[] => fs.readdirSync(dir).sort();
const noStaged = (dir: string): void => assert.deepEqual(names(dir).filter((n) => n.includes('.guardian-')), [], `no staged file or directory is left in ${dir}`);

test('a new file in a new directory chain is created, and the workspace gets only what was asked for', () => {
  const root = tmp();
  const target = path.join(root, '.guardian', 'architecture.html');
  assert.equal(writeOutput(target, '<html>ok</html>\n', root), target);
  assert.equal(fs.readFileSync(target, 'utf8'), '<html>ok</html>\n');
  assert.deepEqual(names(root), ['.guardian']);
  noStaged(path.join(root, '.guardian'));
});

test('an existing ordinary output file is replaced in full and nothing else changes', () => {
  const root = tmp();
  const dir = path.join(root, 'out');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'r.html'), 'old content that is longer than the new one');
  fs.writeFileSync(path.join(dir, 'neighbour.txt'), 'keep');
  writeOutput(path.join(dir, 'r.html'), 'new', root);
  assert.equal(fs.readFileSync(path.join(dir, 'r.html'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(dir, 'neighbour.txt'), 'utf8'), 'keep');
  assert.deepEqual(names(dir), ['neighbour.txt', 'r.html']);
});

test('a symbolic link or junction as a parent directory inside the workspace is refused, and nothing is written through it', () => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  linkDir(outside, path.join(root, 'out'));
  assert.throws(() => writeOutput(path.join(root, 'out', 'r.html'), 'x', root), /symbolic link or junction/);
  assert.deepEqual(names(outside), [], 'the directory the link points to is untouched');
});

test('the default .guardian directory being a link is refused (the hostile-repository case)', () => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  linkDir(outside, path.join(root, '.guardian'));
  assert.throws(() => writeOutput(path.join(root, '.guardian', 'architecture.html'), 'x', root), /symbolic link or junction/);
  assert.deepEqual(names(outside), []);
});

test('a link anywhere in a deeper chain is refused, and directories this call had already created are removed again', () => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  fs.mkdirSync(path.join(root, 'a'));
  linkDir(outside, path.join(root, 'a', 'b'));
  assert.throws(() => writeOutput(path.join(root, 'a', 'b', 'c', 'r.html'), 'x', root), /symbolic link or junction/);
  assert.deepEqual(names(outside), []);
  assert.deepEqual(names(path.join(root, 'a')), ['b'], 'the existing directory a is kept, nothing was added to it');

  const fresh = tmp();
  fs.mkdirSync(path.join(fresh, 'x'));
  assert.throws(() => writeOutput(path.join(fresh, 'x', 'y', 'z', 'r.html'), 'x', fresh, { beforeRename: () => { throw new Error('stop'); } }), /stop/);
  assert.deepEqual(names(path.join(fresh, 'x')), [], 'y and z were made by this call, so they were removed; x existed before and stays');
});

test('a symbolic link as the final destination is refused and its target is not modified', (t) => {
  const root = tmp();
  const victim = path.join(tmp('guardian-victim-'), 'victim.txt');
  fs.writeFileSync(victim, 'precious');
  const link = path.join(root, 'r.html');
  if (linkFile(victim, link, t)) {
    assert.throws(() => writeOutput(link, 'overwritten', root), /symbolic link/);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'precious');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself is left alone');
  } else {
    // Closest equivalent: a directory where the file should be is refused the same way and nothing inside it changes.
    fs.mkdirSync(link);
    assert.throws(() => writeOutput(link, 'x', root), /not a regular file/);
    assert.deepEqual(names(link), []);
  }
  noStaged(root);
});

test('a dangling symbolic link at the destination is refused and its missing target is not created', (t) => {
  const root = tmp();
  const missing = path.join(tmp('guardian-victim-'), 'not-yet.txt');
  const link = path.join(root, 'r.html');
  if (!linkFile(missing, link, t)) return;
  assert.throws(() => writeOutput(link, 'x', root), /symbolic link/);
  assert.equal(fs.existsSync(missing), false);
});

test('a hard-linked destination is refused: the other name must never change', () => {
  const root = tmp();
  const other = path.join(root, 'other.txt');
  fs.writeFileSync(other, 'precious');
  const dest = path.join(root, 'r.html');
  try {
    fs.linkSync(other, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM' || (error as NodeJS.ErrnoException).code === 'ENOSYS') return; // no hard links on this file system
    throw error;
  }
  assert.throws(() => writeOutput(dest, 'x', root), /more than one hard link/);
  assert.equal(fs.readFileSync(other, 'utf8'), 'precious');
});

test('a directory at the destination is refused', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'r.html'));
  assert.throws(() => writeOutput(path.join(root, 'r.html'), 'x', root), /not a regular file/);
});

test('race: a link planted at the destination after the file was staged is not followed and not written through', (t) => {
  const root = tmp();
  const victimDir = tmp('guardian-victim-');
  const victim = path.join(victimDir, 'victim.txt');
  fs.writeFileSync(victim, 'precious');
  const dest = path.join(root, 'r.html');
  let planted = 'link';
  assert.throws(
    () =>
      writeOutput(dest, 'report', root, {
        beforeRename: () => {
          if (!linkFile(victim, dest, t)) {
            planted = 'directory';
            fs.mkdirSync(dest); // closest equivalent where file links are not permitted
          }
        },
      }),
    /symbolic link|not a regular file/,
    `a ${planted} at the destination`,
  );
  assert.equal(fs.readFileSync(victim, 'utf8'), 'precious');
  assert.deepEqual(names(victimDir), ['victim.txt']);
  noStaged(root);
});

test('race: a regular file appearing at the destination while writing is replaced, never opened', () => {
  const root = tmp();
  const dest = path.join(root, 'r.html');
  writeOutput(dest, 'report', root, { beforeRename: () => fs.writeFileSync(dest, 'someone else wrote this first') });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'report', 'rename replaces the entry atomically; the foreign content is not merged or appended to');
  noStaged(root);
});

test('race: the output directory swapped for a link after it was checked is detected, and nothing lands in the new target', (t) => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  const dir = path.join(root, 'out');
  fs.mkdirSync(dir);
  const moved = path.join(root, 'out-moved');
  let swapped = false;
  let threw = false;
  try {
    writeOutput(path.join(dir, 'r.html'), 'report', root, {
      beforeRename: () => {
        try {
          fs.renameSync(dir, moved);
          linkDir(outside, dir);
          swapped = true;
        } catch (error) {
          t.diagnostic(`the directory could not be swapped here (${(error as NodeJS.ErrnoException).code}); the closest equivalent is checked below`);
        }
      },
    });
  } catch (error) {
    threw = true;
    assert.match((error as Error).message, /changed while it was being|symbolic link/);
  }
  assert.equal(threw, swapped, 'the swap is reported exactly when it happened');
  if (swapped) {
    assert.deepEqual(names(outside), [], 'nothing was written into the directory the link points to');
  } else {
    // The swap is not possible on this platform (for example a directory held open on Windows). The closest equivalent that can be
    // reproduced: the link is already in place when the command starts, which is refused before anything is written.
    fs.rmSync(dir, { recursive: true, force: true });
    linkDir(outside, dir);
    assert.throws(() => writeOutput(path.join(dir, 'r.html'), 'x', root), /symbolic link or junction/);
    assert.deepEqual(names(outside), []);
  }
});

test('race: a directory replaced between preparation and the write is caught by the pinned identity', () => {
  const root = tmp();
  const plan = prepareOutputDirectory(root, path.join(root, 'out'));
  fs.renameSync(plan.dir, `${plan.dir}-old`); // kept, so its inode number cannot be reused by the directory made next
  fs.mkdirSync(plan.dir); // same path, different directory
  assert.notEqual(fs.statSync(plan.dir, { bigint: true }).ino, plan.dirId.ino, 'a genuinely different directory');
  assert.throws(() => replaceRegularFile(plan.dir, 'r.html', 'x', 0o644, plan), /changed while it was being prepared/);
  assert.deepEqual(names(plan.dir), []);
});

test('a failed write leaves the existing destination exactly as it was, and removes only the file it staged', () => {
  const root = tmp();
  const dest = path.join(root, 'r.html');
  fs.writeFileSync(dest, 'original');
  assert.throws(() => writeOutput(dest, 'new', root, { afterWrite: () => { throw new Error('disk full'); } }), /disk full/);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
  noStaged(root);
  assert.throws(() => writeOutput(dest, 'new', root, { beforeRename: () => { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
  noStaged(root);
});

test('a failure never deletes a file this command did not create: a foreign file swapped in for the staged one survives', () => {
  const root = tmp();
  const dest = path.join(root, 'r.html');
  fs.writeFileSync(dest, 'original');
  let foreign = '';
  assert.throws(
    () =>
      writeOutput(dest, 'new', root, {
        beforeRename: () => {
          const staged = names(root).find((n) => n.startsWith('.guardian-out-'));
          assert.ok(staged, 'the staged file exists at this point');
          foreign = path.join(root, staged);
          // The original is moved aside rather than deleted, so its inode number cannot be handed to the foreign file (file systems
          // reuse freed numbers at once, which no identity check can tell apart).
          fs.renameSync(foreign, path.join(root, 'moved-aside.tmp'));
          fs.writeFileSync(foreign, 'not ours');
        },
      }),
    /changed while it was being written/,
  );
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'not ours', 'a file whose identity is not the one this call created is left alone');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
});

test('outside the workspace the directory the user typed is used and created; a link as the file itself is still refused', () => {
  const root = tmp();
  const elsewhere = tmp('guardian-elsewhere-');
  writeOutput(path.join(elsewhere, 'deep', 'er', 'g.json'), '{}\n', root);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'deep', 'er', 'g.json'), 'utf8'), '{}\n');
  assert.deepEqual(names(root), [], 'nothing is written into the workspace');
  writeOutput(path.join(elsewhere, 'g2.json'), '{}\n'); // no anchor at all
  assert.ok(fs.existsSync(path.join(elsewhere, 'g2.json')));
});

test('output text is masked, and unusable names are refused with a clear message', () => {
  const root = tmp();
  const secret = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  writeOutput(path.join(root, 'masked.txt'), `token ${secret}`, root);
  assert.equal(fs.readFileSync(path.join(root, 'masked.txt'), 'utf8').includes(secret), false);
  assert.throws(() => writeOutput(path.parse(root).root, 'x', root), /not a file path/);
  if (process.platform === 'win32') assert.throws(() => writeOutput(path.join(root, 'a:b.html'), 'x', root), /not a valid file name/);
});

// ---- The exact race windows Node lets us observe -------------------------------------------------------------------------------
// Node has no openat/renameat, so a path is resolved again by every call. These tests put a swap at each point where one can be placed
// and state what the code does there: detect and refuse, fail without writing, or (the one case that cannot be prevented) replace a link
// at the destination instead of following it. Swapping a directory for a link needs rename + symlink/junction; where the platform
// refuses that, the test says so and checks the unswapped path still succeeds.

function swapForLink(dir: string, moved: string, outside: string, t: TestContext): boolean {
  try {
    fs.renameSync(dir, moved);
    linkDir(outside, dir);
    return true;
  } catch (error) {
    t.diagnostic(`the directory could not be swapped here (${(error as NodeJS.ErrnoException).code}); the swap case is not reproduced on this platform`);
    return false;
  }
}

test('race: an ancestor swapped for a link while the walk is still creating directories below it is refused, and what the walk made is removed', (t) => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  fs.mkdirSync(path.join(outside, 'b'));
  let swapped = false;
  let threw = false;
  try {
    prepareOutputDirectory(root, path.join(root, 'a', 'b', 'c'), {
      afterComponent: (_p, index) => {
        if (index === 1) swapped = swapForLink(path.join(root, 'a'), path.join(root, 'a-moved'), outside, t);
      },
    });
  } catch (error) {
    threw = true;
    assert.match((error as Error).message, /symbolic link or junction|replaced by a different directory|changed while/);
  }
  assert.equal(threw, swapped, 'the swap is refused exactly when it happened');
  if (swapped) {
    assert.deepEqual(names(path.join(outside, 'b')), [], 'the directory the walk created through the link was removed again, and nothing else was added');
    assert.deepEqual(names(outside), ['b']);
  }
});

test('race: an ancestor of the output directory swapped after preparation is caught before anything is staged', (t) => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  fs.mkdirSync(path.join(outside, 'out'));
  const plan = prepareOutputDirectory(root, path.join(root, 'a', 'out'));
  if (!swapForLink(path.join(root, 'a'), path.join(root, 'a-moved'), outside, t)) {
    assert.equal(replaceRegularFile(plan.dir, 'r.html', 'x', 0o644, plan), false, 'without a swap the write succeeds');
    return;
  }
  assert.throws(() => replaceRegularFile(plan.dir, 'r.html', 'x', 0o644, plan), /changed while it was being prepared|symbolic link or junction|replaced by a different directory/);
  assert.deepEqual(names(path.join(outside, 'out')), []);
});

test('race, last window: after every check and immediately before rename, a link planted at the destination is replaced, never followed', (t) => {
  const root = tmp();
  const victimDir = tmp('guardian-victim-');
  const victim = path.join(victimDir, 'victim.txt');
  fs.writeFileSync(victim, 'precious');
  const dest = path.join(root, 'r.html');
  let linked = false;
  writeOutput(dest, 'report', root, {
    beforeRenameCall: () => {
      linked = linkFile(victim, dest, t);
      if (!linked) fs.writeFileSync(dest, 'foreign regular file');
    },
  });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'precious', 'nothing was written through the link');
  assert.equal(fs.lstatSync(dest).isSymbolicLink(), false, 'the link entry was replaced by the new file');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'report');
  assert.deepEqual(names(victimDir), ['victim.txt']);
  noStaged(root);
});

test('race, last window: the output directory swapped for a link immediately before rename makes the rename fail; nothing is written through it', (t) => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  fs.mkdirSync(path.join(outside, 'out'));
  const dir = path.join(root, 'out');
  let swapped = false;
  const attempt = (): void => {
    writeOutput(path.join(dir, 'r.html'), 'report', root, { beforeRenameCall: () => void (swapped = swapForLink(dir, path.join(root, 'out-moved'), outside, t)) });
  };
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  try {
    attempt();
    assert.equal(swapped, false, 'a swap that happened must have made the write fail');
  } catch (error) {
    assert.equal(swapped, true);
    assert.match((error as Error).message, /ENOENT|no such file|cannot find|changed while|symbolic link/i);
  }
  assert.deepEqual(names(path.join(outside, 'out')), [], 'the staged file name is not present in the new target, so the rename cannot land there');
});

test('race, after rename: an ancestor swapped right after the rename is reported; the file is in the directory that was verified, not in the link target', (t) => {
  const root = tmp();
  const outside = tmp('guardian-victim-');
  fs.mkdirSync(path.join(outside, 'out'));
  const dir = path.join(root, 'out');
  fs.mkdirSync(dir);
  const moved = path.join(root, 'out-moved');
  let swapped = false;
  let threw = false;
  try {
    writeOutput(path.join(dir, 'r.html'), 'report', root, { afterRename: () => void (swapped = swapForLink(dir, moved, outside, t)) });
  } catch (error) {
    threw = true;
    assert.match((error as Error).message, /changed while|symbolic link|replaced by a different/);
  }
  assert.equal(threw, swapped);
  if (swapped) {
    assert.equal(fs.readFileSync(path.join(moved, 'r.html'), 'utf8'), 'report', 'the write itself had already happened inside the verified directory');
    assert.deepEqual(names(path.join(outside, 'out')), []);
  }
});

test('the staged file name is not guessable from the process id or a short random value', () => {
  const root = tmp();
  const seen: string[] = [];
  writeOutput(path.join(root, 'r.html'), 'x', root, { beforeRename: () => seen.push(...names(root).filter((n) => n.startsWith('.guardian-out-'))) });
  assert.equal(seen.length, 1);
  assert.match(seen[0] as string, /^\.guardian-out-\d+-[0-9a-f]{24}\.tmp$/);
});
