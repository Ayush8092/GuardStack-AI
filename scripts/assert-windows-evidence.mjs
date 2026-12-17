// Windows evidence gate. The Windows-only tests (process-tree termination, ACL checks, link, junction and removal-race tests) are skipped on every other platform, and a
// skipped test is reported as a pass. This script reads the TAP output of those test files and fails unless every required test
// actually RAN and passed, so a green run on Windows cannot be a run in which they were skipped. It proves nothing on other
// platforms: it requires process.platform to be win32 unless --allow-non-windows is given (used only by its own unit test).
// A required test counts only when it appears EXACTLY ONCE, is not skipped or TODO, and passed. Missing, skipped, duplicated and failed all fail the gate.
//
//   GUARDSTACK_WINDOWS_SLOW=1 node --import tsx --test --test-reporter=tap <the files listed in the Windows evidence step of .github/workflows/ci.yml> > evidence.tap
//   node scripts/assert-windows-evidence.mjs evidence.tap
//
// The TAP file may be UTF-8 (with or without a BOM) or UTF-16LE (what a Windows PowerShell ">" redirect writes, with a BOM). Any other encoding is rejected
// with an error (exit code 4) instead of being parsed into zero tests.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// The 18 process-tree and ACL tests: 12 process-tree tests (including pipe-close cleanup and three taskkill fallback modes) and 6 real Windows ACL tests.
export const REQUIRED_PROCESS_AND_ACL = [
  'terminateGitChildren ends the git process and the process it started',
  'cancelling a request ends the git process and the process it started',
  'killing the tree leaves an unrelated process running',
  'a git call that ends normally leaves nothing for shutdown to kill, and nothing is started to kill it',
  'when taskkill is missing, cancelling still ends the launcher and releases the caller',
  'when taskkill is hung, cancelling still ends the launcher and releases the caller',
  'when taskkill is failing, cancelling still ends the launcher and releases the caller',
  'terminateGitChildren with nothing running does nothing on Windows either',
  'shutdown with a working taskkill reports a terminated tree and leaves no descendant',
  'cancelling with a working taskkill ends the tree and records no degraded cleanup',
  'pid/exit race: a process that has already ended is not targeted by taskkill',
  'real Windows: a custom directory that is private to the user works',
  'real Windows: the standard user-local state directory works',
  'real Windows: a custom directory that Everyone can access is refused',
  'real Windows: an existing key that was opened up to Everyone is refused',
  'real Windows: a missing key is created with an ACL that passes the check',
  'the client closing the pipe stops the server and the git process tree it was waiting on',
  'real Windows: a state directory that does not exist and cannot be created falls back safely',
];

// The lock-owner link tests (test/lock-owner-bounded-read.test.ts). They are nested in a describe(), so their TAP lines are indented; these are the
// names exactly as the TAP reporter prints them (checked against real TAP output, not written from memory). They are skipped when the machine cannot
// create the link (a Windows account without the symlink privilege): a skip is then an environment limitation and this gate fails, by design.
export const REQUIRED_LOCK_OWNER = [
  'a symbolic link as owner.json is not followed, on every platform including Windows',
  'a hard-linked owner record in a lock directory is "owner unknown"',
];

// The Windows-native LINK, JUNCTION and REMOVAL-RACE tests. Each of these replaces a POSIX-only test that is skipped on Windows (the fchmod/descriptor tests of
// the .guardian state directory, the linked state-directory tests of the integrations, the pin tests of safe removal), or covers a Windows-only fact (a
// junction needs no privilege, so a hostile repository can always plant one; NTFS tunneling). They skip when the machine cannot create the link, and a skip
// is then an environment limitation, not evidence: the gate fails. The names are exactly as the TAP reporter prints them (the integrations tests prefix the
// kind of link: "junction: ..." is the run that uses an explicit junction).
export const REQUIRED_WINDOWS_LINKS = [
  // test/state-dir-junction.test.ts: the cache directory .guardian as a junction, planted or swapped in at every step
  'junction: a .guardian that already is a junction to another directory is refused: memory cache, the target is not written to',
  'junction: a .guardian junction to an empty directory inside the workspace is refused too, and the target stays empty',
  'junction: .guardian swapped for a junction right after it was verified: memory cache, nothing is written outside',
  'junction: .guardian swapped for a junction after cache.db was created: SQLite never writes through it',
  'junction: corruption recovery never deletes through a directory that was replaced by a junction',
  'junction: a refused directory leaves no trusted state; a later call on a clean workspace still gets a file cache',
  // test/integrations-state-dir-link.test.ts: the integrations record and log behind a linked .guardian
  'junction: findStateRoot does not report it as a state root',
  'junction: findStateRoot skips it and keeps looking upwards for a real one',
  'junction: loadState refuses it (invalid, so the hook stays inert) and does not return the linked record',
  'junction: readLog shows nothing from it',
  'junction: appendLog writes nothing through it',
  'junction: a link to a directory is refused at once, never retried',
  'junction: the linked record is never returned',
  'junction: a workspace reached through a link (an ancestor above .guardian) still works',
  'junction: a client configuration file behind a linked directory is still read (the check is opt-in)',
  // test/integrations-log-read-retry.test.ts: a linked log
  'a symbolic link as the log is refused at once',
  // test/safe-file-remove-windows-native.test.ts: the removal races that Windows survives without a pin descriptor
  'a symbolic link takes the name after the inspection: never followed, never deleted through, the target keeps its content',
  'the file gains a second hard link after the inspection: not deleted, both names keep the content, no private name left',
  'a hard link added in the last instant before the move: the moved file fails verification and is put back, both names keep the content',
  // test/safe-file-windows-identity.test.ts: needs GUARDSTACK_WINDOWS_SLOW=1 (the CI step sets it)
  'win32: after the tunneling window the creation time moves on (16 s; GUARDSTACK_WINDOWS_SLOW=1)',
];

// test/windows-acl-reparse.test.ts: the gaps the ACL tests of cache-key-windows.test.ts leave. The first runs on every platform (a key directory that is a
// junction into the workspace is refused); the other two use the real Windows ACL tools and are skipped elsewhere, so a skip is not evidence. Names must
// not contain a backslash or '#': the TAP reporter escapes both, and the gate compares names exactly (test/ci-workflow.test.ts enforces this).
export const REQUIRED_WINDOWS_ACL_REPARSE = [
  'Windows: a key directory that is a junction pointing into the workspace is refused, and no key is written through it',
  'real Windows: a directory that the local Users group (S-1-5-32-545) can read is refused, not only Everyone',
  'real Windows: an ACL that cannot be read (the path does not exist) is reported as not verified, never as private',
];

// test/integration-audit.test.ts: the positive counterpart of the ACL rejection tests. A private key directory beside the workspace must be ACCEPTED by the real
// checkWindowsAcls() (real icacls.exe, nothing stubbed) and the key written there, not in the workspace. Skipped off Windows, and a skip is not evidence.
export const REQUIRED_WINDOWS_ACL_POSITIVE = [
  'real Windows: a private key directory next to the workspace is accepted and the key is written there, not in the workspace',
];

// test/cache-state-dir-windows-acl.test.ts: with a real icacls.exe deny entry on .guardian, openDb() must fall back to in-memory SQLite, create no cache.db or
// -wal/-shm/-journal, write nothing outside the workspace and the test's own key directory, and, once the ACL is restored (control flags, entries and inheritance
// checked against an untouched sibling), use a real cache.db again. Skipped off Windows, and a skip is not evidence.
export const REQUIRED_WINDOWS_ACL_FALLBACK = [
  'real Windows: openDb falls back to in-memory SQLite when its .guardian directory is denied by an ACL, creates no cache files, and uses a real cache again once the ACL is restored',
];

// test/windows-acl-inheritance.test.ts: after a restrict-then-restore with the real icacls.exe the DACL of a directory goes from "D:" to "D:AI". This test builds an
// untouched sibling tree and a normalized one and requires that existing children, new children and the propagation of a later inheritable change on the parent
// (and of its removal) are the same in both. Real icacls.exe, skipped off Windows, and a skip is not evidence. If it fails on Windows, the documentation claim
// about AI must be withdrawn (docs/QUALITY-AND-VERIFICATION.md). Names must not contain a backslash or '#'.
export const REQUIRED_WINDOWS_ACL_INHERITANCE = [
  'real Windows: the D: -> D:AI normalization of a restored directory changes neither the ACLs of its existing and new children nor the propagation of a later change on the parent',
];

export const REQUIRED = [...REQUIRED_PROCESS_AND_ACL, ...REQUIRED_LOCK_OWNER, ...REQUIRED_WINDOWS_LINKS, ...REQUIRED_WINDOWS_ACL_REPARSE, ...REQUIRED_WINDOWS_ACL_POSITIVE, ...REQUIRED_WINDOWS_ACL_FALLBACK, ...REQUIRED_WINDOWS_ACL_INHERITANCE];

// Thrown when the TAP bytes are not in a supported encoding (UTF-8 with or without BOM, UTF-16LE with or without BOM). It is never caught and turned into an
// empty result: a file that cannot be decoded must not look like "no tests ran".
export class TapEncodingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TapEncodingError';
  }
}

const SUPPORTED = 'supported: UTF-8 with or without BOM, UTF-16LE';

// Strict decoding: malformed input and embedded NUL characters are both refused. The try/catch wraps ONLY the TextDecoder call, so the intentional NUL
// error below is thrown outside it and is never replaced by the generic invalid-encoding error.
function decodeStrict(label, bytes, what) {
  let text;
  try {
    // fatal: malformed input throws instead of becoming U+FFFD. ignoreBOM: the BOM was already handled here, a second one is content, not silently dropped.
    text = new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new TapEncodingError(`TAP input is not valid ${what}; refusing to parse it (${SUPPORTED})`);
  }
  if (text.includes('\0')) {
    throw new TapEncodingError(`TAP input contains a NUL character after decoding as ${what}; refusing to parse it (${SUPPORTED})`);
  }
  return text;
}

// How many bytes at the start of a BOM-less file are decoded to decide whether it is UTF-16LE TAP text (64 UTF-16 code units: the version line is at most 16).
const UTF16LE_PROBE_BYTES = 128;

// True only when the start of the bytes is UTF-16LE text that begins with the TAP version line ("TAP version 13" or "TAP version 14", then a line end or the end of
// the input). A nonzero byte followed by a NUL is NOT enough: arbitrary binary data has that too. The probe is a bounded, even-length prefix decoded strictly; it is
// never allowed to throw, and it does not look for NULs (the full strict decode that follows does, and reports them as such).
export function looksLikeUtf16leTap(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let length = Math.min(b.length, UTF16LE_PROBE_BYTES);
  length -= length % 2;
  // a probe that ends between the two halves of a surrogate pair is not malformed text, only cut short: leave the high surrogate out
  if (length >= 2 && b[length - 1] >= 0xd8 && b[length - 1] <= 0xdb) length -= 2;
  if (length === 0) return false;
  let head;
  try {
    head = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(b.subarray(0, length));
  } catch {
    return false;
  }
  return /^TAP version 1[34](?:\r?\n|$)/.test(head);
}

// Bytes of a TAP report to text. A BOM decides: EF BB BF is UTF-8, FF FE is UTF-16LE; FE FF (UTF-16BE) and the UTF-32 BOMs are refused. Without a BOM the bytes are UTF-8,
// unless they hold NUL bytes and start with a UTF-16LE "TAP version 13/14" line (see looksLikeUtf16leTap). Anything else with a NUL is not text we read. Every supported
// path goes through decodeStrict, so malformed bytes and embedded NUL characters are refused in all of them.
export function decodeTap(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const n = b.length;
  const unsupported = (what) => new TapEncodingError(`TAP input is ${what}, which is not supported (${SUPPORTED})`);
  if (n >= 4 && b[0] === 0xff && b[1] === 0xfe && b[2] === 0 && b[3] === 0) throw unsupported('UTF-32LE (BOM FF FE 00 00)');
  if (n >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 0xfe && b[3] === 0xff) throw unsupported('UTF-32BE (BOM 00 00 FE FF)');
  if (n >= 2 && b[0] === 0xfe && b[1] === 0xff) throw unsupported('UTF-16BE (BOM FE FF)');
  if (n >= 2 && b[0] === 0xff && b[1] === 0xfe) return decodeUtf16le(b.subarray(2));
  if (n >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return decodeStrict('utf-8', b.subarray(3), 'UTF-8');
  if (b.includes(0)) {
    if (looksLikeUtf16leTap(b)) return decodeUtf16le(b);
    throw new TapEncodingError(`TAP input contains NUL bytes but is not UTF-16LE text starting with a TAP version line (UTF-16BE without a BOM, UTF-32 and binary data are not supported; ${SUPPORTED})`);
  }
  return decodeStrict('utf-8', b, 'UTF-8');
}

function decodeUtf16le(body) {
  if (body.length % 2 !== 0) throw new TapEncodingError('TAP input is not valid UTF-16LE (odd number of bytes); refusing to parse it');
  return decodeStrict('utf-16le', body, 'UTF-16LE');
}

export function readTapFile(file) {
  return decodeTap(fs.readFileSync(file));
}

// Result lines of a TAP stream: "ok 3 - name", "not ok 4 - name", with an optional "# SKIP ..." / "# TODO ..." directive. Tests inside a describe()
// are SUBTESTS and the node:test reporter indents their lines, so indented lines count too. Lines inside a YAML diagnostic block ("---" ... "...")
// are never results: an error message may contain anything, including text that looks like a result line.
export function parseTap(text) {
  const results = [];
  let inYaml = false;
  for (const line of text.split(/\r?\n/)) {
    if (inYaml) {
      if (/^\s*\.\.\.\s*$/.test(line)) inYaml = false;
      continue;
    }
    if (/^\s*---\s*$/.test(line)) {
      inYaml = true;
      continue;
    }
    const m = /^\s*(not )?ok \d+ - (.*?)(?: # (SKIP|TODO)\b.*)?$/.exec(line);
    if (m) results.push({ name: m[2], ok: !m[1], directive: m[3] ?? null });
  }
  return results;
}

// The problems that make the evidence unusable; an empty list means every required test ran and passed.
export function evidenceProblems(text) {
  const results = parseTap(text);
  const problems = [];
  for (const name of REQUIRED) {
    const found = results.filter((r) => r.name === name);
    if (found.length === 0) problems.push(`did not run at all: ${name}`);
    else if (found.length > 1) problems.push(`duplicated (${found.length} results, one is required): ${name}`);
    else if (found[0].directive !== null) problems.push(`was skipped: ${name}`);
    else if (!found[0].ok) problems.push(`failed: ${name}`);
  }
  const failed = results.filter((r) => !r.ok && !REQUIRED.includes(r.name));
  for (const r of failed) problems.push(`failed: ${r.name}`);
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/assert-windows-evidence.mjs <tap-file> [--allow-non-windows]');
    process.exit(2);
  }
  if (process.platform !== 'win32' && !process.argv.includes('--allow-non-windows')) {
    console.error(`NOT RUN: this is ${process.platform}, not Windows. The Windows tests prove nothing here.`);
    process.exit(3);
  }
  let text;
  try {
    text = readTapFile(file);
  } catch (error) {
    if (!(error instanceof TapEncodingError)) throw error;
    console.error(`Windows evidence cannot be read: ${error.message}`);
    process.exit(4);
  }
  const problems = evidenceProblems(text);
  if (problems.length) {
    console.error(`Windows evidence is incomplete (${problems.length} problem(s)):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.error(`Windows evidence complete: ${REQUIRED.length} required tests ran and passed on ${process.platform}-${process.arch}, node ${process.version}`);
}
