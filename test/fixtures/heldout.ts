// HELD-OUT labelled fixtures for per-detector precision and recall.
//
// These were written after the detector rules were frozen and were NOT used to tune any threshold or heuristic. Labels state what a
// reviewer would expect (a real problem or a deliberately fine pattern), not what the tool currently prints. A mismatch is a
// finding about the tool, and is reported as measured. They are still small, written by the same project, and say nothing about
// real-world precision; see docs/ACCURACY.md.
//
// A label is `<rule>|<where>`: duplicate pairs are `dup|<fileA>~<fileB>` (any of duplicate-body, similar-structure, near-duplicate),
// wrappers and dead exports use the finding key, the rest are `<rule>|<file>`.

export type Labelled = { name: string; language: 'ts' | 'tsx' | 'js' | 'py' | 'mixed'; files: Record<string, string>; expected: string[]; note: string };

const sumBody = (n: string, t = 'number'): string =>
  `export function ${n}(items: ${t}[]): ${t} {\n  let total = 0;\n  for (const item of items) {\n    if (item > 0) {\n      total += item * 2;\n    }\n  }\n  return total > 100 ? 100 : total;\n}\n`;
const use = (...pairs: [string, string][]): string => pairs.map(([f, n]) => `import { ${n} } from './${f}';`).join('\n') + '\n' + pairs.map(([, n]) => `console.log(${n}([1, 2]));`).join('\n') + '\n';

export const heldout: Labelled[] = [
  // ---- duplicates: positives ----
  { name: 'dup: identical helper copied into two feature folders (ts)', language: 'ts', note: 'classic copy-paste', expected: ['dup|src/billing/total.ts~src/shipping/total.ts'],
    files: { 'src/billing/total.ts': sumBody('billTotal'), 'src/shipping/total.ts': sumBody('shipTotal'), 'src/main.ts': "import { billTotal } from './billing/total';\nimport { shipTotal } from './shipping/total';\nconsole.log(billTotal([1]), shipTotal([2]));\n" } },
  { name: 'dup: same python helper in two packages', language: 'py', note: 'copy-paste in python', expected: ['dup|app/invoices/money.py~app/orders/money.py'],
    files: {
      'app/__init__.py': '', 'app/orders/__init__.py': '', 'app/invoices/__init__.py': '',
      'app/orders/money.py': 'def to_cents(amount, rate):\n    total = 0\n    for part in amount:\n        if part > 0:\n            total += int(part * rate * 100)\n    return total if total < 100000 else 100000\n',
      'app/invoices/money.py': 'def to_cents(amount, rate):\n    total = 0\n    for part in amount:\n        if part > 0:\n            total += int(part * rate * 100)\n    return total if total < 100000 else 100000\n',
      'app/main.py': 'from app.orders.money import to_cents as a\nfrom app.invoices.money import to_cents as b\nprint(a([1], 2), b([1], 2))\n' } },
  { name: 'dup: renamed locals in two react hooks (tsx)', language: 'tsx', note: 'same structure, renamed variables', expected: ['dup|src/hooks/useCart.ts~src/hooks/useWishlist.ts'],
    files: {
      'src/hooks/useCart.ts': "import { useState, useEffect } from 'react';\nexport function useCart(url: string) {\n  const [items, setItems] = useState<string[]>([]);\n  const [loading, setLoading] = useState(true);\n  useEffect(() => {\n    fetch(url).then((r) => r.json()).then((data) => { setItems(data.items); setLoading(false); });\n  }, [url]);\n  return { items, loading };\n}\n",
      'src/hooks/useWishlist.ts': "import { useState, useEffect } from 'react';\nexport function useWishlist(endpoint: string) {\n  const [entries, setEntries] = useState<string[]>([]);\n  const [busy, setBusy] = useState(true);\n  useEffect(() => {\n    fetch(endpoint).then((res) => res.json()).then((payload) => { setEntries(payload.items); setBusy(false); });\n  }, [endpoint]);\n  return { entries, busy };\n}\n",
      'src/index.tsx': "import App from './App';\nconsole.log(App);\n",
      'src/App.tsx': "import { useCart } from './hooks/useCart';\nimport { useWishlist } from './hooks/useWishlist';\nexport default function App() {\n  const c = useCart('/c');\n  const w = useWishlist('/w');\n  return <div>{c.items.length + w.entries.length}</div>;\n}\n" } },
  { name: 'dup: methods copied between two js classes', language: 'js', note: 'duplicate methods', expected: ['dup|src/a/Repo.js~src/b/Store.js'],
    files: {
      'src/a/Repo.js': "export class Repo {\n  load(rows) {\n    const out = [];\n    for (const row of rows) {\n      if (row && row.active) {\n        out.push({ id: row.id, label: String(row.name).trim() });\n      }\n    }\n    return out.length > 50 ? out.slice(0, 50) : out;\n  }\n}\n",
      'src/b/Store.js': "export class Store {\n  load(rows) {\n    const out = [];\n    for (const row of rows) {\n      if (row && row.active) {\n        out.push({ id: row.id, label: String(row.name).trim() });\n      }\n    }\n    return out.length > 50 ? out.slice(0, 50) : out;\n  }\n}\n",
      'src/main.js': "import { Repo } from './a/Repo';\nimport { Store } from './b/Store';\nconsole.log(new Repo().load([]), new Store().load([]));\n" } },
  { name: 'dup: near copy with one extra guard (ts)', language: 'ts', note: 'near-duplicate', expected: ['dup|src/a/clamp.ts~src/b/clamp.ts'],
    files: {
      'src/a/clamp.ts': "export function clampSeries(values: number[], low: number, high: number): number[] {\n  const result: number[] = [];\n  for (const value of values) {\n    if (Number.isNaN(value)) continue;\n    if (value < low) result.push(low);\n    else if (value > high) result.push(high);\n    else result.push(value);\n  }\n  return result;\n}\n",
      'src/b/clamp.ts': "export function clampList(values: number[], low: number, high: number): number[] {\n  const result: number[] = [];\n  if (values.length === 0) return result;\n  for (const value of values) {\n    if (Number.isNaN(value)) continue;\n    if (value < low) result.push(low);\n    else if (value > high) result.push(high);\n    else result.push(value);\n  }\n  return result;\n}\n",
      'src/main.ts': "import { clampSeries } from './a/clamp';\nimport { clampList } from './b/clamp';\nconsole.log(clampSeries([1], 0, 2), clampList([1], 0, 2));\n" } },
  // ---- duplicates: negatives (expected: nothing) ----
  { name: 'no dup: parallel parsers with the same signature and different logic', language: 'ts', note: 'intentionally parallel implementations', expected: [],
    files: {
      'src/parse/csv.ts': "export function parse(text: string): string[][] {\n  const rows: string[][] = [];\n  for (const line of text.split('\\n')) {\n    if (line.trim() === '') continue;\n    rows.push(line.split(',').map((cell) => cell.trim()));\n  }\n  return rows;\n}\n",
      'src/parse/json.ts': "export function parse(text: string): string[][] {\n  const data = JSON.parse(text) as unknown;\n  if (!Array.isArray(data)) throw new Error('expected an array');\n  return data.map((row) => (Array.isArray(row) ? row.map((c) => String(c)) : [String(row)]));\n}\n",
      'src/main.ts': "import { parse as csv } from './parse/csv';\nimport { parse as json } from './parse/json';\nconsole.log(csv('a'), json('[]'));\n" } },
  { name: 'no dup: ts overload signatures and their implementation', language: 'ts', note: 'overloads are one function', expected: [],
    files: {
      'src/fmt.ts': "export function format(value: number): string;\nexport function format(value: string): string;\nexport function format(value: number | string): string {\n  if (typeof value === 'number') {\n    return value.toFixed(2);\n  }\n  return value.trim().toUpperCase();\n}\n",
      'src/main.ts': "import { format } from './fmt';\nconsole.log(format(1), format('a'));\n" } },
  { name: 'no dup: two payment adapters with a shared shape but different SDK calls', language: 'ts', note: 'adapter pattern', expected: [],
    files: {
      'src/pay/stripe.ts': "import Stripe from 'stripe';\nexport async function charge(client: Stripe, cents: number, token: string) {\n  const intent = await client.paymentIntents.create({ amount: cents, currency: 'usd', payment_method: token });\n  return { id: intent.id, status: intent.status };\n}\n",
      'src/pay/paypal.ts': "import paypal from 'paypal-rest-sdk';\nexport async function charge(client: typeof paypal, cents: number, token: string) {\n  const order = await client.payment.execute(token, { transactions: [{ amount: { total: String(cents / 100), currency: 'USD' } }] });\n  return { id: order.id, status: order.state };\n}\n",
      'src/main.ts': "import { charge as a } from './pay/stripe';\nimport { charge as b } from './pay/paypal';\nconsole.log(a, b);\n" } },
  { name: 'no dup: tiny identical one-liners', language: 'ts', note: 'below the size floor', expected: [],
    files: { 'src/a.ts': 'export const isEven = (n: number) => n % 2 === 0;\n', 'src/b.ts': 'export const isEven = (n: number) => n % 2 === 0;\n', 'src/main.ts': "import { isEven as a } from './a';\nimport { isEven as b } from './b';\nconsole.log(a(1), b(2));\n" } },
  { name: 'no dup: identical boilerplate inside test files', language: 'ts', note: 'tests are excluded', expected: [],
    files: {
      'src/calc.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'src/calc.test.ts': "import { add } from './calc';\nfunction setupFixture() {\n  const rows = [];\n  for (let i = 0; i < 10; i++) {\n    if (i % 2 === 0) { rows.push({ id: i, name: 'row' + i }); }\n  }\n  return rows.length > 3 ? rows : [];\n}\nsetupFixture(); add(1, 2);\n",
      'src/other.test.ts': "import { add } from './calc';\nfunction setupFixture() {\n  const rows = [];\n  for (let i = 0; i < 10; i++) {\n    if (i % 2 === 0) { rows.push({ id: i, name: 'row' + i }); }\n  }\n  return rows.length > 3 ? rows : [];\n}\nsetupFixture(); add(3, 4);\n" } },
  { name: 'no dup: same-named python methods with different bodies', language: 'py', note: 'polymorphism', expected: [],
    files: {
      'app/__init__.py': '',
      'app/shapes.py': 'class Square:\n    def area(self, side):\n        if side < 0:\n            raise ValueError("negative")\n        return side * side\n\n\nclass Circle:\n    def area(self, radius):\n        if radius < 0:\n            raise ValueError("negative")\n        return 3.14159 * radius * radius\n',
      'app/main.py': 'from app.shapes import Square, Circle\nprint(Square().area(2), Circle().area(2))\n' } },
  // ---- redundant wrapper ----
  { name: 'wrapper: aliased import forwarded unchanged', language: 'ts', note: 'pure forward', expected: ['redundant-wrapper|src/app/mail.ts:cleanEmail'],
    files: {
      'src/lib/email.ts': "export function normalizeEmail(input: string, strict: boolean): string {\n  const trimmed = input.trim().toLowerCase();\n  if (strict && !trimmed.includes('@')) throw new Error('bad email');\n  return trimmed;\n}\n",
      'src/app/mail.ts': "import { normalizeEmail as norm } from '../lib/email';\nexport function cleanEmail(input: string, strict: boolean): string {\n  return norm(input, strict);\n}\n",
      'src/main.ts': "import { cleanEmail } from './app/mail';\nconsole.log(cleanEmail('a', true));\n" } },
  { name: 'wrapper: forward through a two-level barrel', language: 'ts', note: 'barrel chain', expected: ['redundant-wrapper|src/app/mail.ts:cleanEmail'],
    files: {
      'src/lib/email.ts': "export function normalizeEmail(input: string, strict: boolean): string {\n  const trimmed = input.trim().toLowerCase();\n  if (strict && !trimmed.includes('@')) throw new Error('bad email');\n  return trimmed;\n}\n",
      'src/lib/index.ts': "export * from './email';\n", 'src/index.ts': "export * from './lib';\n",
      'src/app/mail.ts': "import { normalizeEmail } from '..';\nexport function cleanEmail(input: string, strict: boolean): string {\n  return normalizeEmail(input, strict);\n}\n",
      'src/main.ts': "import { cleanEmail } from './app/mail';\nconsole.log(cleanEmail('a', true));\n" } },
  { name: 'wrapper: python module alias forward', language: 'py', note: 'module alias', expected: ['redundant-wrapper|app/mail.py:clean_email'],
    files: {
      'app/__init__.py': '',
      'app/email.py': 'def normalize_email(value, strict):\n    cleaned = value.strip().lower()\n    if strict and "@" not in cleaned:\n        raise ValueError("bad email")\n    return cleaned\n',
      'app/mail.py': 'import app.email as mail\n\n\ndef clean_email(value, strict):\n    return mail.normalize_email(value, strict)\n',
      'app/main.py': 'from app.mail import clean_email\nprint(clean_email("a", True))\n' } },
  { name: 'no wrapper: adds a default and logging', language: 'ts', note: 'real behaviour added', expected: [],
    files: {
      'src/lib/email.ts': "export function normalizeEmail(input: string, strict: boolean): string {\n  const trimmed = input.trim().toLowerCase();\n  if (strict && !trimmed.includes('@')) throw new Error('bad email');\n  return trimmed;\n}\n",
      'src/app/mail.ts': "import { normalizeEmail } from '../lib/email';\nexport function cleanEmail(input: string, strict = true): string {\n  console.debug('cleaning');\n  return normalizeEmail(input, strict);\n}\n",
      'src/main.ts': "import { cleanEmail } from './app/mail';\nconsole.log(cleanEmail('a'));\n" } },
  { name: 'no wrapper: method call on an injected service', language: 'ts', note: 'dependency injection', expected: [],
    files: {
      'src/svc.ts': "export class Mailer {\n  send(to: string, body: string): boolean {\n    return to.length > 0 && body.length > 0;\n  }\n}\n",
      'src/app.ts': "import { Mailer } from './svc';\nconst mailer = new Mailer();\nexport function notify(to: string, body: string): boolean {\n  return mailer.send(to, body);\n}\n",
      'src/main.ts': "import { notify } from './app';\nconsole.log(notify('a', 'b'));\n" } },
  { name: 'no wrapper: reordered arguments', language: 'ts', note: 'adapter, not a wrapper', expected: [],
    files: {
      'src/lib/range.ts': "export function inRange(value: number, low: number, high: number): boolean {\n  return value >= low && value <= high;\n}\n",
      'src/app/check.ts': "import { inRange } from '../lib/range';\nexport function within(low: number, high: number, value: number): boolean {\n  return inRange(value, low, high);\n}\n",
      'src/main.ts': "import { within } from './app/check';\nconsole.log(within(1, 2, 3));\n" } },
  // ---- dead exports, orphans, unused imports, unresolved imports, suppressions ----
  { name: 'dead export: one unused export next to a used one', language: 'ts', note: 'exports', expected: ['dead-export|src/util.ts|neverUsed'],
    files: { 'src/util.ts': "export function used(a: number) {\n  return a + 1;\n}\nexport function neverUsed(a: number) {\n  return a - 1;\n}\n", 'src/main.ts': "import { used } from './util';\nconsole.log(used(1));\n" } },
  { name: 'no dead export: export used only through a barrel and through a namespace import', language: 'ts', note: 'indirect use', expected: [],
    files: {
      'src/a.ts': 'export function alpha() {\n  return 1;\n}\n', 'src/b.ts': 'export function beta() {\n  return 2;\n}\n',
      'src/index.ts': "export { alpha } from './a';\n",
      'src/main.ts': "import { alpha } from './index';\nimport * as b from './b';\nconsole.log(alpha(), b.beta());\n" } },
  { name: 'orphan: a module nothing imports', language: 'ts', note: 'orphan', expected: ['orphan-file|src/old/legacy.ts'],
    files: { 'src/old/legacy.ts': 'export function legacy() {\n  return 1;\n}\n', 'src/main.ts': "import { x } from './x';\nconsole.log(x);\n", 'src/x.ts': 'export const x = 1;\n' } },
  { name: 'no orphan: framework page and config entry points', language: 'tsx', note: 'entry points are not orphans', expected: [],
    files: {
      'package.json': '{ "name": "site", "dependencies": { "next": "14.0.0", "react": "18.0.0" } }\n',
      'app/page.tsx': "export default function Page() {\n  return <main>home</main>;\n}\n",
      'app/layout.tsx': "export default function Layout({ children }: { children: React.ReactNode }) {\n  return <html><body>{children}</body></html>;\n}\n",
      'next.config.js': 'module.exports = {};\n' } },
  { name: 'unused import and unresolved import', language: 'ts', note: 'imports', expected: ['unused-import|src/main.ts', 'unresolved-import|src/main.ts'],
    files: { 'src/helpers.ts': 'export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n', 'src/main.ts': "import { a, b } from './helpers';\nimport { ghost } from './does-not-exist';\nconsole.log(a(), ghost);\n" } },
  { name: 'no unused import: used only as a type and in JSX', language: 'tsx', note: 'type and JSX use', expected: [],
    files: { 'src/Card.tsx': "export function Card(props: { title: string }) {\n  return <div>{props.title}</div>;\n}\nexport type CardProps = { title: string };\n", 'src/main.tsx': "import { Card, type CardProps } from './Card';\nconst p: CardProps = { title: 'x' };\nexport const el = <Card {...p} />;\n" } },
  { name: 'suppressions: ts-ignore and type: ignore are reported, a plain comment is not', language: 'mixed', note: 'suppressions', expected: ['suppression|src/risky.ts', 'suppression|app/risky.py'],
    files: {
      'src/risky.ts': "// @ts-ignore\nconst n: number = 'x';\nexport const v = n;\n// a normal comment mentioning ignore\n",
      'src/main.ts': "import { v } from './risky';\nconsole.log(v);\n",
      'app/__init__.py': '', 'app/risky.py': 'value: int = "x"  # type: ignore\n',
      'app/main.py': 'from app.risky import value\nprint(value)\n' } },
  { name: 'circular dependency between two modules', language: 'ts', note: 'cycle', expected: ['circular-dependency|src/a.ts'],
    files: { 'src/a.ts': "import { b } from './b';\nexport function a(): number {\n  return b() + 1;\n}\n", 'src/b.ts': "import { a } from './a';\nexport function b(): number {\n  return a() - 1;\n}\n", 'src/main.ts': "import { a } from './a';\nconsole.log(a());\n" } },
];
