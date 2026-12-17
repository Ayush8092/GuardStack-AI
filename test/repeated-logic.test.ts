import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { analyzeProject, type Finding } from '../src/core/ast/analysis.js';
import { parseCachedInfo } from '../src/core/ast/cached-info.js';
import { indexProject } from '../src/core/ast/indexer.js';
import { CACHE_VERSION } from '../src/db/schema.js';
import { cleanup, context, workspace, privateStateHome, write } from './helpers.js';

after(cleanup);

async function run(files: Record<string, string>, config: Record<string, unknown> = {}): Promise<Finding[]> {
  const ctx = context(workspace(files), config);
  return analyzeProject(await indexProject(ctx), ctx.config).findings;
}
const repeated = (findings: Finding[]): Finding[] => findings.filter((f) => f.rule === 'repeated-logic');

// Three consecutive statements with a branch and calls, shared by two functions whose other statements differ.
const SERVICE = `import { fetchAccount, audit, notify, charge } from './svc';

export function closeAccount(accountId: string) {
  const started = Date.now();
  const account = fetchAccount(accountId);
  if (!account || account.status === 'closed') {
    audit('missing', accountId);
    throw new Error('Account not available: ' + accountId);
  }
  const owner = account.owner;
  const balance = account.balance - account.fees;
  notify(owner, 'closing');
  return { balance, started };
}

export function refundAccount(accountId: string, reason: string) {
  const ticket = reason.trim().toLowerCase();
  const tag = 'refund-' + ticket;
  const acct = fetchAccount(accountId);
  if (!acct || acct.status === 'closed') {
    audit('missing', accountId);
    throw new Error('Account not available: ' + accountId);
  }
  const holder = acct.owner;
  charge(holder, -acct.balance, tag);
  return tag;
}
`;

test('the same run of statements in two different functions is reported as repeated logic, low and never confirmed', async () => {
  const found = repeated(await run({ 'src/service.ts': SERVICE }));
  assert.equal(found.length, 1, JSON.stringify(found.map((f) => f.key)));
  const f = found[0];
  assert.equal(f.severity, 'low');
  assert.equal(f.confidence, 'low');
  assert.equal(f.duplicate?.detection, 'repeated');
  assert.equal(f.duplicate?.similarityMethod, 'identical-block');
  assert.equal(f.duplicate?.reuse, undefined, 'no canonical implementation is invented for a shared block');
  assert.match(f.message, /not a confirmed duplicate/);
  const names = f.duplicate?.locations.map((l) => l.name).sort();
  assert.deepEqual(names, ['closeAccount', 'refundAccount']);
  for (const l of f.duplicate?.locations ?? []) assert.ok(l.line > 0);
  assert.ok(f.duplicate?.caveats.some((c) => /behaviour was not compared/.test(c)));
});

test('repeated-logic output is deterministic and stable across runs', async () => {
  const a = repeated(await run({ 'src/service.ts': SERVICE })).map((f) => [f.key, f.line, f.message]);
  const b = repeated(await run({ 'src/service.ts': SERVICE })).map((f) => [f.key, f.line, f.message]);
  assert.deepEqual(a, b);
});

test('the rule can be turned off in the configuration', async () => {
  const found = repeated(await run({ 'src/service.ts': SERVICE }, { rules: { 'repeated-logic': 'off' } }));
  assert.equal(found.length, 0);
});

test('Python functions that share a run of statements are reported too', async () => {
  const py = `def close_account(account_id):
    started = time.time()
    account = fetch_account(account_id)
    if account is None or account.status == "closed":
        audit("missing", account_id)
        raise ValueError("Account not available")
    payer = account.owner
    balance = account.balance - account.fees
    notify(payer, "closing")
    return balance, started


def refund_account(account_id, reason):
    ticket = reason.strip().lower()
    tag = "refund-" + ticket
    account = fetch_account(account_id)
    if account is None or account.status == "closed":
        audit("missing", account_id)
        raise ValueError("Account not available")
    payee = account.owner
    charge(payee, -account.balance, tag)
    return tag
`;
  const found = repeated(await run({ 'billing.py': py }));
  assert.equal(found.length, 1, JSON.stringify(found.map((f) => f.key)));
});

test('negative: repeated plain assignments carry no logic and are not reported', async () => {
  const files = {
    'src/a.ts': `export function readA(o: any) {\n  const first = o.alpha.value;\n  const second = o.beta.value;\n  const third = o.gamma.value;\n  const fourth = o.delta.value;\n  const fifth = o.epsilon.value;\n  return [first, second, third, fourth, fifth, 1];\n}\n`,
    'src/b.ts': `export function readB(o: any) {\n  const x = o.zeta.value;\n  const first = o.alpha.value;\n  const second = o.beta.value;\n  const third = o.gamma.value;\n  const fourth = o.delta.value;\n  const fifth = o.epsilon.value;\n  return [first, second, third, fourth, fifth, x];\n}\n`,
  };
  assert.equal(repeated(await run(files)).length, 0);
});

test('negative: one repeated call (logging) is not repeated business logic', async () => {
  const log = (n: string) => `export function ${n}(logger: any, id: string) {\n  const t = Date.now();\n  logger.info('start step one of the long running job', id);\n  logger.info('start step one of the long running job', id);\n  logger.info('start step one of the long running job', id);\n  return t + ${n.length};\n}\n`;
  assert.equal(repeated(await run({ 'src/a.ts': log('jobA'), 'src/b.ts': log('jobB') })).length, 0);
});

test('negative: a different external call makes the block different logic', async () => {
  const other = SERVICE.replace(/fetchAccount\(accountId\)/, 'loadAccount(accountId)').replace("import { fetchAccount,", "import { loadAccount, fetchAccount,");
  assert.equal(repeated(await run({ 'src/service.ts': other })).length, 0);
});

test('negative: functions that are whole-function duplicates are reported once as a duplicate, not again as repeated logic', async () => {
  const fn = (name: string) => SERVICE.split('export function refundAccount')[0].replace('closeAccount', name).replace("import { fetchAccount, audit, notify, charge } from './svc';\n\n", '');
  const header = "import { fetchAccount, audit, notify } from './svc';\n";
  const findings = await run({ 'src/a.ts': header + fn('closeAccountA'), 'src/b.ts': header + fn('closeAccountB') });
  assert.equal(repeated(findings).length, 0, JSON.stringify(findings.map((f) => f.rule)));
  assert.ok(findings.some((f) => f.rule === 'duplicate-body' || f.rule === 'similar-structure'));
});

test('negative: React components and test files are not compared for repeated logic', async () => {
  const jsx = SERVICE.replace('return { balance, started };', 'return <div>{balance}</div>;').replace('return tag;', 'return <span>{tag}</span>;');
  assert.equal(repeated(await run({ 'src/service.tsx': jsx })).length, 0);
  assert.equal(repeated(await run({ 'test/service.test.ts': SERVICE })).length, 0);
});

test('cache validation accepts window facts and rejects malformed ones', () => {
  const base = (windows: unknown) =>
    JSON.stringify({ path: 'a.ts', lang: 'typescript', bytes: 1, lines: 1, symbols: [{ name: 'f', kind: 'function', line: 1, signature: 'function f()', windows }], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false });
  assert.ok(parseCachedInfo(base([{ h: 'abc123abc123', line: 2, end: 4 }]), 'a.ts'));
  assert.ok(parseCachedInfo(base(undefined), 'a.ts'));
  assert.equal(parseCachedInfo(base([{ h: 5, line: 2, end: 4 }]), 'a.ts'), null);
  assert.equal(parseCachedInfo(base([{ h: 'x', line: 4, end: 2 }]), 'a.ts'), null);
  assert.equal(parseCachedInfo(base(Array.from({ length: 25 }, () => ({ h: 'x', line: 1, end: 2 }))), 'a.ts'), null);
});

// ---- Regression cases: edge cases the first version of the detector would have missed or reported twice.

// A run of statements with a branch, a throw and calls. `v` is the local name, so the same logic can be written with other names.
const RUN = (v: string, id = 'accountId'): string =>
  `  const ${v} = fetchAccount(${id});\n  if (!${v} || ${v}.status === 'closed') {\n    audit('missing', ${id});\n    throw new Error('Account not available: ' + ${id});\n  }\n  const ${v}Owner = ${v}.owner;\n`;
const HEAD = "import { fetchAccount, audit, notify, charge, log } from './svc';\n\n";
// Statements that exist only in one function, so that the functions as a whole stay far from each other (the near-duplicate rule must not apply).
const OWN = (k: string): string =>
  `  const ${k}One = ${k}Load(accountId);\n  ${k}Send(${k}One, '${k}');\n  const ${k}Two = ${k}One.items.filter((x: any) => x.${k}Flag).map((x: any) => ${k}Pick(x, ${k}One));\n  for (const entry of ${k}Two) {\n    ${k}Save(entry, ${k}Two.length);\n    ${k}Count[entry.${k}Id] = (${k}Count[entry.${k}Id] ?? 0) + 1;\n  }\n  while (${k}Two.length > 100) {\n    ${k}Two.pop();\n  }\n  try {\n    ${k}Done(accountId, ${k}Two.length);\n  } catch (err) {\n    ${k}Fail(err, ${k}One);\n  }\n`;
const fn = (name: string, before: string, run: string, after: string): string => `export function ${name}(accountId: string) {\n${before}${run}${after}}\n`;

test('a shared run longer than one window is one finding that spans the whole run', async () => {
  // The longer run is written with the same variable names in both functions here; the tests below show that other names give the same result.
  const long = (v: string): string => `${RUN(v)}  const ${v}Fees = ${v}.fees.map((fee: number) => fee * 2);\n  notify(${v}Owner, ${v}Fees.length);\n`;
  const src = HEAD + fn('closeAccount', "  const started = Date.now();\n", long('account'), '  return started;\n') + '\n' + fn('refundAccount', "  const ticket = String(Math.random());\n  log('refund', ticket);\n", long('account'), "  charge(accountOwner, 1, ticket);\n  return ticket;\n");
  const found = repeated(await run({ 'src/service.ts': src }));
  assert.equal(found.length, 1, JSON.stringify(found.map((f) => [f.key, f.line])));
  const [first, second] = found[0].duplicate?.locations ?? [];
  assert.ok((first.end ?? 0) - first.line >= 7, `block spans ${first.line}-${first.end}`);
  assert.ok((second.end ?? 0) - second.line >= 7, `block spans ${second.line}-${second.end}`);
  assert.equal(found[0].line, first.line, 'the finding is reported at the start of the block, not at the function');
});

test('three functions that share a block give one finding per pair, and a new copy adds only the pairs it takes part in', async () => {
  const three = HEAD + fn('closeAccount', OWN('close'), RUN('account'), '  return closeTwo;\n') + '\n' + fn('refundAccount', OWN('refund'), RUN('acct'), '  return refundTwo;\n') + '\n' + fn('freezeAccount', OWN('freeze'), RUN('record'), '  return freezeTwo;\n');
  const before = repeated(await run({ 'src/service.ts': three }));
  assert.equal(before.length, 3, JSON.stringify(before.map((f) => f.key)));
  assert.equal(new Set(before.map((f) => f.key)).size, 3);

  const four = three + '\n' + fn('archiveAccount', OWN('archive'), RUN('entry'), '  return archiveTwo;\n');
  const all = await run({ 'src/service.ts': four });
  assert.ok(!all.some((f) => f.rule === 'near-duplicate' || f.rule === 'similar-structure' || f.rule === 'duplicate-body'), JSON.stringify(all.filter((f) => /duplicate|similar/.test(f.rule)).map((f) => [f.rule, f.message.slice(0, 150)])));
  const after = repeated(all);
  assert.equal(after.length, 6);
  const keys = new Set(after.map((f) => f.key));
  for (const f of before) assert.ok(keys.has(f.key), `the earlier pair keeps its identity: ${f.key}`);
  assert.equal(after.filter((f) => !before.some((b) => b.key === f.key)).length, 3, 'exactly the three pairs that involve archiveAccount are new');
});

test('finding identity does not depend on line positions or on the order the functions are written in', async () => {
  const a = fn('closeAccount', OWN('close'), RUN('account'), '  return closeTwo;\n');
  const b = fn('refundAccount', OWN('refund'), RUN('acct'), '  return refundTwo;\n');
  const one = repeated(await run({ 'src/service.ts': HEAD + a + '\n' + b }));
  const two = repeated(await run({ 'src/service.ts': HEAD + '// moved down by a comment\n// and another one\n\n' + b + '\n' + a }));
  assert.equal(one.length, 1);
  assert.equal(two.length, 1);
  assert.equal(one[0].key, two[0].key);
  assert.notEqual(one[0].line, two[0].line, 'the location follows the code, the identity does not');
  assert.match(one[0].key, /^repeated-logic\|src\/service\.ts:closeAccount,src\/service\.ts:refundAccount\|[0-9a-f]{12}(?:\+[0-9a-f]{12})*$/, 'the key is the two functions and the hashes of the block: no line number');
});

test('variable names do not matter: names declared inside the run, parameters and variables declared before it are all renamed', async () => {
  const inside = repeated(await run({ 'src/service.ts': HEAD + fn('closeAccount', "  const started = Date.now();\n", RUN('account'), '  return started;\n') + '\n' + fn('refundAccount', "  const ticket = String(Math.random());\n  log('refund', ticket);\n", RUN('somethingElseEntirely'), "  return ticket;\n") }));
  assert.equal(inside.length, 1, 'the declared local names differ and that does not matter');
  const param = repeated(await run({ 'src/service.ts': HEAD + fn('closeAccount', "  const started = Date.now();\n", RUN('account'), '  return started;\n') + '\n' + `export function refundAccount(id: string) {\n  const ticket = String(Math.random());\n  log('refund', ticket);\n${RUN('acct', 'id')}  return ticket;\n}\n` }));
  assert.equal(param.length, 1, 'a parameter with another name is the same parameter in the same place');
  assert.deepEqual((param[0].duplicate?.locations ?? []).map((l) => l.name).sort(), ['closeAccount', 'refundAccount']);

  // A variable declared before the run and only used by it.
  const outer = (seed: string, name: string, own: string): string =>
    `export function ${name}(accountId: string) {\n${own}  const ${seed} = makeSeed(accountId);\n  const rows = loadRows(${seed});\n  if (!rows.length) {\n    audit('empty', ${seed});\n    throw new Error('No rows for ' + ${seed});\n  }\n  const first = rows[0];\n  return first;\n}\n`;
  const head = "import { makeSeed, loadRows, audit, log } from './svc';\n\n";
  const before = repeated(await run({ 'src/outer.ts': head + outer('seed', 'closeRows', "  log('close', accountId);\n") + '\n' + outer('token', 'refundRows', "  const ticket = String(Math.random());\n  log('refund', ticket);\n  log('again', ticket);\n") }));
  assert.equal(before.length, 1, JSON.stringify(before.map((f) => f.key)));
});

test('renaming stays safe: different roles, different callees and different member names are different blocks', async () => {
  const head = "import { makeSeed, makeSalt, loadRows, loadItems, audit, log, save } from './svc';\n\n";
  // Each function also has statements of its own, and its leading declarations call another function (`mk`), so that only the block under test can be shared.
  const make = (name: string, k: string, seed: string, other: string, last: string, load = 'loadRows', mk = 'makeSeed'): string =>
    `export function ${name}(accountId: string) {\n${OWN(k)}  const ${seed} = ${mk}(accountId);\n  const ${other} = ${mk}(accountId + 'x');\n  const rows = ${load}(${seed});\n  if (!rows.length) {\n    audit('empty', ${seed});\n    ${last}\n  }\n  const first = rows[0];\n  return first;\n}\n`;
  const pair = async (a: string, b: string): Promise<Finding[]> => repeated(await run({ 'src/a.ts': head + a, 'src/b.ts': head + b }));
  // One variable used twice in a call against two different variables: not the same shape.
  const roles = await pair(make('closeRows', 'close', 'seed', 'spare', 'save(seed, seed);'), make('refundRows', 'refund', 'token', 'spare', 'save(token, spare);', 'loadRows', 'makeSalt'));
  assert.equal(roles.length, 0, JSON.stringify(roles.map((f) => f.key)));
  // The same variables in the same roles match whatever they are called.
  const renamed = await pair(make('closeRows', 'close', 'seed', 'spare', 'save(seed, spare);'), make('refundRows', 'refund', 'token', 'extra', 'save(token, extra);', 'loadRows', 'makeSalt'));
  assert.equal(renamed.length, 1, JSON.stringify(renamed.map((f) => f.key)));
  // A name that is not declared in the function (a called function from an import) is never renamed.
  const imported = await pair(make('closeRows', 'close', 'seed', 'spare', 'save(seed, spare);'), make('refundRows', 'refund', 'token', 'extra', 'save(token, extra);', 'loadItems', 'makeSalt'));
  // Only the statements that do not mention the other callee are still shared: the block is shorter, and it excludes the call.
  const span = (f: Finding): number => (f.duplicate?.locations[0].end ?? 0) - (f.duplicate?.locations[0].line ?? 0);
  assert.equal(imported.length <= 1, true, JSON.stringify(imported.map((f) => f.key)));
  for (const f of imported) assert.ok(span(f) < span(renamed[0]), `the shared block shrank from ${span(renamed[0])} to ${span(f)} lines`);
});

test('Python: a member name or a keyword-argument name that equals a local variable is not renamed', async () => {
  const file = (name: string, local: string, member: string, kw: string): string =>
    `def ${name}(account_id):\n    started = time.time()\n    ${local} = compute_limit(account_id)\n    conn = connect(host, ${kw}=${local})\n    if conn is None:\n        audit("down", account_id, conn.${member})\n        raise ValueError("no connection")\n    data = conn.read(${kw}=${local})\n    return started, data\n`;
  const windowsOf = async (src: string): Promise<Map<string, string[]>> => {
    const ctx = context(workspace({ 'sync.py': src }));
    const project = await indexProject(ctx);
    const out = new Map<string, string[]>();
    for (const sym of project.files[0].symbols) out.set(sym.name, (sym.windows ?? []).map((w) => w.h));
    return out;
  };
  const shared = (a: string[] = [], b: string[] = []): string[] => a.filter((h) => b.includes(h));

  // The same code under other variable names shares its windows; that is the baseline for the two cases below.
  const same = await windowsOf(file('sync_a', 'timeout', 'state', 'limit') + '\n\n' + file('sync_b', 'budget', 'state', 'limit'));
  const baseline = shared(same.get('sync_a'), same.get('sync_b')).length;
  assert.ok(baseline > 1, `the renamed copy shares ${baseline} windows`);

  // Keyword names differ (`timeout=` against `retries=`) although each is also the name of a local: not the same call.
  const kw = await windowsOf(file('sync_a', 'timeout', 'state', 'timeout') + '\n\n' + file('sync_b', 'retries', 'state', 'retries'));
  assert.ok((kw.get('sync_a') ?? []).length > 0, 'windows were extracted');
  assert.ok(shared(kw.get('sync_a'), kw.get('sync_b')).length < baseline, 'windows that contain the keyword argument no longer match');

  // Member names differ (`.owner` against `.state`) although a local has that name: not the same access.
  const member = await windowsOf(file('sync_a', 'owner', 'owner', 'limit') + '\n\n' + file('sync_b', 'state', 'owner', 'limit').replace('conn.owner', 'conn.state'));
  assert.ok(shared(member.get('sync_a'), member.get('sync_b')).length < baseline, 'windows that contain the member access no longer match');
});

test('methods are compared too: across classes, inside one class, and in Python classes', async () => {
  const indent = (s: string): string => s.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');
  const method = (name: string, own: string, run: string): string => `  ${name}(accountId: string) {\n${indent(own)}${run}    return ${name}Two;\n  }\n`;
  const ts = HEAD + `export class Closer {\n${method('close', OWN('close'), indent(RUN('account')))}}\n\nexport class Refunder {\n${method('refund', OWN('refund'), indent(RUN('acct')))}${method('retry', OWN('retry'), indent(RUN('entry')))}}\n`;
  const tsAll = await run({ 'src/classes.ts': ts });
  assert.ok(!tsAll.some((f) => f.rule === 'near-duplicate' || f.rule === 'similar-structure' || f.rule === 'duplicate-body'), JSON.stringify(tsAll.map((f) => f.rule)));
  const names = repeated(tsAll).map((f) => (f.duplicate?.locations ?? []).map((l) => l.name).sort().join(' / ')).sort();
  assert.deepEqual(names, ['Closer.close / Refunder.refund', 'Closer.close / Refunder.retry', 'Refunder.refund / Refunder.retry']);

  const py = `class Closer:\n    def close(self, account_id):\n        started = time.time()\n        account = fetch_account(account_id)\n        if account is None or account.status == "closed":\n            audit("missing", account_id)\n            raise ValueError("Account not available")\n        payer = account.owner\n        return started\n\n\nclass Refunder:\n    def refund(self, account_id):\n        ticket = str(random.random())\n        log("refund", ticket)\n        acct = fetch_account(account_id)\n        if acct is None or acct.status == "closed":\n            audit("missing", account_id)\n            raise ValueError("Account not available")\n        holder = acct.owner\n        return ticket\n`;
  const found = repeated(await run({ 'billing.py': py }));
  assert.equal(found.length, 1);
  assert.deepEqual((found[0].duplicate?.locations ?? []).map((l) => l.name).sort(), ['Closer.close', 'Refunder.refund']);
});

test('a pair that the near-duplicate rule already reports is not reported again as repeated logic', async () => {
  const shared = Array.from({ length: 14 }, (_, i) => `  const step${i} = fetchAccount(accountId + '${i}');\n  if (!step${i}) {\n    audit('missing ${i}', accountId);\n  }\n`).join('');
  const make = (name: string, extra: string): string => `export function ${name}(accountId: string) {\n${shared}${extra}  return accountId;\n}\n`;
  const findings = await run({ 'src/a.ts': HEAD + make('closeAll', "  notify(accountId, 'closing');\n"), 'src/b.ts': HEAD + make('refundAll', "  charge(accountId, 1, 'refund');\n") });
  assert.ok(findings.some((f) => f.rule === 'near-duplicate'), JSON.stringify(findings.map((f) => f.rule)));
  assert.equal(repeated(findings).length, 0, 'the pair is covered by near-duplicate');
});

test('overrides of one inherited method are not repeated logic', async () => {
  const cls = (name: string, run: string): string => `export class ${name} extends Base {\n  handle(accountId: string) {\n    const marker = Date.now();\n${run}    return marker;\n  }\n}\n`;
  const indent = (s: string): string => s.split('\n').map((l) => (l ? '  ' + l : l)).join('\n');
  const found = repeated(await run({ 'src/handlers.ts': HEAD + "import { Base } from './base';\n" + cls('A', indent(RUN('a'))) + '\n' + cls('B', indent(RUN('b'))) }));
  assert.equal(found.length, 0);
});

test('a block copied into more than eight functions is a convention: not reported, and the limit says so', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 10; i++) files[`src/f${i}.ts`] = HEAD + fn(`step${i}`, `  const mark${i} = '${'x'.repeat(i + 1)}' + Date.now();\n  log(mark${i}, accountId);\n`, RUN('account'), `  charge(accountIdOwner${i === 0 ? '' : i}, ${i}, mark${i});\n`).replace(/accountIdOwner\d*/, 'accountOwner');
  const ctx = context(workspace(files));
  const analysis = analyzeProject(await indexProject(ctx), ctx.config);
  assert.equal(repeated(analysis.findings).length, 0);
  assert.ok(analysis.limits.some((l) => /repeated-logic did not report/.test(l) && /more than 8 functions/.test(l)), JSON.stringify(analysis.limits));
});

test('long functions: the part that was not read is disclosed in the limits and in the finding, never skipped silently', async () => {
  const filler = Array.from({ length: 90 }, (_, i) => `  let pad${i} = 0;\n`).join('');
  // The shared block is at the start of both functions: found, with the truncation named in the caveats.
  const early = (name: string, v: string): string => `export function ${name}(accountId: string) {\n${RUN(v)}  notify(${v}Owner, 'x');\n${filler}  return 1;\n}\n`;
  const ctx = context(workspace({ 'src/service.ts': HEAD + early('closeAccount', 'account') + '\n' + `export function refundAccount(accountId: string) {\n  const ticket = String(Math.random());\n  log('refund', ticket);\n${RUN('acct')}  charge(acctOwner, 1, ticket);\n  return ticket;\n}\n` }));
  const analysis = analyzeProject(await indexProject(ctx), ctx.config);
  const found = repeated(analysis.findings);
  assert.equal(found.length, 1);
  assert.ok(found[0].duplicate?.caveats.some((c) => /closeAccount is long: only part of it was searched/.test(c)), JSON.stringify(found[0].duplicate?.caveats));
  assert.ok(analysis.limits.some((l) => /repeated-logic looked only at the first statements of 1 long function/.test(l)), JSON.stringify(analysis.limits));

  // The shared block is after the statements that were read: nothing can be reported, and the limits say that the search was partial.
  const late = (name: string, v: string, tail: string): string => `export function ${name}(accountId: string) {\n${filler}${RUN(v)}  notify(${v}Owner, 'x');\n${tail}  return 1;\n}\n`;
  const ctx2 = context(workspace({ 'src/service.ts': HEAD + late('closeAccount', 'account', '') + '\n' + late('refundAccount', 'acct', "  log('end', accountId);\n") }));
  const analysis2 = analyzeProject(await indexProject(ctx2), ctx2.config);
  assert.equal(repeated(analysis2.findings).length, 0);
  assert.ok(analysis2.limits.some((l) => /repeated-logic looked only at the first statements of 2 long function/.test(l)), JSON.stringify(analysis2.limits));
});

test('window facts survive the cache: a second scan from the cache reports the same findings, and an edit invalidates them', async () => {
  const root = workspace({ 'src/service.ts': SERVICE });
  const ctx = context(root);
  const first = repeated(analyzeProject(await indexProject(ctx), ctx.config).findings);
  assert.equal(first.length, 1);
  const stored = (ctx.db.prepare('SELECT info FROM files WHERE path = ?').get('src/service.ts') as { info: string }).info;
  assert.match(stored, /"windows":\[\{"h":"[0-9a-f]{12}","line":\d+,"end":\d+\}/, 'the hashes are serialized with the file result');
  // The row is stored as "<format>.<signature>.<json>"; the JSON part is what the structural check reads.
  const parsed = parseCachedInfo(stored.slice(stored.indexOf('{')), 'src/service.ts');
  assert.ok(parsed, 'and the stored result passes the structural check');
  assert.ok(parsed.symbols.some((sym) => (sym.windows?.length ?? 0) > 0), 'with the window facts intact');

  // A new context on the same database file loads the rows instead of parsing again.
  const second = context(root);
  const again = repeated(analyzeProject(await indexProject(second), second.config).findings);
  assert.deepEqual(again.map((f) => [f.key, f.line, f.message]), first.map((f) => [f.key, f.line, f.message]));

  // Changing the shared block changes the file hash: the row is recomputed and the finding is gone; restoring it brings the finding back.
  write(root, 'src/service.ts', SERVICE.replace("throw new Error('Account not available: ' + accountId);\n  }\n  const owner", "throw new Error('Account not available: ' + accountId);\n  }\n  notify(account, 'x');\n  const owner"));
  const edited = context(root);
  assert.equal(repeated(analyzeProject(await indexProject(edited), edited.config).findings).length, 0);
  write(root, 'src/service.ts', SERVICE);
  const restored = context(root);
  assert.deepEqual(repeated(analyzeProject(await indexProject(restored), restored.config).findings).map((f) => f.key), first.map((f) => f.key));
});

for (const old of [9, 10]) {
test(`a version ${old} cache is rebuilt (${old === 9 ? 'no window facts' : 'windows from before every declared name was renamed'}), its statistics are kept, and the next scan finds the repeated logic`, async () => {
  const home = privateStateHome('guardian-rl-home-');
  const saved = process.env.GUARDIAN_STATE_HOME;
  process.env.GUARDIAN_STATE_HOME = home;
  try {
    assert.equal(CACHE_VERSION, 14);
    const root = workspace({ 'src/service.ts': SERVICE });
    fs.mkdirSync(path.join(root, '.guardian'), { mode: 0o700 });
    const raw = new Database(path.join(root, '.guardian', 'cache.db'));
    raw.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, info TEXT NOT NULL);
      CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tool TEXT NOT NULL, raw_tokens INTEGER NOT NULL, sent_tokens INTEGER NOT NULL);
      CREATE TABLE usage_archive (id INTEGER PRIMARY KEY, calls INTEGER NOT NULL, raw_tokens INTEGER NOT NULL, sent_tokens INTEGER NOT NULL)`);
    raw.prepare('INSERT INTO files VALUES (?, ?, 1, 1, ?)').run('src/service.ts', 'stale', JSON.stringify({ path: 'src/service.ts', lang: 'typescript', bytes: 1, lines: 1, symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false }));
    raw.prepare('INSERT INTO usage (at, tool, raw_tokens, sent_tokens) VALUES (1, ?, 100, 40)').run('optimize_prompt');
    raw.pragma(`user_version = ${old}`);
    raw.close();

    const ctx = context(root);
    assert.equal(ctx.db.pragma('user_version', { simple: true }), CACHE_VERSION);
    assert.equal((ctx.db.prepare('SELECT COUNT(*) AS n FROM usage').get() as { n: number }).n, 1, 'statistics survive the rebuild');
    assert.equal((ctx.db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n, 0, 'the old file results are dropped');
    assert.equal(repeated(analyzeProject(await indexProject(ctx), ctx.config).findings).length, 1);
  } finally {
    if (saved === undefined) delete process.env.GUARDIAN_STATE_HOME;
    else process.env.GUARDIAN_STATE_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
}

test('a rule severity set in the configuration is the only way a repeated-logic finding leaves low severity; confidence stays low', async () => {
  const found = repeated(await run({ 'src/service.ts': SERVICE }, { rules: { 'repeated-logic': 'medium' } }));
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'medium', 'a deliberate setting in .guardianrc is honoured');
  assert.equal(found[0].confidence, 'low');
  assert.equal(repeated(await run({ 'src/service.ts': SERVICE })).every((f) => f.severity === 'low' && f.confidence === 'low'), true);
});
