import assert from 'node:assert/strict';
import vm from 'node:vm';
import { test } from 'node:test';
import { CLIENT_SCRIPT } from '../src/core/graph/report-client.js';
import { REPORT_CSP } from '../src/core/graph/report.js';

// Runs the real report script against a very small fake DOM (the suite has no browser) and checks the relationships a screen reader and the
// keyboard depend on: every tab and its panel name each other, exactly the selected tab is in the Tab order, and selection, tabindex and
// panel visibility always agree. The fake DOM draws nothing, so each tab's content builder may fail; that is deliberate, because the tab
// state must stay consistent even then. The same behaviour was also checked in Chromium (docs/QUALITY-AND-VERIFICATION.md, "Report accessibility").

type Listener = (ev: { key?: string; preventDefault(): void }) => void;

class FakeElement {
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  listeners: Record<string, Listener[]> = {};
  className = '';
  constructor(
    readonly tag: string,
    private readonly world: { active: FakeElement | null },
  ) {}
  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  set textContent(value: string) {
    this.children = [];
    this.attrs.set('#text', value);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeElement): FakeElement {
    this.children = this.children.filter((c) => c !== child);
    return child;
  }
  addEventListener(name: string, fn: Listener): void {
    (this.listeners[name] ??= []).push(fn);
  }
  focus(): void {
    this.world.active = this;
  }
  find(predicate: (e: FakeElement) => boolean): FakeElement[] {
    return [...(predicate(this) ? [this] : []), ...this.children.flatMap((c) => c.find(predicate))];
  }
}

const TABS = ['overview', 'topology', 'dead', 'complexity', 'duplicates', 'findings'];

function run() {
  const world: { active: FakeElement | null } = { active: null };
  const make = (tag: string): FakeElement => new FakeElement(tag, world);
  const app = make('div');
  app.setAttribute('id', 'app');
  const graph = {
    schema: 'guardstack.graph',
    schemaVersion: '1.2.0',
    generator: { name: 'test', version: '0' },
    repository: { name: 'demo', files: 0, eligibleFiles: 0, lines: 0, languages: {}, workspacePackages: [] },
    analysis: { status: 'complete', complete: true, reasons: [], coverage: { eligibleFiles: 0, indexedFiles: 0, unindexedFiles: 0 }, unsupportedLanguages: [], skipped: [], parseIssues: [], configProblems: [], searchLimits: [], unresolvedImports: 0, unsupportedImports: 0, notes: [] },
    options: { includeExternal: false, complexityThreshold: 10, largeFunctionLines: 50, minFunctionComplexity: 1, maxItems: 100 },
    metrics: {},
    groups: [],
    nodes: [],
    edges: [],
    moduleEdges: [],
    cycles: [],
    findings: [],
    dead: [],
    duplicates: [],
    complexity: { metric: {}, bands: [], totals: {}, functions: [] },
    hotspots: [],
  };
  const data = { textContent: JSON.stringify({ graph, snippets: {} }) };
  const meta = { textContent: JSON.stringify({ hidden: '' }) };
  const document = {
    createElement: (tag: string) => make(tag),
    createTextNode: (text: string) => {
      const node = make('#text');
      node.attrs.set('#text', text);
      return node;
    },
    getElementById: (id: string) => (id === 'graph-data' ? data : id === 'report-meta' ? meta : id === 'app' ? app : (app.find((e) => e.id === id)[0] ?? null)),
    get activeElement() {
      return world.active;
    },
    addEventListener: () => undefined,
  };
  const context = { document, window: { addEventListener: () => undefined }, navigator: {}, console };
  vm.runInNewContext(CLIENT_SCRIPT, context);
  const tabBar = app.find((e) => e.getAttribute('role') === 'tablist')[0];
  assert.ok(tabBar, 'the tab list was built');
  const tabs = tabBar.children;
  const panels = (): FakeElement[] => app.find((e) => e.getAttribute('role') === 'tabpanel');
  const press = (key: string): void => {
    let prevented = false;
    for (const fn of tabBar.listeners.keydown ?? []) fn({ key, preventDefault: () => void (prevented = true) });
    assert.ok(prevented || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(key), `${key} is handled`);
  };
  return { world, tabs, panels, press };
}

type Run = ReturnType<typeof run>;

function assertConsistent(r: Run, selected: number): void {
  const panels = r.panels();
  assert.equal(r.tabs.length, TABS.length);
  assert.equal(panels.length, TABS.length);
  r.tabs.forEach((tab, i) => {
    const on = i === selected;
    const panel = panels.find((p) => p.id === tab.getAttribute('aria-controls'));
    assert.ok(panel, `tab ${i} controls a panel that exists`);
    assert.equal(panel.getAttribute('aria-labelledby'), tab.id, `panel ${i} is labelled by its tab`);
    assert.equal(tab.getAttribute('aria-selected'), on ? 'true' : 'false', `tab ${i} selection`);
    assert.equal(tab.getAttribute('tabindex'), on ? '0' : '-1', `tab ${i} is in the Tab order only when selected`);
    assert.equal(panel.hasAttribute('hidden'), !on, `panel ${i} is visible only when its tab is selected`);
  });
}

test('every tab and panel name each other, with unique ids', () => {
  const r = run();
  const ids = [...r.tabs.map((t) => t.id), ...r.panels().map((p) => p.id)];
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  TABS.forEach((name, i) => {
    assert.equal(r.tabs[i]?.id, `tab-${name}`);
    assert.equal(r.tabs[i]?.getAttribute('aria-controls'), `panel-${name}`);
    assert.equal(r.tabs[i]?.getAttribute('role'), 'tab');
  });
  assertConsistent(r, 0);
});

test('exactly the selected tab has tabindex 0, and selection, tabindex and visibility stay in step through every key', () => {
  const r = run();
  r.tabs[0]?.focus();
  let at = 0;
  const steps: [string, number][] = [
    ['ArrowRight', 1],
    ['ArrowRight', 2],
    ['End', 5],
    ['ArrowRight', 0], // wraps from the last to the first
    ['ArrowLeft', 5], // wraps from the first to the last
    ['Home', 0],
    ['ArrowLeft', 5],
    ['ArrowLeft', 4],
  ];
  for (const [key, expected] of steps) {
    r.press(key);
    at = expected;
    assert.equal(r.world.active, r.tabs[expected], `${key}: focus moves to tab ${expected}`);
    assertConsistent(r, at);
  }
});

test('a key that is not part of the pattern changes nothing', () => {
  const r = run();
  r.tabs[0]?.focus();
  r.press('a');
  assert.equal(r.world.active, r.tabs[0]);
  assertConsistent(r, 0);
});

test('clicking a tab selects it and keeps the relationships', () => {
  const r = run();
  const click = r.tabs[3]?.listeners.click?.[0];
  assert.ok(click);
  click({ preventDefault: () => undefined });
  assertConsistent(r, 3);
});

test('the report policy is unchanged: no network, no external resources', () => {
  assert.match(REPORT_CSP, /default-src 'none'/);
  assert.match(REPORT_CSP, /connect-src 'none'/);
  assert.doesNotMatch(REPORT_CSP, /https?:|\*/);
});
