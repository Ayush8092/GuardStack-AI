import { analyze } from '../src/core/ast/analysis.js';
import { loadPackages } from '../src/core/ast/packages.js';
import { loadTsConfigs } from '../src/core/ast/tsconfig.js';
import type { Extracted, FileInfo, Lang, Sym } from '../src/core/ast/types.js';
import { markersOf } from '../src/core/maturity/markers.js';
import type { WorkspaceView } from '../src/core/maturity/resolve.js';

// A small, dependency-free stand-in for the Tree-sitter extractor, used by the maturity tests that must run without the native parser
// (so they run anywhere `node --test` runs). It reads imports, re-exports and top-level declarations with regular expressions, which is
// enough for the fixtures here. test/maturity-e2e.test.ts runs the same fixtures through the real indexer.

const LANG: Record<string, Lang> = { '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.mjs': 'javascript', '.py': 'python' };
const ext = (p: string): string => p.slice(p.lastIndexOf('.'));
const names = (list: string): string[] => list.split(',').map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean);

function extractJs(text: string): Extracted {
  const out: Extracted = { symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false };
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const n = i + 1;
    let m = /^import\s+(type\s+)?(.+?)\s+from\s+['"]([^'"]+)['"]/.exec(line);
    if (m) {
      const clause = m[2];
      const found: string[] = [];
      const braces = /\{([^}]*)\}/.exec(clause);
      if (braces) found.push(...names(braces[1]));
      const def = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim();
      if (def.startsWith('* as')) found.push('*');
      else if (def) found.push('default');
      out.imports.push({ source: m[3], names: found, line: n, kind: 'import', typeOnly: Boolean(m[1]) });
      return;
    }
    m = /^import\s+['"]([^'"]+)['"]/.exec(line);
    if (m) {
      out.imports.push({ source: m[1], names: [], line: n, kind: 'import', typeOnly: false });
      return;
    }
    m = /^export\s+(type\s+)?(\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/.exec(line);
    if (m) {
      if (m[2] === '*') {
        out.reexports.push({ source: m[3], imported: '*', exported: '*' });
        out.imports.push({ source: m[3], names: ['*'], line: n, kind: 'reexport', typeOnly: false });
      } else {
        const list = names(m[2].slice(1, -1));
        for (const name of list) out.reexports.push({ source: m[3], imported: name, exported: name });
        out.imports.push({ source: m[3], names: list, line: n, kind: 'reexport', typeOnly: Boolean(m[1]) });
      }
      return;
    }
    m = /^(export\s+)?(default\s+)?(async\s+)?(function|class|interface|type|enum|const|abstract class)\s+(\w+)(.*)$/.exec(line);
    if (m) {
      const kind = (m[4] === 'abstract class' ? 'class' : m[4]) as Sym['kind'];
      const signature = `${m[4]} ${m[5]}${m[6]}`.replace(/\s*\{.*$/, '').replace(/\s*=\s*.*$/, '').trim();
      let bodyHash: string | undefined;
      if (kind === 'function') {
        let depth = 0;
        let body = '';
        for (let j = i; j < lines.length; j++) {
          body += `${lines[j]}\n`;
          depth += (lines[j].match(/\{/g) ?? []).length - (lines[j].match(/\}/g) ?? []).length;
          if (depth <= 0 && j > i - 1 && body.includes('{')) break;
        }
        bodyHash = body.replace(m[5], '_').replace(/\s+/g, ' ').trim();
      }
      out.symbols.push({ name: m[5], kind, line: n, ...(bodyHash ? { bodyHash, structHash: bodyHash, tokens: bodyHash.length } : {}), signature: m[4] === 'abstract class' ? `abstract ${signature.replace(/^abstract class/, 'class')}` : signature, ...(m[1] ? { exportName: m[2] ? 'default' : m[5] } : {}) });
    }
  });
  return out;
}

function extractPy(text: string): Extracted {
  const out: Extracted = { symbols: [], imports: [], reexports: [], unusedImports: [], suppressions: [], dynamicLoads: [], decorated: false, script: false };
  text.split('\n').forEach((line, i) => {
    const n = i + 1;
    let m = /^from\s+([.\w]+)\s+import\s+(.+)$/.exec(line);
    if (m) {
      out.imports.push({ source: m[1], names: names(m[2].replace(/[()]/g, '')), line: n, kind: 'import', typeOnly: false });
      return;
    }
    m = /^import\s+([\w.]+)/.exec(line);
    if (m) {
      out.imports.push({ source: m[1], names: [], line: n, kind: 'import', typeOnly: false });
      return;
    }
    m = /^(def|class)\s+(\w+)(.*)$/.exec(line);
    if (m && !m[2].startsWith('_')) out.symbols.push({ name: m[2], kind: m[1] === 'def' ? 'function' : 'class', line: n, signature: `${m[1]} ${m[2]}${m[3]}`.replace(/:\s*$/, ''), exportName: m[2] });
  });
  return out;
}

export function lightFile(path: string, text: string): FileInfo | null {
  const lang = LANG[ext(path)];
  if (!lang) return null;
  const extracted = lang === 'python' ? extractPy(text) : extractJs(text);
  return { path, lang, bytes: text.length, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), ...extracted };
}

export type Tree = Record<string, string>;

// A tree of file contents as the WorkspaceView the maturity code consumes.
export function viewOfTree(tree: Tree, options: { complete?: boolean; config?: Parameters<typeof analyze>[1] } = {}): WorkspaceView {
  const files = Object.entries(tree).flatMap(([p, text]) => lightFile(p, text) ?? []).sort((a, b) => (a.path < b.path ? -1 : 1));
  const read = (rel: string): string | null => tree[rel] ?? null;
  const manifests = Object.keys(tree).filter((p) => /(^|\/)package\.json$/.test(p));
  const packages = loadPackages(read, manifests);
  const tsconfigs = loadTsConfigs(read, Object.keys(tree).filter((p) => /(^|\/)tsconfig[^/]*\.json$/.test(p)));
  const complete = options.complete ?? true;
  const analysis = analyze(files, { packages, tsconfigs, complete, known: files.map((f) => f.path), ...(options.config ?? {}) });
  return { files, analysis, packages, tsconfigs, markers: markersOf(Object.keys(tree)), index: { eligible: files.length, complete, parseIssues: 0, foreignExtensions: [] } };
}
