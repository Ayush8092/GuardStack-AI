import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error the script is plain JavaScript without declarations
import { REQUIRED, TapEncodingError, decodeTap, evidenceProblems, looksLikeUtf16leTap, parseTap } from '../scripts/assert-windows-evidence.mjs';

// The TAP report of the Windows evidence step may be written by "node ... > file" (UTF-8) or by a Windows PowerShell redirect (UTF-16LE with a BOM).
// The gate must read both, and must refuse an encoding it cannot read instead of parsing zero tests. The required names themselves are covered by windows-evidence.test.ts.

const GATE = 'scripts/assert-windows-evidence.mjs';
const names = REQUIRED as string[];
const tap = (lines: string[], eol = '\n'): string => `TAP version 13${eol}${lines.join(eol)}${eol}1..${lines.length}${eol}`;
const allOk = (): string[] => names.map((name, i) => `ok ${i + 1} - ${name}`);

const encodings: Array<[string, (text: string) => Buffer]> = [
  ['UTF-8', (text) => Buffer.from(text, 'utf8')],
  ['UTF-8 with BOM', (text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])],
  ['UTF-16LE with BOM', (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])],
  ['UTF-16LE without BOM', (text) => Buffer.from(text, 'utf16le')],
];

// what the gate does with a file: decode, then judge
const problemsOf = (bytes: Buffer): string[] => evidenceProblems(decodeTap(bytes) as string);

for (const [label, encode] of encodings) {
  test(`${label}: a complete run passes and the parser sees every result`, () => {
    const text = decodeTap(encode(tap(allOk()))) as string;
    assert.equal(text, tap(allOk()), 'the decoded text is exactly the text that was encoded, BOM removed');
    assert.equal((parseTap(text) as unknown[]).length, 46);
    assert.deepEqual(evidenceProblems(text), []);
  });

  test(`${label}: CRLF line ends (what PowerShell writes) read the same`, () => {
    assert.deepEqual(problemsOf(encode(tap(allOk(), '\r\n'))), []);
  });

  test(`${label}: a skipped required test is a problem`, () => {
    const lines = allOk();
    lines[3] += ' # SKIP the process tree behaviour under test is specific to Windows';
    assert.deepEqual(problemsOf(encode(tap(lines))), [`was skipped: ${names[3]}`]);
  });

  test(`${label}: a missing required test is a problem`, () => {
    assert.deepEqual(problemsOf(encode(tap(allOk().filter((_, i) => i !== 7)))), [`did not run at all: ${names[7]}`]);
  });

  test(`${label}: a duplicated required test is a problem`, () => {
    const lines = [...allOk(), `ok 99 - ${names[0]}`];
    assert.deepEqual(problemsOf(encode(tap(lines))), [`duplicated (2 results, one is required): ${names[0]}`]);
  });

  test(`${label}: failed tests and non-ASCII names survive decoding`, () => {
    const lines = allOk();
    lines[5] = `not ok 6 - ${names[5]}`;
    lines.push('ok 100 - naïve → 日本語 😀');
    const text = decodeTap(encode(tap(lines))) as string;
    assert.deepEqual(evidenceProblems(text), [`failed: ${names[5]}`]);
    assert.ok((parseTap(text) as Array<{ name: string }>).some((r) => r.name === 'naïve → 日本語 😀'));
  });
}

test('an empty file is valid text with no results: every required test is reported as not run (never an exception)', () => {
  assert.equal(decodeTap(Buffer.alloc(0)), '');
  assert.equal(problemsOf(Buffer.alloc(0)).length, 46);
  assert.equal(problemsOf(Buffer.from([0xef, 0xbb, 0xbf])).length, 46);
  assert.equal(problemsOf(Buffer.from([0xff, 0xfe])).length, 46);
});

test('unsupported or malformed encodings are rejected with a clear error, never parsed into zero tests', () => {
  const text = tap(allOk());
  const be = Buffer.from(text, 'utf16le').swap16();
  const bad: Array<[string, Buffer, RegExp]> = [
    ['UTF-16BE with BOM', Buffer.concat([Buffer.from([0xfe, 0xff]), be]), /UTF-16BE/],
    ['UTF-16BE without BOM', be, /NUL bytes but is not UTF-16LE/],
    ['UTF-32LE with BOM', Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), Buffer.from(text, 'utf16le')]), /UTF-32LE/],
    ['UTF-32BE with BOM', Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), Buffer.from(text, 'utf16le')]), /UTF-32BE/],
    ['Latin-1 / Windows-1252 text (invalid UTF-8)', Buffer.from(tap([...allOk(), 'ok 100 - caf\u00e9']), 'latin1'), /not valid UTF-8/],
    ['UTF-8 BOM followed by invalid UTF-8', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0xc3, 0x28])]), /not valid UTF-8/],
    ['UTF-16LE with an odd number of bytes', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le'), Buffer.from([0x41])]), /odd number of bytes/],
    ['UTF-16LE with a lone surrogate', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok 1 - a', 'utf16le'), Buffer.from([0x00, 0xd8])]), /not valid UTF-16LE/],
    ['binary data with NUL bytes', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00]), /NUL bytes/],
    ['UTF-8 text with a stray NUL byte', Buffer.from(`${tap(allOk())}\0`, 'utf8'), /NUL bytes/],
  ];
  for (const [label, bytes, message] of bad) {
    assert.throws(() => decodeTap(bytes), (error: unknown) => error instanceof TapEncodingError && message.test(error.message), label);
  }
});

test('the command line reads every supported encoding, keeps its exit codes, and refuses an unsupported one with a message and exit code 4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'windows-evidence-'));
  try {
    const run = (bytes: Buffer) => {
      const file = join(dir, 'evidence.tap');
      writeFileSync(file, bytes);
      return spawnSync(process.execPath, [GATE, file, '--allow-non-windows'], { encoding: 'utf8' });
    };
    for (const [label, encode] of encodings) {
      const ok = run(encode(tap(allOk())));
      assert.equal(ok.status, 0, `${label}: ${ok.stderr}`);
      assert.match(ok.stderr, /Windows evidence complete: 46 required tests ran and passed/, label);

      const skipped = allOk();
      skipped[0] += ' # SKIP not here';
      const incomplete = run(encode(tap(skipped)));
      assert.equal(incomplete.status, 1, label);
      assert.match(incomplete.stderr, /Windows evidence is incomplete \(1 problem\(s\)\)/, label);
      assert.ok(incomplete.stderr.includes(`was skipped: ${names[0]}`), label);
    }
    const rejected = run(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(tap(allOk()), 'utf16le').swap16()]));
    assert.equal(rejected.status, 4);
    assert.match(rejected.stderr, /Windows evidence cannot be read: TAP input is UTF-16BE/);
    assert.doesNotMatch(rejected.stderr, /did not run at all/, 'it is an encoding error, not 46 missing tests');
    // the usage and platform exits are unchanged
    assert.equal(spawnSync(process.execPath, [GATE], { encoding: 'utf8' }).status, 2);
    if (process.platform !== 'win32') assert.equal(spawnSync(process.execPath, [GATE, join(dir, 'evidence.tap')], { encoding: 'utf8' }).status, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: a NUL is rejected after decoding for every supported encoding (the BOM branches used to return before any check), and a file without a BOM is
// UTF-16LE only when it starts with the TAP version line, not merely with a nonzero byte followed by a NUL.
const withNul = (text: string): string => `${text.slice(0, 40)}\0${text.slice(40)}`;

test('a NUL character is rejected for UTF-8 with BOM, UTF-16LE with BOM, UTF-8 and UTF-16LE without BOM', () => {
  const text = withNul(tap(allOk()));
  const cases: Array<[string, Buffer, RegExp]> = [
    ['UTF-8 with BOM and an embedded NUL', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]), /NUL character after decoding as UTF-8/],
    ['UTF-16LE with BOM and an embedded NUL', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), /NUL character after decoding as UTF-16LE/],
    ['UTF-16LE without BOM and an embedded NUL (valid TAP prefix)', Buffer.from(text, 'utf16le'), /NUL character after decoding as UTF-16LE/],
    ['UTF-8 without BOM and an embedded NUL', Buffer.from(text, 'utf8'), /NUL bytes/],
    ['UTF-8 with BOM and a trailing NUL', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${tap(allOk())}\0`, 'utf8')]), /NUL character after decoding as UTF-8/],
    ['UTF-16LE with BOM and a trailing NUL', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${tap(allOk())}\0`, 'utf16le')]), /NUL character after decoding as UTF-16LE/],
  ];
  for (const [label, bytes, message] of cases) {
    assert.throws(() => decodeTap(bytes), (error: unknown) => error instanceof TapEncodingError && message.test(error.message), label);
  }
});

test('binary data is not UTF-16LE just because it starts with a nonzero byte followed by a NUL', () => {
  const header = Buffer.from('TAP version 13\n', 'utf16le');
  const bad: Array<[string, Buffer]> = [
    ['nonzero, NUL, then arbitrary bytes (even length)', Buffer.from([0x50, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03])],
    ['nonzero, NUL, then a long run of arbitrary bytes', Buffer.concat([Buffer.from([0x41, 0x00]), Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 7 + 3) & 0xff))])],
    ['UTF-16LE text that is not a TAP report (no version line)', Buffer.from(`ok 1 - ${names[0]}\n`, 'utf16le')],
    ['UTF-16LE with the version line in the wrong place', Buffer.from(`# note\n${tap(allOk())}`, 'utf16le')],
    ['UTF-16LE with an unknown TAP version', Buffer.from(tap(allOk()).replace('13', '99'), 'utf16le')],
    ['UTF-16LE with a version line that continues (TAP version 13x)', Buffer.from(tap(allOk()).replace('13', '13x'), 'utf16le')],
    ['a truncated version line', header.subarray(0, 20)],
  ];
  for (const [label, bytes] of bad) {
    assert.throws(() => decodeTap(bytes), (error: unknown) => error instanceof TapEncodingError && /NUL bytes but is not UTF-16LE text starting with a TAP version line/.test(error.message), label);
  }
});

test('a valid UTF-16LE report without a BOM is still accepted: LF, CRLF, TAP version 14, and a version line alone', () => {
  assert.deepEqual(problemsOf(Buffer.from(tap(allOk()), 'utf16le')), []);
  assert.deepEqual(problemsOf(Buffer.from(tap(allOk(), '\r\n'), 'utf16le')), []);
  assert.deepEqual(problemsOf(Buffer.from(tap(allOk()).replace('version 13', 'version 14'), 'utf16le')), []);
  assert.equal(decodeTap(Buffer.from('TAP version 13', 'utf16le')), 'TAP version 13');
  assert.equal(decodeTap(Buffer.from('TAP version 13\r\n', 'utf16le')), 'TAP version 13\r\n');
  assert.equal(problemsOf(Buffer.from('TAP version 13\n', 'utf16le')).length, 46);
});

// Regression: looksLikeUtf16leTap() decodes only a 128-byte (64 code unit) prefix. When that prefix ends between the two halves of a surrogate pair, a strict decode
// of the cut prefix would fail, and a valid report would be refused. Here the high surrogate of an emoji is the LAST code unit inside the probe and the low
// surrogate is the first one outside it.
test('a valid UTF-16LE report without a BOM is accepted when an emoji straddles the 128-byte probe boundary (high surrogate last inside, low surrogate first outside)', () => {
  const PROBE_BYTES = 128;
  const header = 'TAP version 13\n';
  // 63 code units before the emoji: the header (15), then a comment line "# xxx..." padded to exactly 63 units. The emoji starts at code unit 63 (byte 126).
  const prefix = `${header}# ${'x'.repeat(PROBE_BYTES / 2 - 1 - header.length - 2)}`;
  assert.equal(prefix.length, PROBE_BYTES / 2 - 1, 'the emoji starts at the last code unit of the probe');
  const text = `${prefix}\u{1F600} boundary\n${allOk().join('\n')}\n1..${names.length}\n`;
  const bytes = Buffer.from(text, 'utf16le');

  // the test really sits on the boundary: byte 126-127 is a high surrogate, byte 128-129 the matching low surrogate, and the file is longer than the probe
  assert.ok(bytes.length > PROBE_BYTES + 2);
  const high = bytes.readUInt16LE(PROBE_BYTES - 2);
  const low = bytes.readUInt16LE(PROBE_BYTES);
  assert.ok(high >= 0xd800 && high <= 0xdbff, `code unit 63 is a high surrogate (0x${high.toString(16)})`);
  assert.ok(low >= 0xdc00 && low <= 0xdfff, `code unit 64 is a low surrogate (0x${low.toString(16)})`);
  // ... and a plain strict decode of exactly the probe fails, so only the trimming of the cut pair makes the header check work
  assert.throws(() => new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, PROBE_BYTES)), TypeError);

  assert.equal(looksLikeUtf16leTap(bytes), true, 'the probe sees the TAP version line although it ends inside the pair');
  const decoded = decodeTap(bytes) as string;
  assert.equal(decoded, text, 'the decoded text is exactly the text that was encoded');
  assert.ok(decoded.includes('\u{1F600} boundary'), 'the emoji is intact, both halves present and in order');
  assert.deepEqual(evidenceProblems(decoded), [], 'a complete run is still complete');
  assert.equal((parseTap(decoded) as unknown[]).length, 46);
});

test('the command line refuses a BOM file with a NUL and binary data that looks like UTF-16LE, with exit code 4 and no "did not run" noise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'windows-evidence-'));
  try {
    const file = join(dir, 'evidence.tap');
    const text = withNul(tap(allOk()));
    for (const bytes of [
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
      Buffer.from([0x50, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]),
    ]) {
      writeFileSync(file, bytes);
      const run = spawnSync(process.execPath, [GATE, file, '--allow-non-windows'], { encoding: 'utf8' });
      assert.equal(run.status, 4, run.stderr);
      assert.match(run.stderr, /Windows evidence cannot be read: TAP input contains/);
      assert.doesNotMatch(run.stderr, /did not run at all/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
