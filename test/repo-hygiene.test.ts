import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import ignore from 'ignore';

const root = path.resolve('.');
const SKIP = new Set(['node_modules', 'dist', '.git']);

function walk(dir: string, out: string[] = [], base = root): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    out.push(entry.isDirectory() ? `${rel}/` : rel);
    if (entry.isDirectory()) walk(full, out, base);
  }
  return out;
}

const ARTIFACT = /(^|\/)\.guardian\/|\.(?:db|db-journal|db-shm|db-wal|sqlite|log|tgz)$|(^|\/)\.DS_Store$/;

// The ONE preserved local artifact: the 0.3.1 release tarball is kept next to the sources on purpose (it is git-ignored and never published from here). It is
// allowed only as this exact file at the repository root AND only while its bytes still hash to this value. Nothing else matching *.tgz is, and no other kind
// of artifact is: a different name, a copy in a sub-directory or a tarball with other content is still reported.
const PRESERVED_TARBALL = { path: 'code-guardian-ai-0.3.1.tgz', sha256: 'eab8c5552c4746b5cfce9ffe8e845e11aa95bc8b97f279eedf72e6cee611f2d1' } as const;

function sha256Of(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function findArtifacts(dir: string): string[] {
  return walk(dir, [], dir).filter((p) => {
    if (!ARTIFACT.test(p)) return false;
    if (p !== PRESERVED_TARBALL.path) return true;
    const full = path.join(dir, p);
    const plain = fs.lstatSync(full).isFile(); // a link or directory under that name is not the preserved file
    return !(plain && sha256Of(full) === PRESERVED_TARBALL.sha256);
  });
}

test('the source tree holds no generated databases, caches, logs or tarballs (apart from the one preserved, checksummed release tarball)', () => {
  const found = findArtifacts(root);
  assert.deepEqual(found, [], `remove these runtime artifacts and keep them ignored: ${found.join(', ')}`);
});

test('the preserved tarball exemption is exact: other tarballs, a wrong checksum and a copy elsewhere are all still rejected', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-hygiene-')));
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'code-guardian-ai-0.3.0.tgz'), 'x'); // another version
    fs.writeFileSync(path.join(dir, 'unexpected.tgz'), 'x');
    fs.writeFileSync(path.join(dir, 'sub', PRESERVED_TARBALL.path), 'x'); // right name, not at the root
    fs.writeFileSync(path.join(dir, PRESERVED_TARBALL.path), 'not the preserved bytes'); // right name and place, wrong checksum
    assert.deepEqual(findArtifacts(dir).sort(), [PRESERVED_TARBALL.path, 'code-guardian-ai-0.3.0.tgz', 'sub/' + PRESERVED_TARBALL.path, 'unexpected.tgz'].sort());
    fs.writeFileSync(path.join(dir, 'debug.log'), 'x');
    assert.ok(findArtifacts(dir).includes('debug.log'), 'other artifact kinds are not exempted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the preserved tarball itself, when present, still matches its recorded SHA-256 and is left alone', () => {
  const file = path.join(root, PRESERVED_TARBALL.path);
  if (!fs.existsSync(file)) return; // a fresh clone does not have it; nothing to preserve there
  assert.equal(sha256Of(file), PRESERVED_TARBALL.sha256);
});

test('.gitignore covers every kind of runtime artifact, and keeps .env.example tracked', () => {
  const rules = ignore().add(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'));
  for (const artifact of ['.guardian/cache.db', 'test/fixtures/.guardian/cache.db', 'cache.db', 'x.db-wal', 'x.db-shm', 'x.db-journal', 'x.sqlite', 'debug.log', 'code-guardian-ai-0.3.0.tgz', '.env', '.env.local', 'dist/cli/index.js', 'node_modules/x/index.js']) {
    assert.ok(rules.ignores(artifact), `${artifact} must be ignored`);
  }
  assert.equal(rules.ignores('.env.example'), false);
  assert.equal(rules.ignores('src/db/client.ts'), false, 'source under src/db must stay tracked');
});

test('the published package whitelist excludes tests, sources and runtime state', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { files: string[] };
  assert.deepEqual([...pkg.files].sort(), ['.env.example', 'LICENSE', 'README.md', 'bin', 'dist']);
});
