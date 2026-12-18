// Representative workspaces for the maturity tests. Each is a tree of path -> content. `expect` is the profile a careful reader would
// give it; the tests check the classifier against it, together with the confidence and the reasons it reports.
import type { MaturityProfile } from '../../src/core/maturity/types.js';

export type MaturityFixture = { name: string; tree: Record<string, string>; expect: MaturityProfile; note: string };

const json = (value: unknown): string => JSON.stringify(value, null, 2);
const mod = (name: string, imports: string[] = [], lines = 6): string => `${imports.map((i) => `import { ${i.split('/').pop()?.replace(/\W/g, '_')} } from '${i}';`).join('\n')}\nexport function ${name}() {\n${Array.from({ length: lines }, (_, i) => `  const v${i} = ${i};`).join('\n')}\n  return 1;\n}\n`;
const exportsOf = (name: string): string => `export function ${name}() {\n  return '${name}';\n}\n`;

export const empty: MaturityFixture = { name: 'empty repository', tree: { 'README.md': '# new\n' }, expect: 'bootstrap', note: 'no source at all' };

export const minimalTs: MaturityFixture = {
  name: 'minimal TypeScript application',
  tree: {
    'package.json': json({ name: 'tiny', version: '1.0.0' }),
    'tsconfig.json': json({ compilerOptions: { strict: true } }),
    'src/index.ts': "import { greet } from './greet';\nconsole.log(greet('world'));\n",
    'src/greet.ts': "export function greet(name: string) {\n  return `hello ${name}`;\n}\n",
  },
  expect: 'bootstrap',
  note: 'two source files cannot show an architecture',
};

export const minimalPy: MaturityFixture = {
  name: 'minimal Python application',
  tree: {
    'main.py': 'from util import clean\n\ndef run():\n    return clean(" x ")\n',
    'util.py': 'def clean(text):\n    return text.strip()\n',
    'pyproject.toml': '[project]\nname = "tiny"\n',
  },
  expect: 'bootstrap',
  note: 'two modules',
};

export const growing: MaturityFixture = {
  name: 'small growing project',
  tree: {
    'package.json': json({ name: 'growing' }),
    'tsconfig.json': json({}),
    'src/main.ts': "import { listUsers } from './users/list';\nimport { log } from './utils/log';\nlistUsers();\nlog('x');\n",
    'src/users/list.ts': "import { find } from './store';\nimport { log } from '../utils/log';\nexport function listUsers() {\n  log('list');\n  return find();\n}\n",
    'src/users/store.ts': 'export function find() {\n  return [];\n}\nexport function save() {\n  return 1;\n}\n',
    'src/orders/list.ts': "import { log } from '../utils/log';\nexport function listOrders() {\n  log('orders');\n  return [];\n}\n",
    'src/orders/store.ts': 'export function findOrders() {\n  return [];\n}\nexport function saveOrder() {\n  return 1;\n}\n',
    'src/utils/log.ts': 'export function log(text: string) {\n  console.log(text);\n}\n',
    'src/utils/format.ts': 'export function format(text: string) {\n  return text.trim();\n}\n',
    'test/users.test.ts': "import { listUsers } from '../src/users/list';\nlistUsers();\n",
  },
  expect: 'growth',
  note: 'several modules with one test and a shared helper',
};

// A layered application with barrels, shared modules, tests, CI and a lockfile.
const layered: Record<string, string> = {
  'package.json': json({ name: 'shop', main: 'dist/index.js' }),
  'tsconfig.json': json({ compilerOptions: { strict: true } }),
  'package-lock.json': '{}',
  '.github/workflows/ci.yml': 'name: ci\n',
  'eslint.config.js': 'export default [];\n',
  'vitest.config.ts': 'export default {};\n',
  'src/index.ts': "export * from './routes';\n",
  'src/utils/index.ts': "export { slug } from './slug';\nexport { money } from './money';\nexport { clock } from './clock';\n",
  'src/utils/slug.ts': exportsOf('slug'),
  'src/utils/money.ts': exportsOf('money'),
  'src/utils/clock.ts': exportsOf('clock'),
  'src/models/index.ts': "export { User } from './user';\nexport { Order } from './order';\n",
  'src/models/user.ts': "import { slug } from '../utils';\nexport function User() {\n  return slug();\n}\n",
  'src/models/order.ts': "import { money } from '../utils';\nexport function Order() {\n  return money();\n}\n",
  'src/services/index.ts': "export { userService } from './user-service';\nexport { orderService } from './order-service';\n",
  'src/services/user-service.ts': "import { User } from '../models';\nimport { clock } from '../utils';\nexport function userService() {\n  clock();\n  return User();\n}\n",
  'src/services/order-service.ts': "import { Order } from '../models';\nimport { money } from '../utils';\nexport function orderService() {\n  money();\n  return Order();\n}\n",
  'src/routes/index.ts': "export { users } from './users';\nexport { orders } from './orders';\n",
  'src/routes/users.ts': "import { userService } from '../services';\nimport { slug } from '../utils';\nexport function users() {\n  slug();\n  return userService();\n}\n",
  'src/routes/orders.ts': "import { orderService } from '../services';\nimport { money } from '../utils';\nexport function orders() {\n  money();\n  return orderService();\n}\n",
  'test/users.test.ts': "import { users } from '../src/routes';\nusers();\n",
  'test/orders.test.ts': "import { orders } from '../src/routes';\norders();\n",
  'test/models.test.ts': "import { User } from '../src/models';\nUser();\n",
};

export const modular: MaturityFixture = { name: 'medium-sized modular application', tree: layered, expect: 'established', note: 'layers, barrels, shared modules, tests and tooling' };

const pkg = (name: string, files: Record<string, string>): Record<string, string> => ({
  [`packages/${name}/package.json`]: json({ name: `@acme/${name}`, main: 'src/index.ts' }),
  ...Object.fromEntries(Object.entries(files).map(([p, t]) => [`packages/${name}/${p}`, t])),
});

export const monorepo: MaturityFixture = {
  name: 'mature monorepo',
  tree: {
    'package.json': json({ name: 'acme', private: true, workspaces: ['packages/*'] }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'package-lock.json': '{}',
    '.github/workflows/ci.yml': 'name: ci\n',
    'jest.config.js': 'module.exports = {};\n',
    ...pkg('core', {
      'src/index.ts': "export { parse } from './parse';\nexport { print } from './print';\n",
      'src/parse.ts': "import { tokens } from './internal/tokens';\nexport function parse() {\n  return tokens();\n}\n",
      'src/print.ts': "import { tokens } from './internal/tokens';\nexport function print() {\n  return tokens();\n}\n",
      'src/internal/tokens.ts': exportsOf('tokens'),
      'src/internal/chars.ts': exportsOf('chars'),
      'test/parse.test.ts': "import { parse } from '../src';\nparse();\n",
    }),
    ...pkg('web', {
      'src/index.ts': "export { app } from './app';\n",
      'src/app.ts': "import { parse } from '@acme/core';\nimport { view } from './ui/view';\nexport function app() {\n  parse();\n  return view();\n}\n",
      'src/ui/view.ts': "import { parse } from '@acme/core';\nexport function view() {\n  return parse();\n}\n",
      'src/ui/layout.ts': "import { view } from './view';\nexport function layout() {\n  return view();\n}\n",
      'test/app.test.ts': "import { app } from '../src';\napp();\n",
    }),
    ...pkg('cli', {
      'src/index.ts': "export { run } from './run';\n",
      'src/run.ts': "import { parse, print } from '@acme/core';\nexport function run() {\n  print();\n  return parse();\n}\n",
      'src/args.ts': "import { run } from './run';\nexport function args() {\n  return run();\n}\n",
      'test/run.test.ts': "import { run } from '../src';\nrun();\n",
    }),
  },
  expect: 'established',
  note: 'three packages with entry points, tests and tooling',
};

// An established application whose deliberate exception is declared: a model that imports a route type on purpose.
export const withExceptions: MaturityFixture = {
  name: 'existing architecture with intentional exceptions',
  tree: { ...layered, 'src/models/audit.ts': "import { users } from '../routes/users';\nexport function audit() {\n  return users;\n}\n" },
  expect: 'established',
  note: 'one upward import that the project accepts',
};

// Forty flat files, no tests, no tooling: big, not mature.
export const largeFlat: MaturityFixture = {
  name: 'large repository without structure',
  tree: Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`src/file${i}.ts`, exportsOf(`fn${i}`)])),
  expect: 'growth',
  note: 'size alone must not make it established',
};

// Eight files, three modules, a shared helper, tests and CI: small, and well organised.
export const smallButStructured: MaturityFixture = {
  name: 'small repository with clear structure',
  tree: {
    'package.json': json({ name: 'neat' }),
    'tsconfig.json': json({}),
    '.github/workflows/ci.yml': 'name: ci\n',
    'src/a/one.ts': "import { help } from '../shared/help';\nexport function one() {\n  return help();\n}\n",
    'src/a/two.ts': "import { help } from '../shared/help';\nexport function two() {\n  return help();\n}\n",
    'src/b/three.ts': "import { help } from '../shared/help';\nexport function three() {\n  return help();\n}\n",
    'src/b/four.ts': "import { one } from '../a/one';\nexport function four() {\n  return one();\n}\n",
    'src/shared/help.ts': exportsOf('help'),
    'src/shared/more.ts': exportsOf('more'),
    'test/a.test.ts': "import { one } from '../src/a/one';\none();\n",
    'test/b.test.ts': "import { three } from '../src/b/three';\nthree();\n",
    'test/c.test.ts': "import { four } from '../src/b/four';\nfour();\n",
  },
  expect: 'growth',
  note: 'never reads as bootstrap just because it is small',
};

// Source in an unusual place: no src/, a Python package next to a script folder, mixed case names.
export const unusual: MaturityFixture = {
  name: 'repository with an unusual structure',
  tree: {
    'tools/Build.mjs': "import { helper } from './lib/Helper.mjs';\nexport function build() {\n  return helper();\n}\n",
    'tools/lib/Helper.mjs': 'export function helper() {\n  return 1;\n}\n',
    'pkg/__init__.py': '',
    'pkg/core.py': 'def core():\n    return 1\n',
  },
  expect: 'bootstrap',
  note: 'a handful of files across two languages',
};

export const ALL: MaturityFixture[] = [empty, minimalTs, minimalPy, growing, modular, monorepo, withExceptions, largeFlat, smallButStructured, unusual];
export { mod };

// ---- Additional fixtures (checkpoint 03): cases the first set did not cover --------------------------------------------------------------
// Each states what a careful reader would conclude and why; the tests then check what the classifier reports, not a calibrated number.
const importerOf = (target: string, name: string, fn: string): string => `import { ${name} } from '${target}';\nexport function ${fn}() {\n  return ${name}();\n}\n`;

// A TypeScript web app and a Python service in one repository, each with its own modules and tests.
export const mixedLanguage: MaturityFixture = {
  name: 'mixed-language repository with two real components',
  tree: {
    'package.json': json({ name: 'web' }),
    'tsconfig.json': json({}),
    '.github/workflows/ci.yml': 'name: ci\n',
    'web/src/index.ts': "export { render } from './ui/render';\n",
    'web/src/ui/render.ts': importerOf('../api/client', 'fetchAll', 'render'),
    'web/src/ui/page.ts': importerOf('../api/client', 'fetchAll', 'page'),
    'web/src/api/client.ts': exportsOf('fetchAll'),
    'web/test/render.test.ts': "import { render } from '../src';\nrender();\n",
    'service/pyproject.toml': '[project]\nname = "service"\n',
    'service/app/__init__.py': '',
    'service/app/api.py': 'from app.store import load\n\ndef handle():\n    return load()\n',
    'service/app/jobs.py': 'from app.store import load\n\ndef run():\n    return load()\n',
    'service/app/store.py': 'def load():\n    return []\n',
    'service/tests/test_api.py': 'from app.api import handle\n\ndef test_handle():\n    assert handle() == []\n',
  },
  expect: 'growth',
  note: 'two languages with modules and tests each, but no shared structure across them',
};

// Everything that looks mature from the outside (tooling, lockfile, many tests, layer-like folder names) around code with no real structure.
export const misleadingTooling: MaturityFixture = {
  name: 'misleading signals: heavy tooling and layer-like folder names around flat, unconnected code',
  tree: {
    'package.json': json({ name: 'facade', main: 'dist/index.js' }),
    'tsconfig.json': json({}),
    'package-lock.json': '{}',
    '.github/workflows/ci.yml': 'name: ci\n',
    'eslint.config.js': 'export default [];\n',
    'vitest.config.ts': 'export default {};\n',
    'src/routes/a.ts': exportsOf('a'),
    'src/services/b.ts': exportsOf('b'),
    'src/models/c.ts': exportsOf('c'),
    'src/utils/d.ts': exportsOf('d'),
    'test/a.test.ts': "import { a } from '../src/routes/a';\na();\n",
    'test/b.test.ts': "import { b } from '../src/services/b';\nb();\n",
  },
  expect: 'growth',
  note: 'measured: layer-like folder names and tooling earn some points (and root-level JS config files count as source), so this reads as growth at MEDIUM confidence; it must never read as established, and nothing imports anything',
};

// Structure that is real but undermined: layered, tested, tooled, yet the module graph is one big cycle.
export const conflictingSignals: MaturityFixture = {
  name: 'conflicting signals: layered and tested, but modules depend on each other in a cycle',
  tree: {
    ...layered,
    'src/utils/slug.ts': "import { users } from '../routes/users';\nexport function slug() {\n  return users;\n}\n",
  },
  expect: 'established',
  note: 'a real cycle is a problem to report; it does not make the workspace less mature',
};

// Three packages with a workspace manifest, one tiny file each: a monorepo by layout, not by maturity.
export const tinyMonorepo: MaturityFixture = {
  name: 'monorepo by layout only: three one-file packages',
  tree: {
    'package.json': json({ name: 'tiny-mono', private: true, workspaces: ['packages/*'] }),
    'packages/a/package.json': json({ name: '@t/a', main: 'src/index.ts' }),
    'packages/a/src/index.ts': exportsOf('a'),
    'packages/b/package.json': json({ name: '@t/b', main: 'src/index.ts' }),
    'packages/b/src/index.ts': exportsOf('b'),
    'packages/c/package.json': json({ name: '@t/c', main: 'src/index.ts' }),
    'packages/c/src/index.ts': exportsOf('c'),
  },
  expect: 'bootstrap',
  note: 'a workspace manifest alone is not an architecture',
};

// Tooling and a handful of files: tooling does not mature a repository by itself.
export const toolingOnly: MaturityFixture = {
  name: 'new repository with full tooling',
  tree: {
    'package.json': json({ name: 'fresh' }),
    'tsconfig.json': json({}),
    'package-lock.json': '{}',
    '.github/workflows/ci.yml': 'name: ci\n',
    'eslint.config.js': 'export default [];\n',
    'src/main.ts': importerOf('./greet', 'greet', 'main'),
    'src/greet.ts': exportsOf('greet'),
  },
  expect: 'bootstrap',
  note: 'two source files with a complete toolchain',
};

// A Python package with sub-packages, shared module and tests.
export const pythonPackages: MaturityFixture = {
  name: 'Python application with sub-packages, a shared module and tests',
  tree: {
    'pyproject.toml': '[project]\nname = "shop"\n',
    'shop/__init__.py': '',
    'shop/common/__init__.py': '',
    'shop/common/util.py': 'def clean(text):\n    return text.strip()\n',
    'shop/orders/__init__.py': '',
    'shop/orders/service.py': 'from shop.common.util import clean\n\ndef create(name):\n    return clean(name)\n',
    'shop/orders/repo.py': 'from shop.common.util import clean\n\ndef save(name):\n    return clean(name)\n',
    'shop/users/__init__.py': '',
    'shop/users/service.py': 'from shop.common.util import clean\n\ndef register(name):\n    return clean(name)\n',
    'shop/users/repo.py': 'from shop.common.util import clean\n\ndef store(name):\n    return clean(name)\n',
    'tests/test_orders.py': 'from shop.orders.service import create\n\ndef test_create():\n    assert create(" a ") == "a"\n',
  },
  expect: 'bootstrap',
  note: 'measured limitation: a module is the first directory under the source root, so one top-level Python package (shop/) counts as ONE module however many sub-packages it has; the result is bootstrap with medium confidence and the alternative growth',
};

export const EXTRA: MaturityFixture[] = [mixedLanguage, misleadingTooling, conflictingSignals, tinyMonorepo, toolingOnly, pythonPackages];
