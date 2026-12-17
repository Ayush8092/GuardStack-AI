// Independent labelled fixtures for PER-TIER precision and recall (test/accuracy-tiers.test.ts).
//
// Tiers measured separately, never pooled into one score:
//   exact       duplicate-body       identical normalised body text
//   structural  similar-structure    same syntax-tree shape, different names / literals
//   near        near-duplicate       token-shingle similarity at or above the threshold
//   repeated    repeated-logic       the same run of statements inside different functions
//   wrapper     redundant-wrapper    a function that only forwards to another one
//
// Labels state what a reviewer would expect, written BEFORE running the detectors and not adjusted to a score. `expected` maps a rule to
// its labels: `fileA~fileB` for the duplicate tiers and repeated-logic (the files involved, sorted), `file:name` for a wrapper. A rule that
// is not listed in `expected` must report nothing in that fixture, which is how the negatives work.
//
// Limits (also in docs/ACCURACY.md): small, synthetic, written by the project that wrote the detectors, no independent labeller.
export type TierRule = 'duplicate-body' | 'similar-structure' | 'near-duplicate' | 'repeated-logic' | 'redundant-wrapper';
export type TierCase = { name: string; focus: TierRule; kind: 'positive' | 'negative'; files: Record<string, string>; expected: Partial<Record<TierRule, string[]>>; why: string };

// The body is long enough (well over the 120-character exact-text floor) for every tier to be eligible; a shorter body would only be
// eligible for the structural tier, which is exercised separately in test/accuracy-tiers.test.ts (threshold boundary cases).
const body = (name: string, limit = 100, factor = 2, label = 'total'): string =>
  `export function ${name}(items: number[]): number {\n  let ${label} = 0;\n  for (const item of items) {\n    if (item > 0) {\n      ${label} += item * ${factor};\n    }\n  }\n  const capped = ${label} > ${limit} ? ${limit} : ${label};\n  const rounded = Math.round(capped * 100) / 100;\n  return rounded;\n}\n`;
const caller = (...pairs: [string, string][]): string => pairs.map(([f, n]) => `import { ${n} } from './${f}';`).join('\n') + '\n' + pairs.map(([, n]) => `console.log(${n}([1, 2]));`).join('\n') + '\n';

export const tierCases: TierCase[] = [
  // ---------------- exact ----------------
  { name: 'exact+: identical body under two names in two files', focus: 'duplicate-body', kind: 'positive', why: 'copy-paste',
    files: { 'src/a/bill.ts': body('billTotal'), 'src/b/ship.ts': body('shipTotal'), 'src/main.ts': caller(['a/bill', 'billTotal'], ['b/ship', 'shipTotal']) },
    expected: { 'duplicate-body': ['src/a/bill.ts~src/b/ship.ts'] } },
  { name: 'exact+: identical python helper in two modules', focus: 'duplicate-body', kind: 'positive', why: 'copy-paste in python',
    files: { 'app/__init__.py': '', 'app/a.py': 'def clamp_all(values, low, high):\n    out = []\n    seen = 0\n    for v in values:\n        seen += 1\n        if v < low:\n            out.append(low)\n        elif v > high:\n            out.append(high)\n        else:\n            out.append(v)\n    return out if seen else []\n', 'app/b.py': 'def limit_all(values, low, high):\n    out = []\n    seen = 0\n    for v in values:\n        seen += 1\n        if v < low:\n            out.append(low)\n        elif v > high:\n            out.append(high)\n        else:\n            out.append(v)\n    return out if seen else []\n', 'app/main.py': 'from app.a import clamp_all\nfrom app.b import limit_all\nprint(clamp_all([1], 0, 2), limit_all([1], 0, 2))\n' },
    expected: { 'duplicate-body': ['app/a.py~app/b.py'] } },
  { name: 'exact-: same shape but a different constant is not an exact duplicate', focus: 'duplicate-body', kind: 'negative', why: 'differs by a literal: structural tier, never exact',
    files: { 'src/a/bill.ts': body('billTotal', 100, 2), 'src/b/ship.ts': body('shipTotal', 250, 3), 'src/main.ts': caller(['a/bill', 'billTotal'], ['b/ship', 'shipTotal']) },
    expected: { 'similar-structure': ['src/a/bill.ts~src/b/ship.ts'] } },
  { name: 'exact-: tiny identical one-liners below the length floor', focus: 'duplicate-body', kind: 'negative', why: 'noise: trivial functions',
    files: { 'src/a.ts': 'export const idA = (x: number) => x;\n', 'src/b.ts': 'export const idB = (x: number) => x;\n', 'src/main.ts': caller(['a', 'idA'], ['b', 'idB']) },
    expected: {} },
  { name: 'exact-: overload signatures with the same shape are not duplicates', focus: 'duplicate-body', kind: 'negative', why: 'TypeScript overloads share a declaration shape by design',
    files: { 'src/over.ts': 'export function parse(v: string): number;\nexport function parse(v: number): string;\nexport function parse(v: string | number): number | string {\n  return typeof v === "string" ? Number(v) : String(v);\n}\n', 'src/main.ts': "import { parse } from './over';\nconsole.log(parse('1'), parse(1));\n" },
    expected: {} },
  // ---------------- structural ----------------
  { name: 'structural+: renamed locals and different literals, same tree', focus: 'similar-structure', kind: 'positive', why: 'copy with renames',
    files: { 'src/a/bill.ts': body('billTotal', 100, 2, 'sum'), 'src/b/ship.ts': body('shipTotal', 900, 5, 'acc'), 'src/main.ts': caller(['a/bill', 'billTotal'], ['b/ship', 'shipTotal']) },
    expected: { 'similar-structure': ['src/a/bill.ts~src/b/ship.ts'] } },
  { name: 'structural-: same size and vocabulary but a different control-flow shape', focus: 'similar-structure', kind: 'negative', why: 'a loop with a guard vs a reduce pipeline',
    files: { 'src/a/bill.ts': body('billTotal'), 'src/b/ship.ts': 'export function shipTotal(items: number[]): number {\n  const positive = items.filter((item) => item > 0);\n  const doubled = positive.map((item) => item * 2);\n  const total = doubled.reduce((a, b) => a + b, 0);\n  return Math.min(total, 100);\n}\n', 'src/main.ts': caller(['a/bill', 'billTotal'], ['b/ship', 'shipTotal']) },
    expected: {} },
  // ---------------- near ----------------
  { name: 'near+: one extra guard clause in a copy', focus: 'near-duplicate', kind: 'positive', why: 'near copy',
    files: {
      'src/a/clamp.ts': 'export function clampSeries(values: number[], low: number, high: number): number[] {\n  const result: number[] = [];\n  for (const value of values) {\n    if (Number.isNaN(value)) continue;\n    if (value < low) result.push(low);\n    else if (value > high) result.push(high);\n    else result.push(value);\n  }\n  return result;\n}\n',
      'src/b/clamp.ts': 'export function clampSamples(values: number[], low: number, high: number): number[] {\n  const result: number[] = [];\n  for (const value of values) {\n    if (Number.isNaN(value)) continue;\n    if (!Number.isFinite(value)) continue;\n    if (value < low) result.push(low);\n    else if (value > high) result.push(high);\n    else result.push(value);\n  }\n  return result;\n}\n',
      'src/main.ts': caller(['a/clamp', 'clampSeries'], ['b/clamp', 'clampSamples']).replace(/\(\[1, 2\]\)/g, '([1, 2], 0, 5)') },
    expected: { 'near-duplicate': ['src/a/clamp.ts~src/b/clamp.ts'] } },
  { name: 'near-: similar vocabulary, different semantics (max vs sum)', focus: 'near-duplicate', kind: 'negative', why: 'intentionally similar but semantically different',
    files: {
      'src/a/stats.ts': 'export function maxPositive(items: number[]): number {\n  let best = 0;\n  for (const item of items) {\n    if (item > best) {\n      best = item;\n    }\n  }\n  return best;\n}\n',
      'src/b/stats.ts': 'export function sumPositive(items: number[]): number {\n  let total = 0;\n  for (const item of items) {\n    if (item > 0) {\n      total += item;\n    }\n  }\n  return total;\n}\n',
      'src/main.ts': caller(['a/stats', 'maxPositive'], ['b/stats', 'sumPositive']) },
    expected: {} },
  // ---------------- repeated business logic ----------------
  { name: 'repeated+: the same validation run inside two different functions', focus: 'repeated-logic', kind: 'positive', why: 'shared block, different functions',
    files: { 'src/service.ts': "import { fetchAccount, audit, notify, charge } from './svc';\n\nexport function closeAccount(accountId: string) {\n  const started = Date.now();\n  const account = fetchAccount(accountId);\n  if (!account || account.status === 'closed') {\n    audit('missing', accountId);\n    throw new Error('Account not available: ' + accountId);\n  }\n  const owner = account.owner;\n  const balance = account.balance - account.fees;\n  notify(owner, 'closing');\n  return { balance, started };\n}\n\nexport function refundAccount(accountId: string, reason: string) {\n  const ticket = reason.trim().toLowerCase();\n  const tag = 'refund-' + ticket;\n  const acct = fetchAccount(accountId);\n  if (!acct || acct.status === 'closed') {\n    audit('missing', accountId);\n    throw new Error('Account not available: ' + accountId);\n  }\n  const holder = acct.owner;\n  charge(holder, -acct.balance, tag);\n  return tag;\n}\n", 'src/svc.ts': 'export const fetchAccount = (id: string) => ({ id, status: "open", owner: "o", balance: 1, fees: 0 });\nexport const audit = (a: string, b: string) => a + b;\nexport const notify = (a: string, b: string) => a + b;\nexport const charge = (a: string, b: number, c: string) => a + b + c;\n', 'src/main.ts': "import { closeAccount, refundAccount } from './service';\nconsole.log(closeAccount('1'), refundAccount('1', 'x'));\n" },
    expected: { 'repeated-logic': ['src/service.ts~src/service.ts'] } },
  { name: 'repeated-: two functions that only share a trivial two-line preamble', focus: 'repeated-logic', kind: 'negative', why: 'too small to be business logic',
    files: { 'src/service.ts': "export function a(x: string) {\n  const t = x.trim();\n  const u = t.toLowerCase();\n  return u + '!';\n}\nexport function b(x: string) {\n  const t = x.trim();\n  const u = t.toLowerCase();\n  return u + '?';\n}\n", 'src/main.ts': "import { a, b } from './service';\nconsole.log(a('x'), b('y'));\n" },
    expected: {} },
  { name: 'repeated-: similar-looking blocks that apply different rules', focus: 'repeated-logic', kind: 'negative', why: 'different business rules, same shape',
    files: { 'src/rules.ts': "import { audit } from './svc';\n\nexport function checkAdult(age: number, id: string) {\n  if (age < 18) {\n    audit('minor', id);\n    throw new Error('minor not allowed: ' + id);\n  }\n  return age - 18;\n}\n\nexport function checkSenior(age: number, id: string) {\n  if (age > 65) {\n    audit('senior', id);\n    return 'discount for ' + id;\n  }\n  return age + 65;\n}\n", 'src/svc.ts': 'export const audit = (a: string, b: string) => a + b;\n', 'src/main.ts': "import { checkAdult, checkSenior } from './rules';\nconsole.log(checkAdult(20, 'a'), checkSenior(70, 'b'));\n" },
    expected: {} },
  // ---------------- redundant wrapper ----------------
  { name: 'wrapper+: a function that only forwards its arguments', focus: 'redundant-wrapper', kind: 'positive', why: 'pure pass-through',
    files: { 'src/email.ts': "export function normalizeEmail(input: string, strict: boolean): string {\n  const trimmed = input.trim().toLowerCase();\n  if (strict && !trimmed.includes('@')) throw new Error('bad email');\n  return trimmed;\n}\n", 'src/app.ts': "import { normalizeEmail } from './email';\nexport function cleanEmail(input: string, strict: boolean): string {\n  return normalizeEmail(input, strict);\n}\n", 'src/main.ts': "import { cleanEmail } from './app';\nconsole.log(cleanEmail(' A@b ', true));\n" },
    expected: { 'redundant-wrapper': ['src/app.ts:cleanEmail'] } },
  { name: 'wrapper-: a wrapper that adds a default and validation is a legitimate abstraction', focus: 'redundant-wrapper', kind: 'negative', why: 'adds behaviour',
    files: { 'src/email.ts': "export function normalizeEmail(input: string, strict: boolean): string {\n  const trimmed = input.trim().toLowerCase();\n  if (strict && !trimmed.includes('@')) throw new Error('bad email');\n  return trimmed;\n}\n", 'src/app.ts': "import { normalizeEmail } from './email';\nexport function cleanEmail(input: string | undefined): string {\n  if (!input) throw new Error('email required');\n  return normalizeEmail(input, true);\n}\n", 'src/main.ts': "import { cleanEmail } from './app';\nconsole.log(cleanEmail('a@b'));\n" },
    expected: {} },
  { name: 'wrapper-: an adapter that reorders and converts arguments', focus: 'redundant-wrapper', kind: 'negative', why: 'adapter between two contracts',
    files: { 'src/store.ts': 'export function save(key: string, value: string): void {\n  console.log(key, value);\n}\n', 'src/adapter.ts': "import { save } from './store';\nexport function persist(record: { id: number; text: string }): void {\n  save(String(record.id), record.text);\n}\n", 'src/main.ts': "import { persist } from './adapter';\npersist({ id: 1, text: 'x' });\n" },
    expected: {} },
  { name: 'wrapper-: an event handler that delegates is a framework hook, not a wrapper', focus: 'redundant-wrapper', kind: 'negative', why: 'callback registration',
    files: { 'src/handlers.ts': 'export function onSave(payload: string): void {\n  console.log(payload);\n}\n', 'src/bus.ts': "import { onSave } from './handlers';\nexport const listeners: Record<string, (p: string) => void> = {\n  save: (p) => onSave(p),\n};\n", 'src/main.ts': "import { listeners } from './bus';\nlisteners.save('x');\n" },
    expected: {} },
];
