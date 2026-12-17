import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

async function run(files: Record<string, string>): Promise<Finding[]> {
  const ctx = context(workspace(files));
  return analyzeProject(await indexProject(ctx), ctx.config).findings;
}
const wrappers = (f: Finding[]): Finding[] => f.filter((x) => x.rule === 'redundant-wrapper');
const keyed = (f: Finding[], needle: string): Finding | undefined => wrappers(f).find((x) => x.key.includes(needle));

const TARGET = `export function normalizeEmail(input: string, strict: boolean): string {
  const trimmed = input.trim().toLowerCase();
  if (strict && !trimmed.includes('@')) throw new Error('bad email');
  return trimmed;
}
`;
// `src/` is not a runtime directory and `app/` is not a framework file, so the wrapper rule is allowed to speak.
const wrapper = (importLine: string, call: string): string => `${importLine}
export function cleanEmail(input: string, strict: boolean): string {
  return ${call}(input, strict);
}
`;

test('a named import resolves to the function it names', async () => {
  const f = await run({ 'src/email.ts': TARGET, 'src/app.ts': wrapper("import { normalizeEmail } from './email';", 'normalizeEmail') });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit, 'wrapper reported');
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail \(src\/email\.ts:/);
});

test('an import alias is followed to the imported function (previously reported as a global and skipped)', async () => {
  const f = await run({ 'src/email.ts': TARGET, 'src/app.ts': wrapper("import { normalizeEmail as norm } from './email';", 'norm') });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit, 'aliased wrapper reported');
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail \(src\/email\.ts:/);
  assert.match(hit.evidence.join('\n'), /as 'norm'/);
});

test('a default import resolves to the default-exported function', async () => {
  const f = await run({
    'src/email.ts': TARGET.replace('export function normalizeEmail', 'export default function normalizeEmail'),
    'src/app.ts': wrapper("import clean from './email';", 'clean'),
  });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit, 'default-import wrapper reported');
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail/);
});

test('a namespace import member call is a forward to that module function', async () => {
  const f = await run({ 'src/email.ts': TARGET, 'src/app.ts': wrapper("import * as mail from './email';", 'mail.normalizeEmail') });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit, 'namespace wrapper reported');
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail \(src\/email\.ts:/);
});

test('a method call on a value that is not a module is never a forward', async () => {
  const f = await run({
    'src/email.ts': TARGET,
    'src/app.ts': `import { normalizeEmail } from './email';\nconst service = { normalizeEmail };\nexport function cleanEmail(input: string, strict: boolean): string {\n  return service.normalizeEmail(input, strict);\n}\n`,
  });
  assert.equal(keyed(f, 'cleanEmail'), undefined);
});

test('a member call on a named import is not matched to a module function', async () => {
  const f = await run({
    'src/email.ts': TARGET,
    'src/app.ts': `import { normalizeEmail } from './email';\nexport function cleanEmail(input: string, strict: boolean): string {\n  return normalizeEmail.call(input, strict);\n}\n`,
  });
  assert.equal(keyed(f, 'cleanEmail'), undefined);
});

test('a barrel file is followed (one level)', async () => {
  const f = await run({
    'src/email.ts': TARGET,
    'src/index.ts': `export { normalizeEmail } from './email';\n`,
    'src/app.ts': wrapper("import { normalizeEmail } from './index';", 'normalizeEmail'),
  });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit);
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail \(src\/email\.ts:/);
});

test('multi-level re-exports with renames and export * are followed to the defining function', async () => {
  const f = await run({
    'src/lib/email.ts': TARGET,
    'src/lib/index.ts': `export { normalizeEmail as emailNormalizer } from './email';\n`,
    'src/api/index.ts': `export * from '../lib';\n`,
    'src/public.ts': `export * from './api';\n`,
    'src/app.ts': wrapper("import { emailNormalizer as clean } from './public';", 'clean'),
  });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit, 'wrapper reported through 3 barrels');
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail \(src\/lib\/email\.ts:/);
  assert.match(hit.evidence.join('\n'), /through /);
  assert.equal(hit.confidence, 'low', 'the wrapper is exported, so it may be a deliberate public alias');
});

test('a default export re-exported as a named export is followed', async () => {
  const f = await run({
    'src/email.ts': TARGET.replace('export function normalizeEmail', 'export default function normalizeEmail'),
    'src/index.ts': `export { default as normalizeEmail } from './email';\n`,
    'src/app.ts': wrapper("import { normalizeEmail } from './index';", 'normalizeEmail'),
  });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit);
  assert.match(hit.evidence.join('\n'), /resolves to normalizeEmail/);
});

test('a barrel cycle terminates and is not reported as resolved', async () => {
  const f = await run({
    'src/a.ts': `export * from './b';\n`,
    'src/b.ts': `export * from './a';\n`,
    'src/app.ts': wrapper("import { normalizeEmail } from './a';", 'normalizeEmail'),
  });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit, 'still reported, but unresolved');
  assert.equal(hit.confidence, 'low');
  assert.match(hit.evidence.join('\n'), /could not be resolved/);
});

test('two different files exporting the same name through one barrel are ambiguous, not guessed', async () => {
  const f = await run({
    'src/one.ts': TARGET,
    'src/two.ts': TARGET,
    'src/index.ts': `export * from './one';\nexport * from './two';\n`,
    'src/app.ts': wrapper("import { normalizeEmail } from './index';", 'normalizeEmail'),
  });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit);
  assert.match(hit.evidence.join('\n'), /more than one file/);
});

test('an aliased callee with a different arity is still an adapter, not a wrapper', async () => {
  const f = await run({
    'src/email.ts': `export function normalizeEmail(input: string): string {\n  return input.trim().toLowerCase();\n}\n`,
    'src/app.ts': wrapper("import { normalizeEmail as norm } from './email';", 'norm'),
  });
  assert.equal(keyed(f, 'cleanEmail'), undefined);
});

test('an alias from a package is not resolved and stays low confidence', async () => {
  const f = await run({ 'src/app.ts': wrapper("import { normalize as norm } from 'validator';", 'norm') });
  const hit = keyed(f, 'cleanEmail');
  assert.ok(hit);
  assert.equal(hit.confidence, 'low');
});

test('Python: aliased from-import, module alias and package __init__ re-export are resolved', async () => {
  const lib = `def normalize_email(value, strict):\n    cleaned = value.strip().lower()\n    if strict and "@" not in cleaned:\n        raise ValueError("bad email")\n    return cleaned\n`;
  const files = {
    'pkg/__init__.py': 'from .email import normalize_email as norm_email\n',
    'pkg/email.py': lib,
    'app/__init__.py': '',
    'app/direct.py': 'from pkg.email import normalize_email as norm\n\n\ndef clean(value, strict):\n    return norm(value, strict)\n',
    'app/module.py': 'import pkg.email as mail\n\n\ndef clean_mod(value, strict):\n    return mail.normalize_email(value, strict)\n',
    'app/barrel.py': 'from pkg import norm_email\n\n\ndef clean_barrel(value, strict):\n    return norm_email(value, strict)\n',
    'app/method.py': 'class Holder:\n    pass\n\n\nholder = Holder()\n\n\ndef clean_method(value, strict):\n    return holder.normalize_email(value, strict)\n',
  };
  const f = await run(files);
  for (const name of ['clean', 'clean_mod', 'clean_barrel']) {
    const hit = keyed(f, `:${name}`);
    assert.ok(hit, `${name} reported: ${JSON.stringify(wrappers(f).map((x) => x.key))}`);
    assert.match(hit.evidence.join('\n'), /resolves to normalize_email \(pkg\/email\.py:/, name);
  }
  assert.equal(keyed(f, ':clean_method'), undefined, 'a method call on an arbitrary object is not a forward');
});
