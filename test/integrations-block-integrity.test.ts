import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { INSTRUCTION_BODY, MD_BEGIN, MD_END } from '../src/integrations/adapters/shared.js';
import { applyRemoval, applySetup, previewRemoval, previewSetup, statusOf } from '../src/integrations/engine.js';
import type { Env, SetupOptions } from '../src/integrations/types.js';

// Regression tests for the managed-block integrity pass: a second copy of a line GuardStack wrote is a duplicate (never "the user's
// line"), and a block with damaged markers is reported by status instead of being shown as a healthy installed block. Temporary
// directories only; no real AI client is started.

const made: string[] = [];
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-blocks-')));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function setupEnv(): Env {
  const root = tmp();
  const home = tmp();
  const cli = path.join(root, 'bin', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  return { platform: process.platform, home, root, cli, pathEnv: '', exists: (f) => fs.existsSync(f) };
}
const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ scope: 'local', mode: 'manual', launcher: 'path', mcp: false, instructions: true, ...o });
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const claude = ADAPTERS['claude-code'];
const instructionsOf = <T extends { edit: { kind: string } }>(list: T[]): T | undefined => list.find((p) => p.edit.kind === 'instructions');

// A repository whose CLAUDE.md holds a fresh GuardStack block (and a line of the user's before it).
function withBlock(eol = '\n'): { env: Env; file: string; good: string } {
  const env = setupEnv();
  const file = path.join(env.root, 'CLAUDE.md');
  fs.writeFileSync(file, `# Mine${eol}`);
  const previews = previewSetup(claude, opts(), env);
  assert.equal(applySetup(claude, opts(), env, previews).failed, null);
  const good = eol === '\n' ? read(file) : read(file).replace(/\n/g, eol);
  fs.writeFileSync(file, good);
  return { env, file, good };
}

// Both commands must refuse and leave the file byte for byte as it was.
function assertRefusedUntouched(env: Env, file: string, text: string, why: RegExp): void {
  fs.writeFileSync(file, text);
  const setup = instructionsOf(previewSetup(claude, opts(), env));
  assert.equal(setup?.action, 'refused', 'setup refuses');
  assert.match(setup?.problem ?? '', why);
  const removal = instructionsOf(previewRemoval(claude, env));
  assert.equal(removal?.action, 'refused', 'removal refuses');
  assert.match(removal?.problem ?? '', why);
  const applied = applyRemoval(claude, env, previewRemoval(claude, env));
  assert.equal(applied.done.filter((d) => d.edit.kind === 'instructions').length, 0);
  assert.equal(read(file), text, 'the file is untouched');
}

const DUPLICATED = /was edited.*duplicated/s;

describe('duplicate copies of generated lines', () => {
  test('a duplicate generated line immediately before the END marker is refused for setup and removal', () => {
    const { env, file, good } = withBlock();
    const last = INSTRUCTION_BODY[INSTRUCTION_BODY.length - 1] as string;
    assertRefusedUntouched(env, file, good.replace(MD_END, `${last}\n${MD_END}`), DUPLICATED);
  });

  test('a duplicate inserted between two generated lines is refused for setup and removal', () => {
    const { env, file, good } = withBlock();
    const second = INSTRUCTION_BODY[1] as string;
    const third = INSTRUCTION_BODY[2] as string;
    assertRefusedUntouched(env, file, good.replace(`${second}\n${third}`, `${second}\n${second}\n${third}`), DUPLICATED);
  });

  test('a duplicate heading is refused for setup and removal', () => {
    const { env, file, good } = withBlock();
    assertRefusedUntouched(env, file, good.replace(`${INSTRUCTION_BODY[0]}\n`, `${INSTRUCTION_BODY[0]}\n${INSTRUCTION_BODY[0]}\n`), DUPLICATED);
  });

  test('a duplicate is refused with CRLF line endings too, and the CRLF file is not rewritten', () => {
    const { env, file, good } = withBlock('\r\n');
    const last = INSTRUCTION_BODY[INSTRUCTION_BODY.length - 1] as string;
    assertRefusedUntouched(env, file, good.replace(MD_END, `${last}\r\n${MD_END}`), DUPLICATED);
  });

  test('status reports the duplicated generated line and does not modify the file', () => {
    const { env, file, good } = withBlock();
    const text = good.replace(MD_END, `${INSTRUCTION_BODY[0]}\n${MD_END}`);
    fs.writeFileSync(file, text);
    const status = statusOf(claude, env);
    assert.ok(status.problems.some((p) => /was edited/.test(p) && p.includes('CLAUDE.md')), status.problems.join('\n'));
    assert.equal(read(file), text);
  });

  test('a legitimate user-added line is kept: setup leaves it byte for byte, removal keeps it and drops only GuardStack lines', () => {
    const { env, file, good } = withBlock();
    const mine = '- Our rule: run `npm test` before every commit.';
    const edited = good.replace(MD_END, `${mine}\n${MD_END}`);
    fs.writeFileSync(file, edited);
    const again = instructionsOf(previewSetup(claude, opts(), env));
    assert.equal(again?.action, 'unchanged');
    assert.equal(read(file), edited);
    assert.equal(statusOf(claude, env).problems.length, 0);
    const done = applyRemoval(claude, env, previewRemoval(claude, env));
    assert.equal(done.failed, null);
    const after = read(file);
    assert.match(after, /Our rule: run `npm test`/);
    assert.match(after, /^# Mine/);
    assert.doesNotMatch(after, /GUARDSTACK/);
    assert.doesNotMatch(after, /find_reusable_code/);
  });
});

describe('damaged managed-block markers are reported, never shown as a healthy block', () => {
  const begin = MD_BEGIN;
  const cases: [string, (good: string) => string, RegExp][] = [
    ['duplicated BEGIN marker', (g) => g.replace(begin, `${begin}\n${begin}`), /BEGIN marker appears 2 times/],
    ['duplicated END marker', (g) => g.replace(MD_END, `${MD_END}\n${MD_END}`), /END marker appears 2 times/],
    ['missing END marker', (g) => g.replace(`${MD_END}\n`, ''), /END marker is missing/],
    ['reversed markers', (g) => g.replace(begin, '@@B@@').replace(MD_END, begin).replace('@@B@@', MD_END), /END marker comes before the BEGIN marker/],
  ];
  for (const [name, damage, why] of cases) {
    test(`${name}: status reports it, setup and removal refuse, nothing is written`, () => {
      const { env, file, good } = withBlock();
      const text = damage(good);
      assert.notEqual(text, good);
      const backupBefore = fs.existsSync(`${file}.guardian-backup`) ? read(`${file}.guardian-backup`) : null; // made by the first, legitimate setup
      fs.writeFileSync(file, text);
      const before = fs.statSync(file).mtimeMs;

      const status = statusOf(claude, env);
      assert.ok(
        status.problems.some((p) => p.includes('CLAUDE.md') && /damaged or duplicated/.test(p) && why.test(p)),
        `status names the damage: ${status.problems.join(' | ')}`,
      );
      assert.equal(status.installed.some((i) => i.edit.kind === 'instructions'), false, 'a damaged block is not listed as installed');
      assert.equal(read(file), text, 'status did not modify the file');
      assert.equal(fs.statSync(file).mtimeMs, before);

      assertRefusedUntouched(env, file, text, /damaged or duplicated/);
      assert.equal(fs.existsSync(`${file}.guardian-backup`) ? read(`${file}.guardian-backup`) : null, backupBefore, 'no backup was made or changed: nothing was written');
    });
  }

  test('a healthy block is still listed as installed with no problem', () => {
    const { env } = withBlock();
    const status = statusOf(claude, env);
    assert.equal(status.installed.some((i) => i.edit.kind === 'instructions'), true);
    assert.deepEqual(status.problems, []);
  });
});
