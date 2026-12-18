import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { renderReport } from '../src/core/graph/report.js';
import { buildGraphForWorkspace } from '../src/core/graph/run.js';
import { cleanup, context, workspace } from './helpers.js';

after(cleanup);

// Browser-level check of the M5 file inspector: a real Chromium opens the generated report, finds a file node on the topology canvas the way a
// person does (by pointing at it), selects it, and the test reads what the inspector shows for its external packages and unresolved imports.
// The string-level checks of the same feature are in graph-m5-e2e.test.ts; this file is what runs the script in a browser.
//
// Playwright is NOT a dependency of this project (and is not added to package.json). The test uses it when it can be found and otherwise SKIPS
// with the reason printed. Where to look: `import('playwright')`, then the directory in GUARDIAN_PLAYWRIGHT_DIR (a folder whose node_modules
// holds playwright or playwright-core). Browsers come from Playwright's usual places (PLAYWRIGHT_BROWSERS_PATH). Set GUARDIAN_REQUIRE_BROWSER=1
// to make "not found" a failure instead of a skip. GUARDIAN_BROWSER_SCREENSHOT=<file.png> saves a screenshot of the inspector.

type Page = {
  goto(url: string): Promise<unknown>;
  on(event: string, handler: (arg: never) => void): void;
  locator(selector: string): { click(o?: object): Promise<void>; dblclick(o?: object): Promise<void>; boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>; getAttribute(name: string): Promise<string | null>; innerText(): Promise<string>; count(): Promise<number>; screenshot(o: object): Promise<unknown> };
  mouse: { move(x: number, y: number): Promise<void>; click(x: number, y: number): Promise<void>; dblclick(x: number, y: number): Promise<void> };
  waitForTimeout(ms: number): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
};
type Browser = { newContext(): Promise<{ newPage(): Promise<Page> }>; close(): Promise<void> };
type Playwright = { chromium: { launch(o?: object): Promise<Browser> } };

async function loadPlaywright(): Promise<Playwright | string> {
  const attempts: string[] = [];
  for (const name of ['playwright', 'playwright-core']) {
    try {
      const specifier = name; // a variable keeps the compiler from resolving an optional package
      return (await import(specifier)) as Playwright;
    } catch (err) {
      attempts.push(`${name}: ${(err as Error).message.split('\n')[0]}`);
    }
  }
  const dir = process.env.GUARDIAN_PLAYWRIGHT_DIR;
  if (dir) {
    const req = createRequire(path.join(path.resolve(dir), 'noop.js'));
    for (const name of ['playwright', 'playwright-core']) {
      try {
        return req(name) as Playwright;
      } catch (err) {
        attempts.push(`${name} from GUARDIAN_PLAYWRIGHT_DIR: ${(err as Error).message.split('\n')[0]}`);
      }
    }
  }
  return `Playwright was not found (${attempts.join('; ')})`;
}

const MANY = Array.from({ length: 130 }, (_, i) => `n${i + 1}`);
const FILES = {
  'package.json': JSON.stringify({ name: 'm5browser', version: '1.0.0', type: 'module', dependencies: { lodash: '^4', zod: '^3', 'big-lib': '^1' } }),
  'src/a.ts': [
    "import { debounce, chunk } from 'lodash';",
    "import _ from 'lodash';",
    "import * as z from 'zod';",
    "import type { Foo } from './missing-type';",
    "import './missing-load';",
    `import { big1, ${MANY.join(', ')} } from 'big-lib';`,
    "export const load = () => import('./missing-lazy');",
    'export function a() { return debounce(chunk, 1) && z && _ && n1; }',
  ].join('\n'),
  'src/b.ts': "import { a } from './a';\nexport const b = () => a();\n",
};

let playwright: Playwright | undefined;
let skipReason: string | false = false;
let browser: Browser | undefined;
let reportFile = '';

before(async () => {
  const loaded = await loadPlaywright();
  if (typeof loaded === 'string') {
    skipReason = loaded;
  } else {
    playwright = loaded;
    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch (err) {
      skipReason = `Chromium could not be started (${(err as Error).message.split('\n')[0]})`;
    }
  }
  if (skipReason && process.env.GUARDIAN_REQUIRE_BROWSER === '1') throw new Error(`GUARDIAN_REQUIRE_BROWSER=1 and ${skipReason}`);
  const doc = await buildGraphForWorkspace(context(workspace(FILES)));
  reportFile = path.join(workspace({}), 'report.html');
  fs.writeFileSync(reportFile, renderReport(doc));
});

after(async () => {
  await browser?.close();
});

// Finds the viewport point of the node whose tooltip (the canvas sets its title to the file path or module label on hover) equals `title`.
// The sweep runs inside the page: it dispatches mousemove events on the canvas, so the report's own pointer handler decides what lies
// under each point and sets the title. One round trip per sweep instead of one per point.
async function findNode(page: Page, title: string): Promise<{ x: number; y: number }> {
  const result = await page.evaluate((wanted: string) => {
    const seen = new Set<string>();
    const canvas = document.querySelector('canvas');
    if (!canvas) return { found: null, seen: [] as string[] };
    const r = canvas.getBoundingClientRect();
    for (let y = r.top + 4; y < r.bottom; y += 4) {
      for (let x = r.left + 4; x < r.right; x += 4) {
        canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
        if (canvas.title) seen.add(canvas.title);
        if (canvas.title === wanted) return { found: { x, y }, seen: [...seen] };
      }
    }
    return { found: null, seen: [...seen] };
  }, title);
  assert.ok(result.found, `no node titled "${title}" was found on the canvas; titles seen: ${JSON.stringify(result.seen)}`);
  return result.found;
}

async function openReport(): Promise<{ page: Page; problems: string[]; requests: string[] }> {
  assert.ok(browser);
  const page = await (await browser.newContext()).newPage();
  const problems: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', ((e: Error) => problems.push(`pageerror: ${e.message}`)) as (arg: never) => void);
  page.on('console', ((m: { type(): string; text(): string }) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); }) as (arg: never) => void);
  page.on('request', ((r: { url(): string }) => requests.push(r.url())) as (arg: never) => void);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(pathToFileURL(reportFile).href);
  await page.locator('#tab-topology').click();
  await page.waitForTimeout(400); // the layout settles for a moment after the tab is shown
  return { page, problems, requests };
}

// Module view -> file node -> inspector text.
async function inspectFile(page: Page, filePath: string): Promise<string> {
  const module = await findNode(page, '(root)'); // the only module of this fixture is labelled (root)
  await page.mouse.dblclick(module.x, module.y); // opens the files of the module
  await page.waitForTimeout(400);
  const at = await findNode(page, filePath);
  await page.mouse.click(at.x, at.y);
  return page.locator('aside.inspector').innerText();
}

test('browser: the topology inspector lists external packages with imported names and the exact remainder', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { page, problems, requests } = await openReport();
  const text = await inspectFile(page, 'src/a.ts');

  assert.match(text, /External packages \(3\)/);
  assert.match(text, /big-lib\s+import: big1, .*and 119 more \(131 names in all\)/, 'a cut list states the exact remainder');
  assert.match(text, /lodash\s+import: chunk, debounce, default/);
  assert.match(text, /zod\s+import: \*/);

  assert.ok(problems.length === 0, `the page reported: ${problems.join(' | ')}`);
  assert.deepEqual(requests.filter((u) => !u.startsWith('file:') && !u.startsWith('data:') && !u.startsWith('about:')), [], 'the report requested nothing from the network');

  const shot = process.env.GUARDIAN_BROWSER_SCREENSHOT;
  if (shot) {
    // The inspector scrolls; bring the M5 sections into view so the picture shows them rather than the findings list above.
    await page.evaluate((heading: string) => {
      const h = [...document.querySelectorAll('aside.inspector h4')].find((e) => (e.textContent ?? '').startsWith(heading));
      h?.scrollIntoView({ block: 'start' });
    }, 'External packages');
    await page.locator('aside.inspector').screenshot({ path: shot });
  }
});

test('browser: the inspector says how each unresolved import was written, whether it runs at load time, and why it failed', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { page, problems } = await openReport();
  const text = await inspectFile(page, 'src/a.ts');
  assert.match(text, /Unresolved imports \(3\)/);
  assert.match(text, /\.\/missing-load\s+import, load time, line 5, not-found/);
  assert.match(text, /\.\/missing-type\s+type-import, not at load time, line 4, not-found/);
  assert.match(text, /\.\/missing-lazy\s+dynamic, not at load time, line 7, not-found/);
  assert.deepEqual(problems, []);
});

test('browser: a file with only resolved imports shows neither section', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { page, problems } = await openReport();
  const text = await inspectFile(page, 'src/b.ts');
  assert.doesNotMatch(text, /External packages/);
  assert.doesNotMatch(text, /Unresolved imports/);
  assert.match(text, /Imports \(1\)/, 'the inspector did show this file');
  assert.deepEqual(problems, []);
});
