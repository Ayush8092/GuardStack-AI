import { HIDDEN_CLASS, JOINER_CLASS } from '../../utils/text.js';
import { CLIENT_SCRIPT } from './report-client.js';
import type { GraphDocument } from './schema.js';

export type ReportOptions = {
  // Source excerpts keyed "path:line" (see snippets.ts). Embedded only when the caller passes them.
  snippets?: Record<string, string>;
  // Adds "open" links (vscode://, vscode-insiders:// or cursor://) that contain the workspace's absolute path. Off by default so that
  // a report can be shared without revealing where it was made.
  editor?: { scheme: 'vscode' | 'vscode-insiders' | 'cursor'; root: string };
};

// A report that cannot talk to anyone: the policy forbids every kind of network request, frame, form, worker, object and image
// source except inline data, so even a bug in the script could not send repository data out. Scripts and styles are inline because
// the report is one file.
export const REPORT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";

// JSON that is safe inside a <script> element: `<` can never start a tag or a closing script tag, and the line separators that older
// engines treat as line ends are escaped.
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const CSS = `
:root{--bg:#fff;--fg:#1d2127;--muted:#5b6672;--line:#d7dce2;--panel:#f5f7fa;--accent:#2f6fbb;--cell0:#eef1f4;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#14171b;--fg:#e6e9ec;--muted:#9aa5b1;--line:#2b3138;--panel:#1c2026;--accent:#6aa5ec;--cell0:#232830}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
header{padding:14px 20px;border-bottom:1px solid var(--line)}h1{margin:0;font-size:20px}.meta,.note,.count,.small,.cardt{color:var(--muted)}.note{margin:6px 0}
.tabs{display:flex;gap:2px;padding:0 14px;border-bottom:1px solid var(--line);overflow-x:auto}.tabs button{border:0;background:none;color:var(--fg);padding:10px 14px;cursor:pointer;border-bottom:3px solid transparent;font:inherit;white-space:nowrap}
.tabs button[aria-selected=true]{border-bottom-color:var(--accent);font-weight:600}.panel{padding:14px 20px}.panel[hidden]{display:none}
.banner{padding:10px 14px;border-radius:6px;margin-bottom:12px;border:2px solid}.banner.ok{border-color:#2e7d32;background:rgba(46,125,50,.1)}.banner.partial{border-color:#b26a00;background:rgba(242,142,43,.15)}.banner ul{margin:6px 0 0 18px;padding:0}
.cards{display:flex;flex-wrap:wrap;gap:10px;margin:10px 0}.card{border:1px solid var(--line);border-radius:6px;padding:10px 14px;min-width:150px;background:var(--panel)}.card .big{font-size:24px;font-weight:700}
.controls{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin:8px 0}.controls input[type=search]{min-width:240px}input,select,button{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:3px 7px}button{cursor:pointer}button.mini,a.mini{padding:0 6px;font-size:12px}
fieldset.checks{border:1px solid var(--line);border-radius:4px;padding:2px 8px}fieldset.checks label{margin-right:8px}
.split{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:14px}.split.wide{grid-template-columns:minmax(0,1fr) 560px}@media (max-width:1000px){.split,.split.wide{grid-template-columns:1fr}}
.inspector{border:1px solid var(--line);border-radius:6px;padding:10px 14px;background:var(--panel);max-height:80vh;overflow:auto;overflow-wrap:anywhere}.inspector h3{margin:0 0 6px}dl{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin:6px 0}dt{color:var(--muted)}dd{margin:0}
canvas.graph{width:100%;height:560px;border:1px solid var(--line);border-radius:6px;background:var(--bg);cursor:grab}
.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}th{position:sticky;top:0;background:var(--panel)}tbody tr{cursor:pointer}tbody tr:hover,tbody tr:focus{background:var(--panel);outline:none}
.badge{display:inline-block;padding:0 7px;border-radius:10px;font-size:12px;font-weight:600;border:2px solid;white-space:nowrap}
.cert-confirmed{background:#1b5e20;color:#fff;border-color:#1b5e20}.cert-high{background:#c8e6c9;color:#14401a;border-color:#2e7d32}.cert-medium{background:#fff3c4;color:#4d3b00;border-color:#b58900}.cert-low{background:#ffe0cc;color:#6b2d00;border-color:#d9570a;border-style:dashed}.cert-unknown{background:repeating-linear-gradient(45deg,#e3e6ea,#e3e6ea 4px,#f5f7fa 4px,#f5f7fa 8px);color:#333;border-color:#7b8794;border-style:dotted}
.sev-high{background:#fde0e0;color:#7a1010;border-color:#c62828}.sev-medium{background:#fff0d6;color:#6b4300;border-color:#e08a00}.sev-low{background:#e8f0fb;color:#1d3f6e;border-color:#6b94cf}
.band{display:inline-block;padding:0 6px;border-radius:3px;font-weight:600}.band-simple{background:#e3f2e5}.band-moderate{background:#fff3c4}.band-high{background:#ffd2b3}.band-very-high{background:#ffb3b3}.band{color:#222}
.treemap{position:relative;width:100%;overflow:hidden;border:1px solid var(--line);background:var(--panel)}.tm-mod{position:absolute;border:1px solid var(--muted);pointer-events:none}.tm-label{font-size:11px;font-weight:600;padding-left:3px;color:var(--fg);background:var(--panel);display:block;overflow:hidden;white-space:nowrap}
.tm-cell{position:absolute;border:1px solid rgba(0,0,0,.18);cursor:pointer}.tm-cell:hover,.tm-cell:focus{outline:2px solid var(--accent);z-index:2}.tm-cell.unknown{background-image:repeating-linear-gradient(45deg,transparent,transparent 3px,rgba(120,120,120,.35) 3px,rgba(120,120,120,.35) 5px)}
pre.code{background:var(--bg);border:1px solid var(--line);padding:8px;overflow:auto;max-height:260px;font:12px/1.4 ui-monospace,Consolas,monospace;white-space:pre}.compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px}.member{min-width:0}
ul.evidence,ul.deps{margin:4px 0 8px 18px;padding:0}.tag{color:var(--muted);font-size:12px}.empty{color:var(--muted)}.loc code{overflow-wrap:anywhere}.legend{list-style:none;padding:0}.legend li{margin:4px 0}.crumbs{margin:4px 0}
`;

// The whole report as one HTML document.
export function renderReport(doc: GraphDocument, options: ReportOptions = {}): string {
  const meta = { hidden: `${HIDDEN_CLASS}${JOINER_CLASS}`, ...(options.editor ? { editor: options.editor } : {}) };
  const title = `Architecture report: ${doc.repository.name}`.replace(/[<>&"'\u0000-\u001f]/g, '?');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${title}</title>`,
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    '<noscript><p>This report needs JavaScript to run. It runs entirely in your browser and sends nothing anywhere. The same data is in the embedded JSON.</p></noscript>',
    '<div id="app"></div>',
    `<script type="application/json" id="report-meta">${jsonForScript(meta)}</script>`,
    `<script type="application/json" id="graph-data">${jsonForScript({ graph: doc, snippets: options.snippets ?? {} })}</script>`,
    `<script>${CLIENT_SCRIPT}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
