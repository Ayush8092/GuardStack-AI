import assert from 'node:assert/strict';
import vm from 'node:vm';
import { test } from 'node:test';
import { CLIENT_SCRIPT, EDITOR_LINK_SCRIPT } from '../src/core/graph/report-client.js';

// Runs exactly the function the report ships, without a DOM.
const editorPath = (root: string, file: string): string => {
  const sandbox: { fn?: (r: string, f: string) => string } = {};
  vm.runInNewContext(`${EDITOR_LINK_SCRIPT}; this.fn = editorPath;`, sandbox);
  return (sandbox.fn as (r: string, f: string) => string)(root, file);
};
const href = (root: string, file: string, line?: number): string => `vscode://file/${editorPath(root, file)}${line ? `:${line}` : ''}`;
// How an editor reads the link: the URL parser decides what is path, query and fragment.
const parsed = (url: string): URL => new URL(url);

test('the shipped report uses editorPath, not encodeURI, for editor links', () => {
  assert.ok(CLIENT_SCRIPT.includes(EDITOR_LINK_SCRIPT), 'the tested helper is the one the report ships');
  assert.ok(CLIENT_SCRIPT.includes('editorPath(META.editor.root, file)'));
  assert.ok(!/encodeURI\(/.test(CLIENT_SCRIPT), 'encodeURI leaves # and ? unencoded');
});

test('a # or ? in a path stays part of the path: it is not read as a fragment or a query', () => {
  for (const file of ['src/a#b.ts', 'src/what?.ts', 'src/c#d?e.ts', 'dir#1/file.ts', 'dir?/file.ts']) {
    const url = parsed(href('/home/me/repo', file, 12));
    assert.equal(url.hash, '', `${file}: no fragment`);
    assert.equal(url.search, '', `${file}: no query`);
    // (a POSIX root keeps its leading slash after "file/", as before this fix)
    assert.equal(decodeURIComponent(url.pathname.replace(/:12$/, '')), `//home/me/repo/${file}`, file);
  }
  assert.equal(editorPath('/r', 'a#b?c.ts'), '/r/a%23b%3Fc.ts');
});

test('percent signs, spaces, unicode and other reserved characters round-trip', () => {
  for (const file of ['src/100%.ts', 'my file.ts', 'src/ünï.ts', 'a&b=c+d,e;f@g.ts', 'a%23b.ts']) {
    assert.equal(decodeURIComponent(editorPath('/r', file)), `/r/${file}`, file);
  }
  assert.equal(editorPath('/r', 'a%23b.ts'), '/r/a%2523b.ts', 'a literal %23 in a name is not turned into #');
});

test('separators and a Windows drive stay as they are, and backslashes become separators', () => {
  assert.equal(editorPath('C:\\Users\\me\\repo', 'src\\a#b.ts'), 'C:/Users/me/repo/src/a%23b.ts');
  assert.equal(editorPath('/home/me/repo', 'src/index.ts'), '/home/me/repo/src/index.ts');
  assert.equal(editorPath('D:/work/my repo', 'x.ts'), 'D:/work/my%20repo/x.ts');
});

test('the line suffix is outside the encoded path', () => {
  assert.ok(href('/r', 'a#b.ts', 7).endsWith('a%23b.ts:7'));
});
