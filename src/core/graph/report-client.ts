// The browser side of the report, as one string. Rules it follows (tests enforce them):
//   - no network: it never calls fetch, XMLHttpRequest, WebSocket, sendBeacon, import() or loads a resource
//   - no innerHTML, outerHTML, insertAdjacentHTML, document.write or eval: every piece of repository data reaches the page through
//     textContent or an attribute set with setAttribute, so a path or message containing markup is shown as text
//   - no template literals (this file is a TypeScript string): plain concatenation only
// The path part of an editor link. encodeURI leaves '#' and '?' alone, so a file called "a#b.ts" or "what?.ts" ended the path early (the rest was read
// as a fragment or a query). Every segment is encoded as a component instead; the separators stay, and so does a Windows drive ("C:").
// Separate string, like EDGE_TEXT_SCRIPT, so a test can run exactly what the report ships (see test/m5-editor-link-encoding.test.ts).
export const EDITOR_LINK_SCRIPT = String.raw`
  function editorPath(root, file) {
    var full = String(root).replace(/\\/g, '/') + '/' + String(file).replace(/\\/g, '/');
    return full.split('/').map(function (seg) { return /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg); }).join('/');
  }
`;

// Pure text builders for the edges the file inspector lists apart from file-to-file imports. They are a separate string so a test can run
// exactly what the report ships, on the edges of a real graph document, without a DOM (see test/graph-m5-e2e.test.ts).
export const EDGE_TEXT_SCRIPT = String.raw`
  // names is cut at 12 by the export; nameCount is the exact number of distinct names, so the remainder is stated, not guessed.
  function describePackageEdge(e) {
    var names = e.names || [];
    var total = typeof e.nameCount === 'number' ? e.nameCount : names.length;
    var how = (e.via || 'import') + (e.runtime === false ? ', not at load time' : '');
    if (total <= 0) return how + ', no names (side-effect import)';
    return how + ': ' + names.join(', ') + (total > names.length ? ', and ' + (total - names.length) + ' more (' + total + ' names in all)' : '');
  }
  // An unresolved target has no node: its id is unresolved:<file>::<specifier>, so the specifier follows the last '::'.
  function unresolvedSpecifier(e) {
    var id = String(e.target);
    var at = id.lastIndexOf('::');
    return at >= 0 ? id.slice(at + 2) : id;
  }
  function describeUnresolvedEdge(e) {
    return (e.via || 'import') + (e.runtime === true ? ', load time' : e.runtime === false ? ', not at load time' : '') + (e.lines && e.lines.length ? ', line ' + e.lines[0] : '') + (e.flags && e.flags.length ? ', ' + e.flags.join(', ') : '');
  }
`;

export const CLIENT_SCRIPT = String.raw`
(function () {
  'use strict';
${EDGE_TEXT_SCRIPT}
${EDITOR_LINK_SCRIPT}
  var DATA = JSON.parse(document.getElementById('graph-data').textContent);
  var META = JSON.parse(document.getElementById('report-meta').textContent);
  var doc = DATA.graph;
  var snippets = DATA.snippets || {};
  var HIDDEN = new RegExp('[\\u0000-\\u001f' + META.hidden + ']', 'gu');
  var CERT = ['confirmed', 'high', 'medium', 'low', 'unknown'];
  var CERT_RANK = { unknown: 0, low: 1, medium: 2, high: 3, confirmed: 4 };
  var SEV_RANK = { high: 0, medium: 1, low: 2 };
  var CERT_TEXT = { confirmed: 'Confirmed fact', high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence', unknown: 'Unknown / analysis incomplete' };

  function safe(s) { return String(s === undefined || s === null ? '' : s).replace(HIDDEN, '?'); }
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === 'text') el.textContent = safe(attrs[k]);
      else if (k === 'class') el.className = attrs[k];
      else if (k === 'on') for (var ev in attrs.on) el.addEventListener(ev, attrs.on[ev]);
      else if (attrs[k] !== undefined && attrs[k] !== false) el.setAttribute(k, attrs[k]);
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) { for (var j = 0; j < c.length; j++) append(el, c[j]); return; }
    el.appendChild(typeof c === 'string' ? document.createTextNode(safe(c)) : c);
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function badge(c) { return h('span', { class: 'badge cert-' + c, text: c, title: CERT_TEXT[c] || c }); }
  function sevBadge(s) { return h('span', { class: 'badge sev-' + s, text: s }); }
  function copyText(t) { try { navigator.clipboard.writeText(t); } catch (e) { /* clipboard unavailable: the location is shown as text */ } }
  function where(file, line) { return line ? file + ':' + line : file; }
  function locLink(file, line) {
    var box = h('span', { class: 'loc' }, h('code', { text: where(file, line) }), ' ',
      h('button', { class: 'mini', text: 'copy', title: 'copy path:line', on: { click: function () { copyText(where(file, line)); } } }));
    if (META.editor) {
      var scheme = META.editor.scheme;
      if (scheme === 'vscode' || scheme === 'vscode-insiders' || scheme === 'cursor') {
        box.appendChild(document.createTextNode(' '));
        box.appendChild(h('a', { class: 'mini', text: 'open', href: scheme + '://file/' + editorPath(META.editor.root, file) + (line ? ':' + line : '') }));
      }
    }
    return box;
  }
  function fmt(n) { return Number(n).toLocaleString('en-US'); }

  var nodeById = {}, fileNodes = [], groupById = {}, outEdges = {}, inEdges = {}, findingsByFile = {};
  doc.nodes.forEach(function (n) { nodeById[n.id] = n; if (n.kind === 'file') fileNodes.push(n); });
  doc.groups.forEach(function (g) { groupById[g.id] = g; });
  doc.edges.forEach(function (e) { (outEdges[e.source] = outEdges[e.source] || []).push(e); (inEdges[e.target] = inEdges[e.target] || []).push(e); });
  doc.findings.forEach(function (f) { (findingsByFile[f.file] = findingsByFile[f.file] || []).push(f); });

  // ---------- header and tabs
  var app = document.getElementById('app');
  var tabs = {};
  var tabBar = h('nav', { class: 'tabs', role: 'tablist' });
  var panels = h('div', { class: 'panels' });
  // Every tab button and its panel point at each other (WAI-ARIA tabs pattern): the button has id tab-<id> and aria-controls panel-<id>, the
  // panel has id panel-<id> and aria-labelledby tab-<id>. Until show() selects one, no tab is in the Tab order (tabindex -1).
  function addTab(id, title, build) {
    var panel = h('section', { class: 'panel', id: 'panel-' + id, role: 'tabpanel', 'aria-labelledby': 'tab-' + id, hidden: 'hidden' });
    var btn = h('button', { role: 'tab', id: 'tab-' + id, 'aria-controls': 'panel-' + id, 'aria-selected': 'false', tabindex: '-1', text: title, on: { click: function () { show(id); } } });
    tabs[id] = { btn: btn, panel: panel, build: build, built: false };
    tabBar.appendChild(btn); panels.appendChild(panel);
  }
  // Keyboard use of the tab bar (WAI-ARIA tabs pattern): Left and Right move to the previous or next tab and wrap around, Home and End go to
  // the first and last. Only the selected tab is in the Tab order (roving tabindex); Tab itself moves on into the panel.
  tabBar.addEventListener('keydown', function (ev) {
    var ids = Object.keys(tabs), at = -1;
    for (var i = 0; i < ids.length; i++) if (tabs[ids[i]].btn === document.activeElement) at = i;
    if (at < 0) return;
    var to = ev.key === 'ArrowRight' ? (at + 1) % ids.length : ev.key === 'ArrowLeft' ? (at + ids.length - 1) % ids.length : ev.key === 'Home' ? 0 : ev.key === 'End' ? ids.length - 1 : -1;
    if (to < 0) return;
    ev.preventDefault(); show(ids[to]); tabs[ids[to]].btn.focus();
  });
  // Selection, visibility and the Tab order are all set before anything is built, so they stay in step even if a tab's content cannot be drawn
  // (that tab then says so; the data is still in the embedded JSON).
  function show(id) {
    for (var k in tabs) {
      var t = tabs[k], on = k === id;
      if (on) t.panel.removeAttribute('hidden'); else t.panel.setAttribute('hidden', 'hidden');
      t.btn.setAttribute('aria-selected', on ? 'true' : 'false');
      t.btn.setAttribute('tabindex', on ? '0' : '-1');
    }
    var cur = tabs[id];
    if (!cur) return;
    if (!cur.built) {
      cur.built = true;
      try { cur.build(cur.panel); } catch (e) { clear(cur.panel).appendChild(h('p', { class: 'empty', role: 'alert', text: 'This tab could not be drawn. The report data is still in the embedded JSON.' })); }
    }
    if (cur.onShow) { try { cur.onShow(); } catch (e) { /* the tab stays as drawn */ } }
  }

  function statusBanner() {
    var a = doc.analysis;
    var box = h('div', { class: 'banner ' + (a.complete ? 'ok' : 'partial'), role: 'status' },
      h('strong', { text: a.complete ? 'Analysis complete' : 'Analysis PARTIAL' }),
      h('span', { text: ' ' + fmt(a.coverage.indexedFiles) + ' of ' + fmt(a.coverage.eligibleFiles) + ' eligible files indexed. ' + (a.complete ? '' : 'Anything that says "nothing uses this" is a lead, not a result.') }));
    if (a.reasons.length || a.notes.length || a.unsupportedLanguages.length) {
      var list = h('ul');
      a.reasons.forEach(function (r) { list.appendChild(h('li', { text: r.message })); });
      a.notes.forEach(function (r) { list.appendChild(h('li', { text: r })); });
      if (a.unsupportedLanguages.length) list.appendChild(h('li', { text: 'Not analysed (no nodes, edges or complexity): ' + a.unsupportedLanguages.join(', ') + ' files' }));
      box.appendChild(list);
    }
    return box;
  }

  // ---------- generic helpers for filtered tables
  function table(cols, rows, onRow, limit) {
    var wrap = h('div', { class: 'table-wrap' });
    var shown = 0, step = limit || 200;
    var tbody = h('tbody');
    var more = h('button', { class: 'more', text: 'Show more', on: { click: function () { draw(); } } });
    function draw() {
      var end = Math.min(rows.length, shown + step);
      for (; shown < end; shown++) {
        (function (row) {
          var tr = h('tr', { tabindex: '0' });
          cols.forEach(function (c) { tr.appendChild(h('td', null, c.cell(row))); });
          if (onRow) {
            tr.addEventListener('click', function () { onRow(row, tr); });
            tr.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') onRow(row, tr); });
          }
          tbody.appendChild(tr);
        })(rows[shown]);
      }
      more.style.display = shown < rows.length ? '' : 'none';
      more.textContent = 'Show more (' + fmt(rows.length - shown) + ' left)';
    }
    var thead = h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { text: c.title }); })));
    wrap.appendChild(h('table', null, thead, tbody));
    wrap.appendChild(more);
    if (rows.length === 0) wrap.appendChild(h('p', { class: 'empty', text: 'Nothing matches the current filters.' }));
    draw();
    return wrap;
  }
  function checks(name, values, state, change, labels) {
    var box = h('fieldset', { class: 'checks' }, h('legend', { text: name }));
    values.forEach(function (v) {
      var input = h('input', { type: 'checkbox' });
      input.checked = state[v] !== false;
      input.addEventListener('change', function () { state[v] = input.checked; change(); });
      box.appendChild(h('label', null, input, ' ' + ((labels && labels[v]) || v)));
    });
    return box;
  }
  function search(placeholder, change) {
    var input = h('input', { type: 'search', placeholder: placeholder, 'aria-label': placeholder });
    input.addEventListener('input', function () { change(input.value.trim().toLowerCase()); });
    return input;
  }
  function select(name, values, change) {
    var s = h('select', { 'aria-label': name }, values.map(function (v) { return h('option', { value: v[0], text: v[1] }); }));
    s.addEventListener('change', function () { change(s.value); });
    return h('label', null, name + ' ', s);
  }
  function kv(pairs) {
    var dl = h('dl');
    pairs.forEach(function (p) { if (p[1] !== undefined && p[1] !== null && p[1] !== '') { dl.appendChild(h('dt', { text: p[0] })); dl.appendChild(h('dd', null, typeof p[1] === 'object' && p[1].nodeType ? p[1] : String(p[1]))); } });
    return dl;
  }
  function evidenceList(items) { return h('ul', { class: 'evidence' }, (items || []).map(function (e) { return h('li', { text: e }); })); }

  // ---------- overview
  function buildOverview(p) {
    var m = doc.metrics, a = doc.analysis, c = doc.complexity.totals;
    p.appendChild(statusBanner());
    p.appendChild(h('div', { class: 'cards' },
      card('Files', fmt(doc.repository.files), fmt(doc.repository.lines) + ' lines'),
      card('Dependencies', fmt(m.edges.filePairs), fmt(m.edges.runtime) + ' load-time edges, ' + fmt(m.edges.crossModule) + ' across modules'),
      card('Cycles', fmt(m.cycles.files + m.cycles.modules), fmt(m.cycles.files) + ' file, ' + fmt(m.cycles.modules) + ' module'),
      card('No importer found', fmt(doc.dead.length), 'leads, not verdicts'),
      card('Duplicate clusters', fmt(doc.duplicates.length), ''),
      card('Functions measured', fmt(c.functions), 'max complexity ' + c.max + ', ' + fmt(c.over) + ' over ' + doc.options.complexityThreshold),
      card('Hotspots', fmt(doc.hotspots.length), 'files with two or more signals')));
    p.appendChild(h('h2', { text: 'How to read the confidence labels' }));
    var legend = h('ul', { class: 'legend' });
    CERT.forEach(function (k) { legend.appendChild(h('li', null, badge(k), ' ' + CERT_TEXT[k] + (k === 'confirmed' ? ' (a measured fact; never used for "unused")' : ''))); });
    p.appendChild(legend);
    p.appendChild(h('p', { class: 'note', text: 'Colour is never the only signal: every label is also written out. Nothing here is called dead: "no importer found" means the analysis found none, and code can be reached by plugin loaders, frameworks, scripts or consumers outside this workspace.' }));
    p.appendChild(h('h2', { text: 'Languages' }));
    var langs = Object.keys(doc.repository.languages);
    p.appendChild(h('ul', null, langs.map(function (l) { var x = doc.repository.languages[l]; return h('li', { text: l + ': ' + fmt(x.files) + ' files, ' + fmt(x.lines) + ' lines' }); })));
    if (a.skipped.length || a.parseIssues.length || a.configProblems.length || a.searchLimits.length) {
      p.appendChild(h('h2', { text: 'Why the analysis is incomplete' }));
      var ul = h('ul');
      a.skipped.slice(0, 30).forEach(function (s) { ul.appendChild(h('li', { text: 'skipped ' + s.path + ' (' + s.reason + ')' })); });
      a.parseIssues.slice(0, 30).forEach(function (s) { ul.appendChild(h('li', { text: 'syntax errors in ' + s.path + ' (' + s.status + (s.limit ? ', ' + s.limit + ' budget' : '') + ')' })); });
      a.configProblems.forEach(function (s) { ul.appendChild(h('li', { text: s })); });
      a.searchLimits.forEach(function (s) { ul.appendChild(h('li', { text: 'duplicate search incomplete: ' + s })); });
      p.appendChild(ul);
    }
    if (doc.options.filter) p.appendChild(h('p', { class: 'note', text: 'This report was generated from a filtered view: ' + JSON.stringify(doc.options.filter) }));
    p.appendChild(h('h2', { text: 'Complexity metric' }));
    var cm = doc.complexity.metric;
    p.appendChild(h('p', { text: cm.summary }));
    p.appendChild(h('h3', { text: 'Counted' })); p.appendChild(evidenceList(cm.counted));
    p.appendChild(h('h3', { text: 'Not counted' })); p.appendChild(evidenceList(cm.notCounted));
    p.appendChild(h('h3', { text: 'Limitations' })); p.appendChild(evidenceList(cm.limitations));
  }
  function card(t, big, small) { return h('div', { class: 'card' }, h('div', { class: 'big', text: big }), h('div', { class: 'cardt', text: t }), h('div', { class: 'small', text: small })); }

  // ---------- topology (canvas, progressive: modules, then the files of one module)
  var topo = { view: 'modules', focus: null, selected: null, q: '', showExternal: false, showTypeOnly: true, cyclesOnly: false, layerOnly: false, minDegree: 0, nodes: [], links: [], tx: 0, ty: 0, scale: 1, truncated: '' };
  var MAX_FILES_SHOWN = 250, MAX_MODULES_SHOWN = 300;
  function rng(seed) { var s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  function hash(str) { var x = 2166136261; for (var i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619); } return x >>> 0; }

  function buildTopologyData() {
    var nodes = [], links = [], byId = {};
    function add(n) { if (!byId[n.id]) { byId[n.id] = n; nodes.push(n); } return byId[n.id]; }
    var q = topo.q;
    topo.truncated = '';
    if (topo.view === 'modules') {
      var mods = doc.groups.filter(function (g) { return g.kind === 'module'; });
      var cyc = {};
      doc.cycles.forEach(function (c) { if (c.level === 'module') c.members.forEach(function (m) { cyc[m] = true; }); });
      mods = mods.filter(function (g) { return (g.crossIn + g.crossOut) >= topo.minDegree && (!topo.cyclesOnly || cyc[g.id]) && (!q || g.label.toLowerCase().indexOf(q) >= 0 || g.id.toLowerCase().indexOf(q) >= 0); });
      mods.sort(function (a, b) { return (b.crossIn + b.crossOut) - (a.crossIn + a.crossOut) || (a.id < b.id ? -1 : 1); });
      if (mods.length > MAX_MODULES_SHOWN) { topo.truncated = 'Showing the ' + MAX_MODULES_SHOWN + ' most connected of ' + mods.length + ' modules. Search or raise the minimum connections to narrow.'; mods = mods.slice(0, MAX_MODULES_SHOWN); }
      mods.forEach(function (g) { add({ id: g.id, label: g.label, kind: 'module', r: 6 + Math.sqrt(g.files) * 2.2, group: g, cycle: !!cyc[g.id], disconnected: g.roles.indexOf('disconnected') >= 0 }); });
      doc.moduleEdges.forEach(function (e) {
        if (!byId[e.source] || !byId[e.target]) return;
        if (topo.cyclesOnly && !e.inCycle) return;
        links.push({ s: e.source, t: e.target, w: e.files, cycle: !!e.inCycle, label: e.files + ' file dependencies' });
      });
      return { nodes: nodes, links: links };
    }
    var mod = topo.focus;
    var inMod = fileNodes.filter(function (n) { return n.module === mod; });
    var matches = function (n) { return !q || (n.path || '').toLowerCase().indexOf(q) >= 0; };
    var want = inMod.filter(function (n) { return matches(n) && (n.degree.in + n.degree.out) >= topo.minDegree; });
    want.sort(function (a, b) { return (b.degree.in + b.degree.out) - (a.degree.in + a.degree.out) || (a.id < b.id ? -1 : 1); });
    if (want.length > MAX_FILES_SHOWN) { topo.truncated = 'Showing the ' + MAX_FILES_SHOWN + ' most connected of ' + want.length + ' matching files in this module. Search to find others.'; want = want.slice(0, MAX_FILES_SHOWN); }
    var cycFile = {};
    doc.cycles.forEach(function (c) { if (c.level === 'file') c.members.forEach(function (m) { cycFile[m] = true; }); });
    want.forEach(function (n) { add({ id: n.id, label: n.label, kind: 'file', r: 4 + Math.min(10, Math.sqrt(n.degree.in) * 1.6), file: n, cycle: !!cycFile[n.id], orphan: n.roles.indexOf('orphan') >= 0, hub: n.roles.indexOf('hub') >= 0 }); });
    var other = {};
    want.forEach(function (n) {
      (outEdges[n.id] || []).concat(inEdges[n.id] || []).forEach(function (e) {
        if (e.kind === 'type-import' && !topo.showTypeOnly) return;
        var layerBad = e.layer && e.layer.direction === 'up';
        if (topo.layerOnly && !layerBad) return;
        if (topo.cyclesOnly && !e.inCycle) return;
        var endpoint = e.source === n.id ? e.target : e.source;
        var tn = nodeById[endpoint];
        if (!tn) return;
        var id = endpoint;
        if (tn.kind === 'file' && tn.module !== mod) id = tn.module;
        else if (tn.kind !== 'file' && !topo.showExternal) return;
        if (!byId[id] && !byId[endpoint]) {
          if (tn.kind === 'file' && tn.module !== mod) { var g = groupById[tn.module]; add({ id: id, label: g ? g.label : id, kind: 'module', r: 9, group: g, cycle: false, outer: true }); }
          else if (tn.kind === 'file') return;
          else add({ id: id, label: tn.label, kind: tn.kind, r: 5, file: tn, cycle: false });
        }
        var source = e.source === n.id ? n.id : id, target = e.source === n.id ? id : n.id;
        var key = source + '>' + target;
        other[key] = other[key] || { s: source, t: target, w: 0, cycle: false, layer: false, typeOnly: true, label: '' };
        other[key].w++; other[key].cycle = other[key].cycle || !!e.inCycle; other[key].layer = other[key].layer || !!layerBad; other[key].typeOnly = other[key].typeOnly && e.kind === 'type-import';
      });
    });
    Object.keys(other).sort().forEach(function (k) { if (byId[other[k].s] && byId[other[k].t]) links.push(other[k]); });
    return { nodes: nodes, links: links };
  }

  function layout(data) {
    var nodes = data.nodes, rand = rng(hash(topo.view + (topo.focus || '')));
    var n = nodes.length, spread = 40 * Math.sqrt(n + 1);
    nodes.forEach(function (d) { d.x = (rand() - 0.5) * spread; d.y = (rand() - 0.5) * spread; d.vx = 0; d.vy = 0; });
    var idx = {}; nodes.forEach(function (d, i) { idx[d.id] = i; });
    var L = data.links.map(function (l) { return [idx[l.s], idx[l.t]]; });
    return { iter: 0, max: n > 200 ? 160 : 260, L: L };
  }
  function stepLayout(data, st, rounds) {
    var nodes = data.nodes, n = nodes.length, k = 46;
    for (var r = 0; r < rounds && st.iter < st.max; r++, st.iter++) {
      var cool = 1 - st.iter / st.max;
      for (var i = 0; i < n; i++) {
        var a = nodes[i];
        for (var j = i + 1; j < n; j++) {
          var b = nodes[j], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy + 0.01;
          if (d2 > 160000) continue;
          var f = (k * k) / d2;
          a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
        }
      }
      for (var e = 0; e < st.L.length; e++) {
        var p = nodes[st.L[e][0]], q = nodes[st.L[e][1]];
        if (!p || !q) continue;
        var ex = q.x - p.x, ey = q.y - p.y, dist = Math.sqrt(ex * ex + ey * ey) + 0.01, pull = (dist - k) * 0.02;
        p.vx += ex / dist * pull * dist * 0.1; p.vy += ey / dist * pull * dist * 0.1; q.vx -= ex / dist * pull * dist * 0.1; q.vy -= ey / dist * pull * dist * 0.1;
      }
      for (var m = 0; m < n; m++) {
        var c = nodes[m];
        c.vx -= c.x * 0.01; c.vy -= c.y * 0.01;
        var sp = Math.sqrt(c.vx * c.vx + c.vy * c.vy), cap = 12 * cool + 1;
        if (sp > cap) { c.vx = c.vx / sp * cap; c.vy = c.vy / sp * cap; }
        c.x += c.vx; c.y += c.vy; c.vx *= 0.6; c.vy *= 0.6;
      }
    }
  }

  function buildTopology(p) {
    var canvas = h('canvas', { class: 'graph', tabindex: '0', role: 'img', 'aria-label': 'Dependency graph. Use the search box or the lists to navigate; the details panel lists the selected item.' });
    var side = h('aside', { class: 'inspector' }, h('p', { class: 'empty', text: 'Click a node to inspect it. Double-click a module to open its files.' }));
    var crumbs = h('div', { class: 'crumbs' });
    var note = h('p', { class: 'note' });
    var layoutState = null, data = { nodes: [], links: [] }, raf = 0, dragging = null, hover = null;
    var ctx = canvas.getContext('2d');

    function rebuild(keepView) {
      data = buildTopologyData(); topo.nodes = data.nodes;
      layoutState = layout(data);
      if (!keepView) { topo.tx = 0; topo.ty = 0; topo.scale = 1; }
      note.textContent = safe(topo.truncated);
      clear(crumbs);
      crumbs.appendChild(h('button', { class: 'mini', text: 'All modules', on: { click: function () { topo.view = 'modules'; topo.focus = null; topo.selected = null; rebuild(); inspect(null); } } }));
      if (topo.view === 'module') crumbs.appendChild(h('span', { text: ' / ' + (groupById[topo.focus] ? groupById[topo.focus].label : topo.focus) }));
      crumbs.appendChild(h('span', { class: 'count', text: '   ' + data.nodes.length + ' nodes, ' + data.links.length + ' links' }));
      kick();
    }
    function kick() { if (!raf) raf = requestAnimationFrame(tick); }
    function tick() {
      raf = 0;
      if (layoutState && layoutState.iter < layoutState.max) { stepLayout(data, layoutState, data.nodes.length > 200 ? 4 : 8); draw(); raf = requestAnimationFrame(tick); } else draw();
    }
    function size() {
      var r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(r.width * dpr)) { canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr); }
      return { w: r.width, h: r.height, dpr: dpr };
    }
    function color(d) {
      if (d.kind === 'module') return d.outer ? '#9aa5b1' : '#4c78a8';
      if (d.kind === 'external') return '#b0b0b0';
      if (d.kind === 'unresolved') return '#c8c8c8';
      return d.file && d.file.analysis && d.file.analysis.status !== 'ok' ? '#e6ab02' : '#59a14f';
    }
    function draw() {
      var s = size(), c = ctx;
      c.setTransform(s.dpr, 0, 0, s.dpr, 0, 0); c.clearRect(0, 0, s.w, s.h);
      var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      c.save(); c.translate(s.w / 2 + topo.tx, s.h / 2 + topo.ty); c.scale(topo.scale, topo.scale);
      var idx = {}; data.nodes.forEach(function (d) { idx[d.id] = d; });
      var sel = topo.selected, near = {};
      if (sel) data.links.forEach(function (l) { if (l.s === sel) near[l.t] = true; if (l.t === sel) near[l.s] = true; });
      data.links.forEach(function (l) {
        var a = idx[l.s], b = idx[l.t]; if (!a || !b) return;
        var hi = sel && (l.s === sel || l.t === sel);
        c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y);
        c.strokeStyle = l.layer ? '#d62728' : l.cycle ? '#e15759' : (dark ? 'rgba(200,200,200,' : 'rgba(80,80,80,') + (hi ? '0.9)' : sel ? '0.12)' : '0.35)');
        c.lineWidth = (hi ? 2 : 1) * Math.min(4, 1 + Math.log(1 + l.w) * 0.5);
        c.setLineDash(l.typeOnly ? [4, 3] : []); c.stroke(); c.setLineDash([]);
        var ang = Math.atan2(b.y - a.y, b.x - a.x), tx = b.x - Math.cos(ang) * (b.r + 2), ty = b.y - Math.sin(ang) * (b.r + 2);
        c.beginPath(); c.moveTo(tx, ty); c.lineTo(tx - Math.cos(ang - 0.4) * 6, ty - Math.sin(ang - 0.4) * 6); c.lineTo(tx - Math.cos(ang + 0.4) * 6, ty - Math.sin(ang + 0.4) * 6); c.closePath(); c.fillStyle = c.strokeStyle; c.fill();
      });
      var q = topo.q;
      data.nodes.forEach(function (d) {
        var dim = sel && d.id !== sel && !near[d.id];
        c.globalAlpha = dim ? 0.25 : 1;
        c.beginPath(); c.arc(d.x, d.y, d.r, 0, 6.2832); c.fillStyle = color(d); c.fill();
        if (d.cycle || d.disconnected || d.orphan || d.id === sel || (q && d.label.toLowerCase().indexOf(q) >= 0)) {
          c.lineWidth = d.id === sel ? 3 : 2; c.strokeStyle = d.cycle ? '#d62728' : d.orphan || d.disconnected ? '#f28e2b' : (dark ? '#fff' : '#000');
          if (d.orphan || d.disconnected) c.setLineDash([3, 2]); c.stroke(); c.setLineDash([]);
        }
        if (d.hub) { c.beginPath(); c.arc(d.x, d.y, d.r + 3, 0, 6.2832); c.lineWidth = 1; c.strokeStyle = dark ? '#fff' : '#333'; c.stroke(); }
        if (topo.scale > 0.6 || d.id === sel || d.r > 12) { c.fillStyle = dark ? '#eee' : '#222'; c.font = '11px system-ui, sans-serif'; c.fillText(safe(d.label).slice(0, 28), d.x + d.r + 3, d.y + 4); }
        c.globalAlpha = 1;
      });
      c.restore();
    }
    function toWorld(ev) { var r = canvas.getBoundingClientRect(); return { x: (ev.clientX - r.left - r.width / 2 - topo.tx) / topo.scale, y: (ev.clientY - r.top - r.height / 2 - topo.ty) / topo.scale }; }
    function pick(ev) {
      var w = toWorld(ev), best = null, bd = 1e9;
      data.nodes.forEach(function (d) { var dx = d.x - w.x, dy = d.y - w.y, dist = Math.sqrt(dx * dx + dy * dy); if (dist <= d.r + 4 && dist < bd) { best = d; bd = dist; } });
      return best;
    }
    var pan = null;
    canvas.addEventListener('mousedown', function (ev) { var d = pick(ev); if (d) dragging = d; else pan = { x: ev.clientX - topo.tx, y: ev.clientY - topo.ty }; });
    window.addEventListener('mouseup', function () { dragging = null; pan = null; });
    canvas.addEventListener('mousemove', function (ev) {
      if (dragging) { var w = toWorld(ev); dragging.x = w.x; dragging.y = w.y; draw(); }
      else if (pan) { topo.tx = ev.clientX - pan.x; topo.ty = ev.clientY - pan.y; draw(); }
      else { var d = pick(ev); canvas.style.cursor = d ? 'pointer' : 'grab'; canvas.title = d ? safe(d.kind === 'file' ? d.file.path : d.label) : ''; }
    });
    canvas.addEventListener('wheel', function (ev) { ev.preventDefault(); topo.scale = Math.max(0.15, Math.min(4, topo.scale * (ev.deltaY < 0 ? 1.12 : 0.89))); draw(); }, { passive: false });
    canvas.addEventListener('click', function (ev) { var d = pick(ev); if (d) { topo.selected = d.id; inspect(d); draw(); } });
    canvas.addEventListener('dblclick', function (ev) { var d = pick(ev); if (d && d.kind === 'module') openModule(d.id); });
    window.addEventListener('resize', function () { if (!p.hasAttribute('hidden')) draw(); });
    tabs.topology.onShow = function () { draw(); };

    function openModule(id) { topo.view = 'module'; topo.focus = id; topo.selected = null; rebuild(); inspect(null); }
    function gotoFile(n) { if (n.kind !== 'file') return; topo.view = 'module'; topo.focus = n.module; topo.selected = n.id; rebuild(); var d = data.nodes.filter(function (x) { return x.id === n.id; })[0]; inspect(d || null); }
    function list(title, edges, side) {
      var box = h('div', null, h('h4', { text: title + ' (' + edges.length + ')' }));
      var ul = h('ul', { class: 'deps' });
      edges.slice(0, 40).forEach(function (e) {
        var other = nodeById[side === 'in' ? e.source : e.target];
        if (!other) return;
        var li = h('li', null, h('a', { href: '#', text: other.path || other.label, on: { click: function (ev) { ev.preventDefault(); gotoFile(other); } } }), ' ', h('span', { class: 'tag', text: e.kind + (e.layer && e.layer.direction === 'up' ? ', against layers' : '') + (e.inCycle ? ', in cycle' : '') }));
        ul.appendChild(li);
      });
      if (edges.length > 40) ul.appendChild(h('li', { text: '… and ' + (edges.length - 40) + ' more' }));
      box.appendChild(ul); return box;
    }
    // External packages with the names imported from them (the list is cut at 12 by the export; nameCount is the exact number).
    function listPackages(edges) {
      var box = h('div', null, h('h4', { text: 'External packages (' + edges.length + ')' }));
      var ul = h('ul', { class: 'deps' });
      edges.slice(0, 40).forEach(function (e) {
        var pkg = nodeById[e.target];
        ul.appendChild(h('li', null, h('strong', { text: pkg ? pkg.label : e.target }), ' ', h('span', { class: 'tag', text: describePackageEdge(e) })));
      });
      if (edges.length > 40) ul.appendChild(h('li', { text: '… and ' + (edges.length - 40) + ' more' }));
      box.appendChild(ul); return box;
    }
    // Imports that did not resolve, with how they were imported and why they failed.
    function listUnresolved(edges) {
      var box = h('div', null, h('h4', { text: 'Unresolved imports (' + edges.length + ')' }));
      var ul = h('ul', { class: 'deps' });
      edges.slice(0, 40).forEach(function (e) {
        ul.appendChild(h('li', null, h('strong', { text: unresolvedSpecifier(e) }), ' ', h('span', { class: 'tag', text: describeUnresolvedEdge(e) })));
      });
      if (edges.length > 40) ul.appendChild(h('li', { text: '… and ' + (edges.length - 40) + ' more' }));
      box.appendChild(ul); return box;
    }
    function inspect(d) {
      clear(side);
      if (!d) { side.appendChild(h('p', { class: 'empty', text: 'Click a node to inspect it. Double-click a module to open its files.' })); return; }
      if (d.kind === 'module' && d.group) {
        var g = d.group;
        side.appendChild(h('h3', { text: 'Module ' + g.label }));
        side.appendChild(kv([['Files', fmt(g.files)], ['Lines', fmt(g.lines)], ['Depends on other modules (files)', g.crossOut], ['Used by other modules (files)', g.crossIn], ['Functions measured', g.functions], ['Max complexity', g.maxComplexity], ['Duplicate clusters', g.duplicateClusters], ['No-importer leads', g.deadCandidates], ['Roles', g.roles.join(', ')]]));
        side.appendChild(h('button', { text: 'Open files of this module', on: { click: function () { openModule(g.id); } } }));
        return;
      }
      var n = d.file || d;
      if (!n || !n.path) { side.appendChild(h('h3', { text: safe(d.label) })); side.appendChild(kv([['Kind', d.kind], ['Imported by (files)', n && n.degree ? n.degree.in : '']])); return; }
      side.appendChild(h('h3', { text: n.label }));
      side.appendChild(h('p', null, locLink(n.path)));
      side.appendChild(kv([['Language', n.language], ['Lines', n.lines], ['Exports', n.exports], ['Imported by', n.degree.in + ' file(s)'], ['Imports', n.degree.out + ' file(s)'], ['Layer', n.layer], ['Roles', n.roles.join(', ')], ['Parse', n.analysis ? n.analysis.status + (n.analysis.detail ? ': ' + n.analysis.detail : '') : ''], ['Complexity', n.complexity ? (n.complexity.status === 'measured' ? n.complexity.functions + ' functions, max ' + n.complexity.max + ', total ' + n.complexity.total + (n.complexity.partial ? ' (partial)' : '') : 'not measured: ' + n.complexity.reason) : '']]));
      var fs = findingsByFile[n.path] || [];
      if (fs.length) { side.appendChild(h('h4', { text: 'Findings (' + fs.length + ')' })); var ul = h('ul', { class: 'deps' }); fs.slice(0, 15).forEach(function (f) { ul.appendChild(h('li', null, sevBadge(f.severity), ' ', badge(f.certainty), ' ' + f.rule + ': ' + f.message)); }); side.appendChild(ul); }
      side.appendChild(list('Imports', (outEdges[n.id] || []).filter(function (e) { return e.kind !== 'external' && e.kind !== 'unresolved'; }), 'out'));
      var outs = outEdges[n.id] || [];
      var pkgs = outs.filter(function (e) { return e.kind === 'external'; });
      var lost = outs.filter(function (e) { return e.kind === 'unresolved'; });
      if (pkgs.length) side.appendChild(listPackages(pkgs));
      if (lost.length) side.appendChild(listUnresolved(lost));
      side.appendChild(list('Imported by', (inEdges[n.id] || []), 'in'));
    }

    var controls = h('div', { class: 'controls' });
    controls.appendChild(search('Search module or file path', function (v) { topo.q = v; rebuild(true); }));
    var s = { external: false, type: true, cycles: false, layer: false };
    function tog(label, key, apply) { var i = h('input', { type: 'checkbox' }); i.checked = s[key]; i.addEventListener('change', function () { s[key] = i.checked; apply(i.checked); rebuild(true); }); return h('label', null, i, ' ' + label); }
    controls.appendChild(tog('Type-only imports', 'type', function (v) { topo.showTypeOnly = v; }));
    controls.appendChild(tog('External packages', 'external', function (v) { topo.showExternal = v; }));
    controls.appendChild(tog('Cycles only', 'cycles', function (v) { topo.cyclesOnly = v; }));
    controls.appendChild(tog('Against layers only', 'layer', function (v) { topo.layerOnly = v; }));
    var minIn = h('input', { type: 'number', min: '0', value: '0', 'aria-label': 'minimum connections' }); minIn.addEventListener('change', function () { topo.minDegree = Math.max(0, parseInt(minIn.value, 10) || 0); rebuild(true); });
    controls.appendChild(h('label', null, 'Min connections ', minIn));
    var legend = h('p', { class: 'note', text: 'Nodes: blue = module, green = file, amber = file with syntax errors, grey = external or outer module. Red outline = in a load-time cycle, dashed orange = orphan or disconnected, double ring = highly connected. Dashed edges are type-only; red edges go against the layers or inside a cycle.' });
    p.appendChild(h('div', { class: 'split' }, h('div', { class: 'main' }, controls, crumbs, note, canvas, legend), side));
    rebuild();
  }

  // ---------- dead / orphan leads
  function buildDead(p) {
    var st = { cert: {}, cat: 'all', q: '' };
    var holder = h('div');
    var detail = h('aside', { class: 'inspector' }, h('p', { class: 'empty', text: 'Select a row for the evidence.' }));
    var cats = ['all'].concat(Object.keys(doc.dead.reduce(function (m, d) { m[d.category] = 1; return m; }, {})).sort());
    function render() {
      var rows = doc.dead.filter(function (d) { return st.cert[d.certainty] !== false && (st.cat === 'all' || d.category === st.cat) && (!st.q || ((d.file || '') + ' ' + (d.symbol || '') + ' ' + (d.module || '') + ' ' + d.message).toLowerCase().indexOf(st.q) >= 0); });
      clear(holder).appendChild(h('p', { class: 'count', text: fmt(rows.length) + ' of ' + fmt(doc.dead.length) + ' leads' }));
      holder.appendChild(table([
        { title: 'Certainty', cell: function (d) { return badge(d.certainty); } },
        { title: 'Kind', cell: function (d) { return d.category; } },
        { title: 'Where', cell: function (d) { return d.file ? where(d.file, d.line) : d.module; } },
        { title: 'Symbol', cell: function (d) { return d.symbol || ''; } },
        { title: 'Lead', cell: function (d) { return d.message; } }], rows, function (d) {
        clear(detail);
        detail.appendChild(h('h3', { text: d.category })); detail.appendChild(h('p', null, badge(d.certainty), ' ' + CERT_TEXT[d.certainty]));
        detail.appendChild(h('p', { text: d.message })); if (d.file) detail.appendChild(h('p', null, locLink(d.file, d.line)));
        detail.appendChild(h('h4', { text: 'Why it was flagged' })); detail.appendChild(evidenceList(d.evidence));
        detail.appendChild(h('p', { class: 'note', text: d.certainty === 'confirmed' || d.certainty === 'high' ? 'High means nothing in this workspace uses it. Code outside the workspace, or loaded at run time, is not visible.' : 'This is a lead to check by hand, not a statement that the code is dead.' }));
      }));
    }
    var c = h('div', { class: 'controls' }, checks('Certainty', ['high', 'medium', 'low', 'unknown'], st.cert, render, CERT_TEXT), select('Kind', cats.map(function (x) { return [x, x]; }), function (v) { st.cat = v; render(); }), search('Search path, symbol or module', function (v) { st.q = v; render(); }));
    p.appendChild(statusBanner()); p.appendChild(h('p', { class: 'note', text: 'Every row is a lead. Nothing is called dead: confidence is shown on each row, and a partial analysis lowers it.' }));
    p.appendChild(c); p.appendChild(h('div', { class: 'split' }, h('div', { class: 'main' }, holder), detail)); render();
  }

  // ---------- complexity and bloat heatmap
  function heat(t) { t = Math.max(0, Math.min(1, t)); return 'hsl(' + Math.round(55 - 55 * t) + ', 85%, ' + Math.round(86 - 38 * t) + '%)'; }
  var METRICS = {
    maxcc: { floor: 20, title: 'Highest function complexity', get: function (n) { return n.complexity && n.complexity.status === 'measured' ? n.complexity.max : null; } },
    totalcc: { floor: 60, title: 'Total complexity', get: function (n) { return n.complexity && n.complexity.status === 'measured' ? n.complexity.total : null; } },
    over: { floor: 3, title: 'Functions over the threshold', get: function (n) { return n.complexity && n.complexity.status === 'measured' ? n.complexity.over : null; } },
    lines: { floor: 500, title: 'Lines (bloat)', get: function (n) { return n.lines; } },
    fanin: { floor: 10, title: 'Imported by (fan-in)', get: function (n) { return n.degree.in; } },
    fanout: { floor: 10, title: 'Imports (fan-out)', get: function (n) { return n.degree.out; } },
    dup: { floor: 3, title: 'Duplicate clusters', get: function (n) { return n.duplicateClusters || 0; } },
    findings: { floor: 5, title: 'Findings', get: function (n) { return n.findings || 0; } },
    hotspot: { floor: 4, title: 'Hotspot signals', get: function (n) { return hotspotScore[n.path] || 0; } }
  };
  var hotspotScore = {}; doc.hotspots.forEach(function (x) { hotspotScore[x.file] = x.score; });

  function treemap(items, x, y, w, hgt, out) {
    // slice-and-dice with alternating direction and a balanced split: simple, stable, and fast for thousands of cells
    if (!items.length) return;
    if (items.length === 1) { out.push({ item: items[0], x: x, y: y, w: w, h: hgt }); return; }
    var total = items.reduce(function (s, i) { return s + i.size; }, 0), acc = 0, k = 0;
    for (; k < items.length - 1; k++) { if (acc + items[k].size > total / 2 && k > 0) break; acc += items[k].size; }
    if (k === 0) { acc = items[0].size; k = 1; }
    var a = items.slice(0, k), b = items.slice(k), frac = total > 0 ? acc / total : 0.5;
    if (w >= hgt) { treemap(a, x, y, w * frac, hgt, out); treemap(b, x + w * frac, y, w * (1 - frac), hgt, out); }
    else { treemap(a, x, y, w, hgt * frac, out); treemap(b, x, y + hgt * frac, w, hgt * (1 - frac), out); }
  }

  function buildComplexity(p) {
    var st = { metric: 'maxcc', q: '', band: 'all', min: doc.options.minFunctionComplexity };
    var mapBox = h('div', { class: 'treemap' }), mapNote = h('p', { class: 'note' }), detail = h('aside', { class: 'inspector' }, h('p', { class: 'empty', text: 'Select a cell or a function.' }));
    var fnBox = h('div');
    function renderMap() {
      clear(mapBox);
      var m = METRICS[st.metric], files = fileNodes.filter(function (n) { return !st.q || n.path.toLowerCase().indexOf(st.q) >= 0; });
      var vals = files.map(function (n) { return m.get(n); }).filter(function (v) { return v !== null; });
      var top = vals.reduce(function (a, b) { return Math.max(a, b); }, 0), max = Math.max(top, m.floor);
      var CAP = 1500, hidden = 0;
      files.sort(function (a, b) { return b.lines - a.lines || (a.id < b.id ? -1 : 1); });
      if (files.length > CAP) { hidden = files.length - CAP; files = files.slice(0, CAP); }
      var byMod = {}; files.forEach(function (n) { (byMod[n.module] = byMod[n.module] || []).push(n); });
      var mods = Object.keys(byMod).sort().map(function (k) { return { id: k, size: byMod[k].reduce(function (s, n) { return s + Math.max(1, n.lines); }, 0), files: byMod[k] }; }).sort(function (a, b) { return b.size - a.size || (a.id < b.id ? -1 : 1); });
      var W = Math.max(600, mapBox.clientWidth || 900), H = 560, cells = [];
      treemap(mods, 0, 0, W, H, cells);
      mapBox.style.height = H + 'px';
      cells.forEach(function (mc) {
        var g = groupById[mc.item.id], label = g ? g.label : mc.item.id;
        var inner = [], sorted = mc.item.files.slice().sort(function (a, b) { return b.lines - a.lines || (a.id < b.id ? -1 : 1); }).map(function (n) { return { n: n, size: Math.max(1, n.lines) }; });
        var frame = h('div', { class: 'tm-mod', style: 'left:' + mc.x + 'px;top:' + mc.y + 'px;width:' + mc.w + 'px;height:' + mc.h + 'px' });
        if (mc.w > 60 && mc.h > 24) frame.appendChild(h('span', { class: 'tm-label', text: label }));
        mapBox.appendChild(frame);
        treemap(sorted.map(function (s) { return { size: s.size, n: s.n }; }), mc.x + 1, mc.y + (mc.h > 24 ? 14 : 1), Math.max(0, mc.w - 2), Math.max(0, mc.h - (mc.h > 24 ? 15 : 2)), inner);
        inner.forEach(function (cell) {
          if (cell.w < 2 || cell.h < 2) return;
          var n = cell.item.n, v = m.get(n), known = v !== null;
          var d = h('div', { class: 'tm-cell' + (known ? '' : ' unknown'), style: 'left:' + cell.x + 'px;top:' + cell.y + 'px;width:' + (cell.w - 1) + 'px;height:' + (cell.h - 1) + 'px;background:' + (known ? (v === 0 ? 'var(--cell0)' : heat(v / max)) : 'transparent'), title: safe(n.path + '\n' + m.title + ': ' + (known ? v : 'not measured')), tabindex: '0' });
          function pickCell() { inspectFile(n); }
          d.addEventListener('click', pickCell); d.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') pickCell(); });
          mapBox.appendChild(d);
        });
      });
      mapNote.textContent = safe('Cell area is the number of lines; colour is "' + m.title + '" (darker red = higher, hatched = not measured). Highest value: ' + top + ' (the scale starts at 0 and reaches full red at ' + max + ', so a repository with only small values stays cool).' + (hidden ? ' ' + hidden + ' smaller files are not drawn; search to find them.' : ''));
    }
    function inspectFile(n) {
      clear(detail); detail.appendChild(h('h3', { text: n.label })); detail.appendChild(h('p', null, locLink(n.path)));
      detail.appendChild(kv([['Lines', n.lines], ['Imported by', n.degree.in], ['Imports', n.degree.out], ['Duplicate clusters', n.duplicateClusters || 0], ['Findings', n.findings || 0], ['Hotspot signals', hotspotScore[n.path] || 0], ['Complexity', n.complexity && n.complexity.status === 'measured' ? n.complexity.functions + ' functions, max ' + n.complexity.max + ', mean ' + n.complexity.mean + (n.complexity.partial ? ' (partial)' : '') : 'not measured' + (n.complexity && n.complexity.reason ? ': ' + n.complexity.reason : '')]]));
      var hs = doc.hotspots.filter(function (x) { return x.file === n.path; })[0];
      if (hs) { detail.appendChild(h('h4', { text: 'Why it is a hotspot' })); var ul = h('ul', { class: 'evidence' }); hs.signals.forEach(function (s) { ul.appendChild(h('li', { text: s.name + ': ' + s.detail + ' (threshold ' + s.threshold + ')' })); }); detail.appendChild(ul); detail.appendChild(h('p', null, sevBadge(hs.severity), ' ', badge(hs.certainty))); }
      var fns = doc.complexity.functions.filter(function (f) { return f.file === n.path; }).slice(0, 10);
      if (fns.length) { detail.appendChild(h('h4', { text: 'Most complex functions' })); detail.appendChild(h('ul', { class: 'deps' }, fns.map(function (f) { return h('li', { text: f.name + ' — complexity ' + f.cc + ', ' + f.lines + ' lines, line ' + f.line }); }))); }
    }
    function renderFns() {
      var rows = doc.complexity.functions.filter(function (f) { return f.cc >= st.min && (st.band === 'all' || f.band === st.band) && (!st.q || (f.file + ' ' + f.name).toLowerCase().indexOf(st.q) >= 0); });
      clear(fnBox).appendChild(h('p', { class: 'count', text: fmt(rows.length) + ' functions listed (functions below complexity ' + doc.options.minFunctionComplexity + ' are counted but not listed unless large)' }));
      fnBox.appendChild(table([
        { title: 'Complexity', cell: function (f) { return h('span', { class: 'band band-' + f.band, text: f.cc + ' ' + f.band }); } },
        { title: 'Function', cell: function (f) { return f.name; } },
        { title: 'Where', cell: function (f) { return where(f.file, f.line); } },
        { title: 'Lines', cell: function (f) { return String(f.lines) + (f.large ? ' (large)' : ''); } },
        { title: 'Certainty', cell: function (f) { return badge(f.certainty); } }], rows, function (f) {
        clear(detail); detail.appendChild(h('h3', { text: f.name })); detail.appendChild(h('p', null, locLink(f.file, f.line), ' ', badge(f.certainty)));
        detail.appendChild(h('h4', { text: 'Why it was flagged' })); detail.appendChild(evidenceList(f.reasons));
        var key = f.file + ':' + f.line; if (snippets[key]) { detail.appendChild(h('h4', { text: 'Source (first lines)' })); detail.appendChild(h('pre', { class: 'code', text: snippets[key] })); }
      }));
    }
    var metricOpts = Object.keys(METRICS).map(function (k) { return [k, METRICS[k].title]; });
    var minIn = h('input', { type: 'number', min: '1', value: String(st.min), 'aria-label': 'minimum complexity' }); minIn.addEventListener('change', function () { st.min = Math.max(1, parseInt(minIn.value, 10) || 1); renderFns(); });
    var controls = h('div', { class: 'controls' }, select('Colour by', metricOpts, function (v) { st.metric = v; renderMap(); }), search('Search path or function', function (v) { st.q = v; renderMap(); renderFns(); }),
      select('Band', [['all', 'all bands'], ['moderate', 'moderate (11-20)'], ['high', 'high (21-50)'], ['very-high', 'very high (51+)'], ['simple', 'simple (1-10)']], function (v) { st.band = v; renderFns(); }), h('label', null, 'Min complexity ', minIn));
    p.appendChild(statusBanner());
    var t = doc.complexity.totals;
    p.appendChild(h('p', { class: 'note', text: fmt(t.measuredFiles) + ' files measured, ' + fmt(t.unmeasuredFiles) + ' not measured (hatched). Metric: ' + doc.complexity.metric.name + '. See Overview for what is counted and its limits.' }));
    p.appendChild(controls);
    p.appendChild(h('div', { class: 'split' }, h('div', { class: 'main' }, mapBox, mapNote, h('h3', { text: 'Functions' }), fnBox), detail));
    tabs.complexity.onShow = function () { renderMap(); };
    renderFns();
  }

  // ---------- duplicates
  function buildDuplicates(p) {
    var st = { sev: {}, conf: {}, rule: 'all', q: '' };
    var holder = h('div'), detail = h('aside', { class: 'inspector' }, h('p', { class: 'empty', text: 'Select a cluster to compare its implementations.' }));
    var rules = ['all'].concat(Object.keys(doc.duplicates.reduce(function (m, d) { m[d.rule] = 1; return m; }, {})).sort());
    function render() {
      var rows = doc.duplicates.filter(function (c) { return st.sev[c.severity] !== false && st.conf[c.confidence] !== false && (st.rule === 'all' || c.rule === st.rule) && (!st.q || c.members.map(function (m) { return m.file + ' ' + m.name; }).join(' ').toLowerCase().indexOf(st.q) >= 0); });
      clear(holder).appendChild(h('p', { class: 'count', text: fmt(rows.length) + ' of ' + fmt(doc.duplicates.length) + ' clusters' }));
      holder.appendChild(table([
        { title: 'Severity', cell: function (c) { return sevBadge(c.severity); } },
        { title: 'Confidence', cell: function (c) { return badge(c.confidence); } },
        { title: 'Rule', cell: function (c) { return c.rule; } },
        { title: 'Similarity', cell: function (c) { return Math.round(c.similarity * 100) + '%'; } },
        { title: 'Implementations', cell: function (c) { return c.members.map(function (m) { return m.name + ' (' + m.file + ')'; }).slice(0, 3).join('; ') + (c.members.length > 3 ? ' +' + (c.members.length - 3) : ''); } }], rows, function (c) { inspectCluster(c); }));
    }
    function inspectCluster(c) {
      clear(detail); detail.appendChild(h('h3', { text: c.rule })); detail.appendChild(h('p', null, sevBadge(c.severity), ' ', badge(c.confidence), ' similarity ' + Math.round(c.similarity * 100) + '% (' + c.similarityMethod + ')'));
      detail.appendChild(h('h4', { text: 'Why it was flagged' })); var f = doc.findings.filter(function (x) { return x.id === c.findingId; })[0];
      detail.appendChild(evidenceList(f ? f.evidence : ['detected as ' + c.detection]));
      if (c.reuse) detail.appendChild(h('p', null, 'Suggested to reuse: ', locLink(c.reuse.file, c.reuse.line), ' ' + c.reuse.name + (c.reuse.reasons.length ? ' — ' + c.reuse.reasons.join('; ') : '')));
      var cols = h('div', { class: 'compare' });
      c.members.forEach(function (m) {
        var box = h('div', { class: 'member' }, h('h4', { text: m.name + (m.exported ? ' (exported)' : '') }), h('p', null, locLink(m.file, m.line)));
        var key = m.file + ':' + m.line; box.appendChild(snippets[key] ? h('pre', { class: 'code', text: snippets[key] }) : h('p', { class: 'note', text: 'Source not embedded. Generate the report with --snippets to compare the code side by side.' }));
        cols.appendChild(box);
      });
      detail.appendChild(cols);
      if (c.comparisons.length) {
        detail.appendChild(h('h4', { text: 'Differences from the first implementation' }));
        detail.appendChild(table([{ title: 'Other', cell: function (x) { return x.name + ' (' + where(x.file, x.line) + ')'; } }, { title: 'Similarity', cell: function (x) { return Math.round(x.similarity * 100) + '%'; } }, { title: 'Parameters', cell: function (x) { return x.parameters; } }, { title: 'Calls only in one', cell: function (x) { return x.callsOnlyReference.concat(x.callsOnlyOther).join(', '); } }, { title: 'Names only in one', cell: function (x) { return x.identifiersOnlyReference.concat(x.identifiersOnlyOther).join(', '); } }], c.comparisons));
      }
      if (c.caveats.length) { detail.appendChild(h('h4', { text: 'Limits of this finding' })); detail.appendChild(evidenceList(c.caveats)); }
    }
    var controls = h('div', { class: 'controls' }, checks('Severity', ['high', 'medium', 'low'], st.sev, render), checks('Confidence', ['high', 'medium', 'low'], st.conf, render), select('Rule', rules.map(function (x) { return [x, x]; }), function (v) { st.rule = v; render(); }), search('Search path or function', function (v) { st.q = v; render(); }));
    p.appendChild(statusBanner()); p.appendChild(h('p', { class: 'note', text: 'Similarity measures how much normalised syntax two functions share. It does not prove they behave the same.' })); p.appendChild(controls);
    p.appendChild(h('div', { class: 'split wide' }, h('div', { class: 'main' }, holder), detail)); render();
  }

  // ---------- all findings
  function buildFindings(p) {
    var st = { sev: {}, cert: {}, rule: 'all', q: '' }, holder = h('div'), detail = h('aside', { class: 'inspector' }, h('p', { class: 'empty', text: 'Select a finding.' }));
    var rules = ['all'].concat(Object.keys(doc.findings.reduce(function (m, d) { m[d.rule] = 1; return m; }, {})).sort());
    function render() {
      var rows = doc.findings.filter(function (f) { return st.sev[f.severity] !== false && st.cert[f.certainty] !== false && (st.rule === 'all' || f.rule === st.rule) && (!st.q || (f.file + ' ' + f.message).toLowerCase().indexOf(st.q) >= 0); });
      clear(holder).appendChild(h('p', { class: 'count', text: fmt(rows.length) + ' of ' + fmt(doc.findings.length) + ' findings' }));
      holder.appendChild(table([{ title: 'Severity', cell: function (f) { return sevBadge(f.severity); } }, { title: 'Certainty', cell: function (f) { return badge(f.certainty); } }, { title: 'Rule', cell: function (f) { return f.rule; } }, { title: 'Where', cell: function (f) { return where(f.file, f.line); } }, { title: 'Message', cell: function (f) { return f.message; } }], rows, function (f) {
        clear(detail); detail.appendChild(h('h3', { text: f.rule })); detail.appendChild(h('p', null, sevBadge(f.severity), ' ', badge(f.certainty), ' method: ' + f.method + (f.classification ? ', ' + f.classification : '')));
        detail.appendChild(h('p', null, locLink(f.file, f.line))); detail.appendChild(h('p', { text: f.message })); detail.appendChild(h('h4', { text: 'Evidence' })); detail.appendChild(evidenceList(f.evidence)); detail.appendChild(h('h4', { text: 'What to do' })); detail.appendChild(h('p', { text: f.remediation }));
      }));
    }
    var sec = doc.metrics.sections.findings;
    p.appendChild(statusBanner());
    if (sec && sec.included < sec.total) p.appendChild(h('p', { class: 'note', text: 'Only ' + fmt(sec.included) + ' of ' + fmt(sec.total) + ' findings are included in this report (the most severe first).' }));
    p.appendChild(h('div', { class: 'controls' }, checks('Severity', ['high', 'medium', 'low'], st.sev, render), checks('Certainty', CERT, st.cert, render), select('Rule', rules.map(function (x) { return [x, x]; }), function (v) { st.rule = v; render(); }), search('Search path or message', function (v) { st.q = v; render(); })));
    p.appendChild(h('div', { class: 'split' }, h('div', { class: 'main' }, holder), detail)); render();
  }

  app.appendChild(h('header', null, h('h1', { text: 'Architecture report: ' + doc.repository.name }), h('p', { class: 'meta', text: 'Schema ' + doc.schema + ' ' + doc.schemaVersion + ' · generated locally by ' + doc.generator.name + ' ' + doc.generator.version + ' · no network access' + (doc.maturity ? ' · workspace maturity: ' + doc.maturity.profile : '') })));
  app.appendChild(tabBar); app.appendChild(panels);
  addTab('overview', 'Overview', buildOverview);
  addTab('topology', 'Topology', buildTopology);
  addTab('dead', 'No importer found (' + doc.dead.length + ')', buildDead);
  addTab('complexity', 'Complexity heatmap', buildComplexity);
  addTab('duplicates', 'Duplicates (' + doc.duplicates.length + ')', buildDuplicates);
  addTab('findings', 'All findings (' + doc.findings.length + ')', buildFindings);
  show('overview');
})();
`;
