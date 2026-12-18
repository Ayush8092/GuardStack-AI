import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDirectiveComment, normalizedBodyText, type BodyNode } from '../src/core/ast/util.js';

// These tests exercise the normalization itself on hand-built syntax trees: a part is either code (an opaque node: this is how a string,
// a template literal or a regular expression looks to the tree) or a comment node. They do not need the Tree-sitter grammars, so they run
// everywhere. That the real parser produces comment nodes only for real comments, and never inside a string, a template or a regular
// expression, is covered by test/m1-comment-duplicates.test.ts, which parses real source.

type Part = string | { comment: string };

function tree(parts: Part[]): BodyNode {
  let at = 0;
  const children: BodyNode[] = [];
  let text = '';
  for (const part of parts) {
    const raw = typeof part === 'string' ? part : part.comment;
    children.push({ type: typeof part === 'string' ? 'code' : 'comment', text: raw, startIndex: at, endIndex: at + raw.length, children: [] });
    text += raw;
    at += raw.length;
  }
  return { type: 'statement_block', text, startIndex: 0, endIndex: at, children };
}

const same = (a: Part[], b: Part[], message?: string): void => assert.equal(normalizedBodyText(tree(a)), normalizedBodyText(tree(b)), message);
const differ = (a: Part[], b: Part[], message?: string): void => assert.notEqual(normalizedBodyText(tree(a)), normalizedBodyText(tree(b)), message);

test('bodies that differ only in comments normalize to the same text', () => {
  const code = ['{\n  const total = items.reduce((sum, i) => sum + i.price, 0);\n  return round(total, 2);\n}'];
  same(['{\n  ', { comment: '// sum the prices' }, '\n  const total = items.reduce((sum, i) => sum + i.price, 0);\n  return round(total, 2);\n}'], code);
  same(['{ ', { comment: '/* a */' }, ' const x = 1; ', { comment: '/* b */' }, ' return x; }'], ['{ const x = 1; return x; }']);
});

test('a block comment between two tokens leaves a space, so tokens never fuse', () => {
  assert.equal(normalizedBodyText(tree(['a', { comment: '/**/' }, 'b'])), 'a b');
  assert.equal(normalizedBodyText(tree(['return a', { comment: '// why' }, '\n+ b;'])), 'return a + b;');
});

test('whitespace and comments together: formatting and commentary are both ignored', () => {
  same(['{\n    return   a +\n  b;\n}'], ['{ return a + b; }']);
  same(['{ return a', { comment: '/* the sum */' }, ' + b; }'], ['{\n  return a + b;\n}']);
});

test('code is never altered: a string, template or regular expression that looks like a comment is a code node and stays', () => {
  // The tree has no comment node for these, so there is nothing to cut.
  const withUrl = ['{ return fetch("http://example.com/a//b"); }'];
  const withRegex = ['{ return text.replace(/\\/\\/.*$/, ""); }'];
  const withTemplate = ['{ return `${base}/* not a comment */`; }'];
  assert.equal(normalizedBodyText(tree(withUrl)), '{ return fetch("http://example.com/a//b"); }');
  assert.equal(normalizedBodyText(tree(withRegex)), '{ return text.replace(/\\/\\/.*$/, ""); }');
  assert.equal(normalizedBodyText(tree(withTemplate)), '{ return `${base}/* not a comment */`; }');
  differ(['{ return `${base}/* x */`; }'], ['{ return `${base}/* y */`; }'], 'text inside a template differs, so the bodies differ');
  differ(['{ return fetch("a//b"); }'], ['{ return fetch("a//c"); }']);
});

test('different code is still different once comments are ignored', () => {
  differ(['{ return a + b; }'], ['{ return a - b; }']);
  differ(['{ return a', { comment: '// x' }, ' + b; }'], ['{ return a - b; }']);
});

test('comments that tools act on are kept: bodies that differ in one are not identical', () => {
  differ(['{ ', { comment: '// @ts-ignore' }, '\n  return legacy(a); }'], ['{ return legacy(a); }'], 'a type-check suppression is not commentary');
  differ(['{ return ', { comment: '/*#__PURE__*/' }, ' make(a); }'], ['{ return make(a); }'], 'a bundler purity hint is not commentary');
  differ(['{ ', { comment: '// eslint-disable-next-line no-eval' }, '\n return eval(a); }'], ['{ return eval(a); }']);
  differ(['{ const m = await import(', { comment: '/* webpackChunkName: "x" */' }, ' "./x"); }'], ['{ const m = await import("./x"); }']);
  differ(['{ ', { comment: '# type: ignore' }, '\n return value }'], ['{ return value }']);
  differ(['{ ', { comment: '# noqa: E501' }, '\n return value }'], ['{ return value }']);
  // An ordinary comment next to a directive is still removed.
  assert.equal(normalizedBodyText(tree(['{ ', { comment: '// note' }, ' ', { comment: '// @ts-ignore' }, '\n f(); }'])), '{ // @ts-ignore f(); }');
});

test('isDirectiveComment tells directives from commentary', () => {
  for (const directive of ['// @ts-expect-error', '/* @ts-ignore */', '// eslint-disable-line', '/* eslint-disable */', '/*#__PURE__*/', '//# sourceMappingURL=a.js.map', '/* @vite-ignore */', '/* webpackIgnore: true */', '// prettier-ignore', '/* istanbul ignore next */', '// c8 ignore next', '/** @type {Foo} */', '# type: ignore', '# noqa', '# pylint: disable=x', '# pragma: no cover', '# fmt: off', '# mypy: ignore-errors', '// @jsx h']) {
    assert.equal(isDirectiveComment(directive), true, directive);
  }
  for (const commentary of ['// sum the prices', '/* the total */', '# loop over rows', '/** Adds two numbers. */', '// TODO: handle empty input', '// see https://example.com', '# the order matters here', '/* a */']) {
    assert.equal(isDirectiveComment(commentary), false, commentary);
  }
});

test('if a comment node does not match the text at its offsets, nothing is removed (fewer bodies equal, never more)', () => {
  const body = tree(['{ return a', { comment: '/* c */' }, ' + b; }']);
  // A build that counts positions differently: the comment node points at the wrong text.
  const skewed: BodyNode = { ...body, children: (body.children as BodyNode[]).map((c) => (c.type === 'comment' ? { ...c, startIndex: c.startIndex + 2, endIndex: c.endIndex + 2 } : c)) };
  assert.equal(normalizedBodyText(skewed), '{ return a/* c */ + b; }');
  // Out-of-range and overlapping nodes are refused the same way.
  const outside: BodyNode = { ...body, children: [{ type: 'comment', text: '/* c */', startIndex: 400, endIndex: 407, children: [] }] };
  assert.equal(normalizedBodyText(outside), '{ return a/* c */ + b; }');
});

test('a comment nested inside a deeper node is found, and a body with no comments is only whitespace-normalized', () => {
  const inner: BodyNode = { type: 'comment', text: '// deep', startIndex: 8, endIndex: 15, children: [] };
  const body: BodyNode = {
    type: 'statement_block',
    text: '{ call( // deep\n 1) }',
    startIndex: 0,
    endIndex: 21,
    children: [{ type: 'call_expression', text: 'call( // deep\n 1)', startIndex: 2, endIndex: 19, children: [{ type: 'arguments', text: '( // deep\n 1)', startIndex: 6, endIndex: 19, children: [inner] }] }],
  };
  assert.equal(normalizedBodyText(body), '{ call( 1) }');
  assert.equal(normalizedBodyText(tree(['{  a;\n\n  b;  }'])), '{ a; b; }');
});
