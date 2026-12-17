#!/usr/bin/env node
// Runs every test file in its own `node --import tsx --test` process and adds up the TAP totals. This is the documented, reproducible form of
// the "file by file" full-suite run in docs/QUALITY-AND-VERIFICATION.md; it does not replace `npm test`, which runs all files in one invocation.
//   node scripts/test-by-file.mjs                 all test/*.test.ts
//   node scripts/test-by-file.mjs test/a.test.ts  only the named files
// Prints one line per file that failed or skipped something, then the totals (test FILES and individual TESTS are counted separately).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const named = process.argv.slice(2);
const files = named.length > 0 ? named : fs.readdirSync('test').filter((f) => f.endsWith('.test.ts')).sort().map((f) => `test/${f}`);
const total = { files: 0, tests: 0, pass: 0, fail: 0, skipped: 0 };
const brokenFiles = [];
const skipping = [];
for (const file of files) {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = `${run.stdout}\n${run.stderr}`;
  const n = (key) => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(text)?.[1] ?? Number.NaN);
  const counts = { tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped') };
  total.files++;
  if (Object.values(counts).some(Number.isNaN)) {
    brokenFiles.push(`${file}: no TAP summary (the file did not run to completion; exit ${run.status})`);
    continue;
  }
  total.tests += counts.tests;
  total.pass += counts.pass;
  total.fail += counts.fail;
  total.skipped += counts.skipped;
  if (counts.fail > 0 || run.status !== 0) brokenFiles.push(`${file}: ${counts.fail} failed (exit ${run.status})`);
  if (counts.skipped > 0) skipping.push(`${file}: ${counts.skipped} skipped`);
}
for (const line of brokenFiles) console.log(`FAILED  ${line}`);
for (const line of skipping) console.log(`skipped ${line}`);
console.log(`node ${process.version} on ${process.platform}-${process.arch}`);
console.log(`test files: ${total.files}   tests: ${total.tests}   passed: ${total.pass}   failed: ${total.fail}   skipped: ${total.skipped}   files that did not run: ${brokenFiles.filter((l) => l.includes('no TAP summary')).length}`);
process.exitCode = brokenFiles.length > 0 ? 1 : 0;
