// A small but realistic TypeScript application used for M1 accuracy checks on dead exports, orphan files, import resolution, overloads,
// adapters, handlers and intentionally similar code (test/m1-realistic.test.ts). The labels below were written from reading the code,
// BEFORE the detectors were run on it; a mismatch is reported, then investigated as either a detector defect or a label mistake.
// Limits: one synthetic project written by the project that wrote the detectors, no independent labeller (docs/ACCURACY.md).

export const realisticProject: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'orders-app', scripts: { seed: 'tsx src/scripts/seed.ts' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
  '.guardianrc': JSON.stringify({ entryPoints: ['src/index.ts'] }),
  'src/index.ts': [
    "import { createOrder, cancelOrder } from './app';",
    "import * as fmt from './utils/format';",
    "import { toMoney } from '@/utils/money-alias';",
    "import defaultLogger from './logger';",
    "import { onOrderPlaced, onOrderCancelled } from './handlers/orders';",
    "import { bus } from './bus';",
    "import { ok as validInputs } from './validate/use';",
    '',
    "bus.on('placed', onOrderPlaced);",
    "bus.on('cancelled', onOrderCancelled);",
    "defaultLogger(fmt.money(toMoney(createOrder('a', 3)).length));",
    "cancelOrder('a');",
    'console.log(validInputs);',
    '',
  ].join('\n'),
  // two-level barrel: app -> services -> create/cancel/refund
  'src/app/index.ts': "export * from '../services';\n",
  'src/services/index.ts': "export * from './create';\nexport { cancelOrder } from './cancel';\nexport { refundOrder } from './refund';\n",
  'src/services/create.ts': [
    "import { parse } from '../utils/parse';",
    "import { saveOrder } from '../adapters/db-adapter';",
    "import type { Order } from '../types';",
    '',
    'export function createOrder(id: string, quantity: number): number {',
    '  const order: Order = { id, quantity: parse(String(quantity)) };',
    '  saveOrder(order);',
    '  return order.quantity;',
    '}',
    '',
    'export function validateOrder(order: Order): boolean {',
    '  return order.quantity > 0 && order.id.length > 0;',
    '}',
    '',
  ].join('\n'),
  'src/services/cancel.ts': [
    "import { createOrder as make } from './create';",
    '',
    'export function cancelOrder(id: string): number {',
    '  return make(id, 0);',
    '}',
    '',
  ].join('\n'),
  'src/services/refund.ts': 'export function refundOrder(id: string, cents: number): string {\n  return `${id}:${cents}`;\n}\n',
  'src/services/create.test.ts': "import { createOrder } from './create';\nconsole.log(createOrder('t', 1));\n",
  'src/utils/format.ts': [
    'export function money(cents: number): string {',
    '  return `$${(cents / 100).toFixed(2)}`;',
    '}',
    '',
    'export function legacyMoney(cents: number): string {',
    '  return `USD ${cents}`;',
    '}',
    '',
  ].join('\n'),
  // a pure forwarding wrapper: a labelled positive
  'src/utils/money-alias.ts': "import { money } from './format';\n\nexport function toMoney(cents: number): string {\n  return money(cents);\n}\n",
  // overloads: one function with three declarations, never a duplicate and never a wrapper
  'src/utils/parse.ts': [
    'export function parse(value: string): number;',
    'export function parse(value: number): string;',
    'export function parse(value: string | number): number | string {',
    "  return typeof value === 'string' ? Number(value) : String(value);",
    '}',
    '',
  ].join('\n'),
  // an adapter between two contracts: reshapes the argument, so it is not a wrapper
  'src/adapters/db-adapter.ts': [
    "import { put } from './store';",
    "import type { Order } from '../types';",
    '',
    'export function saveOrder(order: Order): void {',
    '  put(`order:${order.id}`, JSON.stringify({ q: order.quantity }));',
    '}',
    '',
  ].join('\n'),
  'src/adapters/store.ts': 'const rows = new Map<string, string>();\n\nexport function put(key: string, value: string): void {\n  rows.set(key, value);\n}\n',
  // handlers registered by name in a registry: used through the bus, imported by index.ts
  'src/handlers/orders.ts': [
    'export function onOrderPlaced(event: { id: string }): void {',
    '  console.log("placed", event.id);',
    '}',
    '',
    'export function onOrderCancelled(event: { id: string }): void {',
    '  console.log("cancelled", event.id);',
    '}',
    '',
  ].join('\n'),
  'src/bus.ts': 'type Handler = (event: { id: string }) => void;\nconst handlers = new Map<string, Handler[]>();\n\nexport const bus = {\n  on(name: string, handler: Handler): void {\n    handlers.set(name, [...(handlers.get(name) ?? []), handler]);\n  },\n};\n',
  'src/logger.ts': "export default function defaultLogger(message: string): void {\n  console.log(`[orders] ${message}`);\n}\n\nexport const level = 'info';\n",
  'src/types.ts': 'export interface Order {\n  id: string;\n  quantity: number;\n}\n',
  // launched by a package.json script: not an orphan
  'src/scripts/seed.ts': "import { createOrder } from '../services/create';\n\nfor (let i = 0; i < 3; i++) createOrder(`seed-${i}`, i + 1);\n",
  // nothing imports this: the one labelled orphan
  'src/orphan/old-report.ts': "export function oldReport(rows: string[]): string {\n  return rows.join('\\n');\n}\n",
  // intentionally similar, different rules: two validators that share a shape on purpose
  'src/validate/email.ts': "export function validateEmail(value: string): boolean {\n  if (value.length === 0 || value.length > 254) return false;\n  return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(value);\n}\n",
  'src/validate/phone.ts': "export function validatePhone(value: string): boolean {\n  if (value.length < 7 || value.length > 15) return false;\n  return /^\\+?[0-9 ()-]+$/.test(value);\n}\n",
  'src/validate/use.ts': "import { validateEmail } from './email';\nimport { validatePhone } from './phone';\n\nexport const ok = validateEmail('a@b.co') && validatePhone('+1 555 0100');\n",
};

// Fixture correction after the first run (a LABEL/fixture mistake, not a detector change): src/validate/use.ts had no importer, so the
// detector rightly reported it as an orphan and did not list its export as dead; index.ts now imports it, which is what was intended.
//
// What a reviewer reading the code would expect, per rule. `file:name` for symbols, `file` for files.
export const realisticLabels = {
  'dead-export': ['src/logger.ts:level', 'src/services/create.ts:validateOrder', 'src/services/refund.ts:refundOrder', 'src/utils/format.ts:legacyMoney'],
  'orphan-file': ['src/orphan/old-report.ts'],
  'redundant-wrapper': ['src/utils/money-alias.ts:toMoney'],
  // none of these may be reported by any rule
  'must-not-report': ['src/utils/parse.ts', 'src/adapters/db-adapter.ts', 'src/handlers/orders.ts', 'src/scripts/seed.ts', 'src/index.ts', 'src/services/create.test.ts', 'src/app/index.ts', 'src/services/index.ts'],
  // same shape on purpose and different rules: no duplicate rule should fire
  'intentionally-similar': ['src/validate/email.ts', 'src/validate/phone.ts'],
} as const;
