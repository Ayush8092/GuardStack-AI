import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// M7: a byte-order mark at the start of a GitHub workflow or Dependabot file is invisible in most editors, is not part of what the
// release-gate tests look at, and is a parser-compatibility risk for the files that decide what is published. publish.yml and
// dependabot.yml carried one; every file under .github must be plain UTF-8 without it.

const root = path.resolve(import.meta.dirname, '..');
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));

test('no file under .github starts with a UTF-8 byte-order mark', () => {
  const found = files(path.join(root, '.github'));
  assert.ok(found.length >= 4, `expected the workflow and Dependabot files, found ${found.length}`);
  for (const file of found) {
    const head = fs.readFileSync(file).subarray(0, 3);
    assert.notDeepEqual([...head], [0xef, 0xbb, 0xbf], `${path.relative(root, file)} starts with a byte-order mark`);
  }
});

test('the release workflow and the Dependabot configuration are present and start with their first YAML key', () => {
  assert.match(fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8'), /^name: Publish to npm/);
  assert.match(fs.readFileSync(path.join(root, '.github/dependabot.yml'), 'utf8'), /^version: \d/);
});
