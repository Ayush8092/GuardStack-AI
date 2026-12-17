import fs from 'node:fs';
import path from 'node:path';
import { acquireLockAt, readLockOwner, sleepSync, type ReleaseOutcome } from '../../src/integrations/lock.js';

// Child process for test/m6-state-lock.test.ts. One real process, one job, described as JSON in LOCK_WORKER. Every job prints ONE JSON line.
//   cycle         acquire the lock, increment <counter> inside it (read, pause 1 ms, write), release; `iterations` times. Reports how many
//                 releases did NOT end 'released' (a failed or lost release is a bug in the protocol).
//   read          until <stop> exists, inspect the owner record in a tight loop and keep a handle open on it for `holdMs` each time
//                 (the pattern that made renaming the old lock directory fail with EPERM on Windows). Writes <sync>/<name>.ready only after
//                 it has successfully opened the lock file, while that descriptor is still open (the lock file must exist when the readers start).
//   hold          take the lock, write <sync>/<name>.locked, wait (bounded) for <stop>, release.
//   crash-holding take the lock, write <sync>/<name>.locked and die without releasing (hard exit).
//   crash-reclaim try to take a lock whose owner is dead and die while holding the reclaim claim (afterReclaimClaim seam).
type Job = { mode: 'cycle' | 'read' | 'hold' | 'crash-holding' | 'crash-reclaim'; lockPath: string; sync?: string; name?: string; stop?: string; counter?: string; iterations?: number; holdMs?: number; timeoutMs?: number };
const job = JSON.parse(process.env.LOCK_WORKER ?? '{}') as Job;
const mark = (suffix: string): void => fs.writeFileSync(path.join(job.sync as string, `${job.name}.${suffix}`), String(process.pid));
const waitForFile = (file: string, maxMs = 60_000): void => {
  const end = Date.now() + maxMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw new Error(`worker ${job.name ?? job.mode}: timed out waiting for ${file}`);
    sleepSync(2);
  }
};
const timeoutMs = job.timeoutMs ?? 30_000;

if (job.mode === 'cycle') {
  const bad: ReleaseOutcome[] = [];
  for (let i = 0; i < (job.iterations ?? 1); i++) {
    const lock = acquireLockAt(job.lockPath, { timeoutMs });
    const n = Number(fs.readFileSync(job.counter as string, 'utf8'));
    sleepSync(1);
    fs.writeFileSync(job.counter as string, String(n + 1));
    lock.release();
    const outcome = lock.outcome();
    if (outcome?.status !== 'released') bad.push(outcome ?? { status: 'lost', detail: 'no outcome' });
  }
  console.log(JSON.stringify({ bad }));
} else if (job.mode === 'read') {
  let reads = 0;
  let records = 0;
  let signalled = false;
  while (!fs.existsSync(job.stop as string)) {
    const owner = readLockOwner(job.lockPath);
    if (owner) records++;
    try {
      const fd = fs.openSync(job.lockPath, 'r'); // a handle held open on the lock file itself
      if (!signalled) {
        mark('ready'); // ready only once a handle is really open on the lock file, and while it is still open
        signalled = true;
      }
      sleepSync(job.holdMs ?? 1);
      fs.closeSync(fd);
      reads++;
    } catch {
      // the lock was released or replaced between the calls: not a read
    }
  }
  console.log(JSON.stringify({ reads, records }));
} else if (job.mode === 'hold') {
  const lock = acquireLockAt(job.lockPath, { timeoutMs });
  mark('locked');
  waitForFile(job.stop as string);
  lock.release();
  console.log(JSON.stringify({ outcome: lock.outcome() }));
} else if (job.mode === 'crash-holding') {
  acquireLockAt(job.lockPath, { timeoutMs });
  mark('locked');
  process.exit(3);
} else if (job.mode === 'crash-reclaim') {
  acquireLockAt(job.lockPath, {
    timeoutMs,
    hooks: {
      afterReclaimClaim: () => {
        mark('claimed');
        process.exit(7);
      },
    },
  });
  console.log(JSON.stringify({ unexpected: 'acquired without reclaiming' }));
}
