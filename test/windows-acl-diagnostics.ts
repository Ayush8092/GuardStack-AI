import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentLocalAdministratorSid, currentUserSid, readSddls } from '../src/db/windows-acl.js';
import { aceList, daclFlags } from './acl-sddl.js';

// DIAGNOSTIC ONLY. Used by test/cache-state-dir-windows-acl.test.ts to find out WHY Windows lets the current user create a file in a directory whose DACL carries a
// deny entry for that user. Nothing here changes an ACL, a token or a production code path, and nothing here asserts: every function reports what it observed through
// `emit` and never throws. The only things it writes are probe files named acl-diag-*.tmp inside the directory under test; each is removed again and the removal is
// verified and reported.
//
// Two layers:
//  - PURE parsers and formatters (SDDL entries, access masks, `whoami /fo csv` output). They run and are unit-tested on every platform
//    (test/windows-acl-diagnostics.test.ts). They prove how text is READ, not what Windows does.
//  - Windows probes (whoami, icacls, PowerShell with P/Invoke, fs calls). They only mean something on Windows; elsewhere they say so and do nothing.

export type Emit = (line: string) => void;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Pure part
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

// File-system access mask bits as they apply to a DIRECTORY (the same bits mean READ_DATA, WRITE_DATA and APPEND_DATA on a file).
const MASK_NAMES: ReadonlyArray<readonly [number, string]> = [
  [0x1, 'LIST_DIRECTORY/READ_DATA'],
  [0x2, 'ADD_FILE/WRITE_DATA'],
  [0x4, 'ADD_SUBDIRECTORY/APPEND_DATA'],
  [0x8, 'READ_EA'],
  [0x10, 'WRITE_EA'],
  [0x20, 'TRAVERSE/EXECUTE'],
  [0x40, 'DELETE_CHILD'],
  [0x80, 'READ_ATTRIBUTES'],
  [0x100, 'WRITE_ATTRIBUTES'],
  [0x10000, 'DELETE'],
  [0x20000, 'READ_CONTROL'],
  [0x40000, 'WRITE_DAC'],
  [0x80000, 'WRITE_OWNER'],
  [0x100000, 'SYNCHRONIZE'],
];

// SDDL rights tokens. NOTE the SDDL names are the Active Directory ones, so on a file or directory "DC" is 0x2 (ADD_FILE/WRITE_DATA, NOT "delete child") and "DT" is 0x40
// (DELETE_CHILD), while "WD" is WRITE_DAC (0x40000, unrelated to icacls' WD = write data). That is why the denied rights (RD,WD,AD,DC) read "CCDCLCDT" in SDDL.
const SDDL_RIGHTS: Record<string, number> = {
  CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100,
  SD: 0x10000, RC: 0x20000, WD: 0x40000, WO: 0x80000,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  GA: 0x10000000, GX: 0x20000000, GW: 0x40000000, GR: 0x80000000,
};

// The rights field of an ACE as a number, or null when it holds a token this table does not know (the report then prints the raw text only).
export const parseRights = (text: string): number | null => {
  const t = text.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return Number.parseInt(t.slice(2), 16);
  if (/^\d+$/.test(t)) return Number.parseInt(t, 10);
  if (t === '' || t.length % 2 !== 0) return null;
  let mask = 0;
  for (let i = 0; i < t.length; i += 2) {
    const bit = SDDL_RIGHTS[t.slice(i, i + 2)];
    if (bit === undefined) return null;
    mask = (mask | bit) >>> 0;
  }
  return mask;
};

export const hex = (mask: number): string => `0x${(mask >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;

// "0x00000047 = LIST_DIRECTORY/READ_DATA|ADD_FILE/WRITE_DATA|ADD_SUBDIRECTORY/APPEND_DATA|DELETE_CHILD"
export const describeMask = (mask: number): string => {
  const names = MASK_NAMES.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
  let rest = mask >>> 0;
  for (const [bit] of MASK_NAMES) rest = (rest & ~bit) >>> 0;
  if (rest !== 0) names.push(`other bits ${hex(rest)}`);
  return `${hex(mask)} = ${names.join('|') || 'no rights'}`;
};

export type Ace = {
  raw: string;
  type: string;
  kind: 'allow' | 'deny' | 'other';
  flags: string[];
  inheritOnly: boolean;
  inherited: boolean;
  rightsText: string;
  rights: number | null;
  trustee: string;
};

// "(D;OICI;CCDCLCDT;;;LA)" -> its parts. null when it does not have the six fields of an ACE.
export const parseAce = (raw: string): Ace | null => {
  const fields = raw.replace(/^\(/, '').replace(/\)$/, '').split(';');
  if (fields.length < 6) return null;
  const [type = '', flagText = '', rightsText = '', , , trustee = ''] = fields;
  const flags: string[] = flagText.match(/../g) ?? [];
  const kind = /^(A|OA|XA|ZA)$/.test(type) ? 'allow' : /^(D|OD|XD|ZD)$/.test(type) ? 'deny' : 'other';
  return { raw, type, kind, flags, inheritOnly: flags.includes('IO'), inherited: flags.includes('ID'), rightsText, rights: parseRights(rightsText), trustee };
};

// Well-known SDDL trustee aliases. LA (the built-in local Administrator, RID 500) depends on the machine and is passed in separately.
const WELL_KNOWN: Record<string, string> = {
  SY: 'S-1-5-18', BA: 'S-1-5-32-544', BU: 'S-1-5-32-545', WD: 'S-1-1-0', AU: 'S-1-5-11', IU: 'S-1-5-4', CO: 'S-1-3-0', OW: 'S-1-3-4', LS: 'S-1-5-19', NS: 'S-1-5-20', AN: 'S-1-5-7',
};
export const resolveTrustee = (trustee: string, localAdminSid?: string): string | null => {
  if (/^S-1-/i.test(trustee)) return trustee.toUpperCase();
  if (trustee === 'LA') return localAdminSid ? localAdminSid.toUpperCase() : null;
  return WELL_KNOWN[trustee] ?? null;
};

// Where an ACE applies, read from its flags. IO (inherit-only) means it does NOT apply to the directory itself.
export const aceScope = (ace: Ace): string => {
  const children = [ace.flags.includes('CI') ? 'subdirectories' : '', ace.flags.includes('OI') ? 'files' : ''].filter(Boolean).join(' + ');
  const propagate = ace.flags.includes('NP') ? ' (no-propagate: one level only)' : '';
  if (ace.inheritOnly) return `INHERIT-ONLY: does NOT apply to this directory itself; applies to ${children || 'nothing'}${propagate}`;
  return `this directory${children ? ` + ${children}` : ''}${propagate}`;
};

export type Group = { name: string; type: string; sid: string; attributes: string };
export type GroupState = 'enabled' | 'deny-only' | 'not enabled / unknown';

// A small CSV reader (quoted fields, "" escapes) for `whoami /fo csv /nh`.
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i] as string;
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(field); field = ''; }
      else field += c;
    }
    row.push(field);
    rows.push(row);
  }
  return rows;
};

// `whoami /groups /fo csv /nh` -> rows of (name, type, sid, attributes); only rows with a SID in the third column.
export const parseWhoamiGroups = (csv: string): Group[] =>
  parseCsv(csv)
    .filter((r) => /^S-1-/i.test(r[2] ?? ''))
    .map((r) => ({ name: r[0] ?? '', type: r[1] ?? '', sid: (r[2] ?? '').toUpperCase(), attributes: r[3] ?? '' }));

// The attribute text is localized; these are the English phrases whoami prints. The raw attribute text is always reported next to this reading.
export const groupState = (attributes: string): GroupState =>
  /deny only/i.test(attributes) ? 'deny-only' : /enabled group/i.test(attributes) ? 'enabled' : 'not enabled / unknown';

export type Privilege = { name: string; description: string; state: string };
// `whoami /priv /fo csv /nh` -> (name, description, state).
export const parseWhoamiPriv = (csv: string): Privilege[] =>
  parseCsv(csv)
    .filter((r) => /^Se\w+Privilege$/.test(r[0] ?? ''))
    .map((r) => ({ name: r[0] as string, description: r[1] ?? '', state: r[2] ?? '' }));

// Relation of an ACE trustee to the process token, from the token data only (never from account names).
export const trusteeRelation = (sid: string | null, userSid: string | null, groups: Group[]): string => {
  if (sid === null) return 'trustee could not be resolved to a SID';
  if (userSid !== null && sid === userSid.toUpperCase()) return 'THE CURRENT USER';
  const group = groups.find((g) => g.sid === sid);
  if (group) return `a token group, ${groupState(group.attributes)} (${group.attributes})`;
  return 'NOT the user and NOT a group in this token';
};

export type AceContext = { userSid: string | null; localAdminSid: string | null; groups: Group[] };

// One readable line per ACE. This is a reading of the TEXT: whether an ACE is effective is established by the access check below, not here.
export const aceReport = (index: number, raw: string, ctx: AceContext): string => {
  const ace = parseAce(raw);
  if (ace === null) return `#${index} ${raw}: not an ACE this reader understands`;
  const sid = resolveTrustee(ace.trustee, ctx.localAdminSid ?? undefined);
  const rights = ace.rights === null ? `rights "${ace.rightsText}" (not decoded)` : `rights ${describeMask(ace.rights)}`;
  const origin = ace.inherited ? 'INHERITED' : 'EXPLICIT';
  return `#${index} ${ace.kind.toUpperCase()} ${origin} flags=[${ace.flags.join(',')}] ${rights}; trustee ${ace.trustee}${sid ? ` = ${sid}` : ''} is ${trusteeRelation(sid, ctx.userSid, ctx.groups)}; applies to: ${aceScope(ace)}`;
};

// Facts about the DACL that follow from its text alone (order, scope, who the trustees are).
export const aclFindings = (sddl: string, ctx: AceContext): string[] => {
  const out: string[] = [];
  const parsed = aceList(sddl).map((raw, i) => ({ i, ace: parseAce(raw) })).filter((x): x is { i: number; ace: Ace } => x.ace !== null);
  const mine = (a: Ace): boolean => trusteeRelation(resolveTrustee(a.trustee, ctx.localAdminSid ?? undefined), ctx.userSid, ctx.groups) === 'THE CURRENT USER';
  const denyMine = parsed.filter(({ ace }) => ace.kind === 'deny' && mine(ace));
  const denyMineHere = denyMine.filter(({ ace }) => !ace.inheritOnly);
  out.push(`deny entries naming the current user: ${denyMine.length} (applying to the directory itself: ${denyMineHere.length}; inherit-only: ${denyMine.length - denyMineHere.length})`);
  for (const { i, ace } of denyMineHere) {
    const bits = ace.rights ?? 0;
    out.push(`  deny #${i} covers ADD_FILE/WRITE_DATA (0x2): ${(bits & 0x2) !== 0}; LIST_DIRECTORY/READ_DATA (0x1): ${(bits & 0x1) !== 0}`);
    const firstAllowHere = parsed.find(({ ace: a }) => a.kind === 'allow' && !a.inheritOnly);
    out.push(`  deny #${i} comes before every allow entry that applies to the directory (text order only): ${firstAllowHere === undefined || i < firstAllowHere.i}`);
  }
  const denyGroup = parsed.filter(({ ace }) => {
    if (ace.kind !== 'deny' || mine(ace)) return false;
    const sid = resolveTrustee(ace.trustee, ctx.localAdminSid ?? undefined);
    return sid !== null && ctx.groups.some((g) => g.sid === sid);
  });
  out.push(`deny entries naming a group of the token: ${denyGroup.map(({ i, ace }) => `#${i} ${ace.trustee}`).join(', ') || 'none'}`);
  const allowMine = parsed.filter(({ ace }) => ace.kind === 'allow' && !ace.inheritOnly && mine(ace));
  out.push(`allow entries for the current user that apply to the directory itself: ${allowMine.map(({ i, ace }) => `#${i} ${ace.inherited ? 'inherited' : 'explicit'} ${ace.rights === null ? ace.rightsText : hex(ace.rights)}`).join('; ') || 'none'}`);
  const strangers = parsed.filter(({ ace }) => {
    const sid = resolveTrustee(ace.trustee, ctx.localAdminSid ?? undefined);
    if (sid === null) return true;
    return !(mine(ace) || sid === 'S-1-5-18' || sid === 'S-1-5-32-544' || sid === 'S-1-3-0' || sid === 'S-1-3-4');
  });
  out.push(`entries for trustees other than the current user, SYSTEM, Administrators, CREATOR OWNER and OWNER RIGHTS: ${strangers.map(({ i, ace }) => `#${i} ${ace.trustee}`).join(', ') || 'none'}`);
  out.push(`DACL control flags: [${daclFlags(sddl).join(',')}]`);
  return out;
};

// Group rows WITHOUT account names: SID, type, the state read from the attribute text, and the raw attribute text. Names are never printed.
export const formatGroups = (groups: Group[]): string[] =>
  groups.map((g) => `${g.sid} | ${g.type} | ${groupState(g.attributes)} | attributes: ${g.attributes}`);
// Privilege names are fixed Windows constants, not account names; the localized description is left out.
export const formatPrivileges = (privileges: Privilege[]): string[] => privileges.map((p) => `${p.name}: ${p.state}`);

// Account names that are the same on every machine and say nothing about who runs the tests.

const redactDiagnosticText = (value: string): string => {
  const profiles = [
    ...new Set(
      [process.env.USERPROFILE, os.homedir()].filter(
        (profile): profile is string => Boolean(profile),
      ),
    ),
  ];

  let result = value;

  for (const profile of profiles) {
    const escaped = profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp(escaped.replace(/[\\/]/g, '[\\\\/]'), 'gi'),
      '<USERPROFILE>',
    );
  }

  return result;
};
const WELL_KNOWN_ACCOUNT =
  /^(?:(?:NT AUTHORITY|BUILTIN|NT SERVICE|Window Manager|Font Driver Host|APPLICATION PACKAGE AUTHORITY|Mandatory Label)\\.+|Everyone|CREATOR OWNER|CREATOR GROUP|OWNER RIGHTS|ALL APPLICATION PACKAGES|ALL RESTRICTED APPLICATION PACKAGES|S-1-[\d-]+)$/i;
// icacls prints "<path> <account>:(flags)(rights)" and continuation lines "<spaces><account>:(flags)(rights)". Every ACE line is kept in full except that an account name
// that is not a well-known one is replaced by a placeholder: icacls shows machine and user names, and the SDDL section already identifies every trustee by SID.
// `dir` is the path icacls was given; it stays readable, because the exact directory is part of the evidence.
export const redactIcacls = (text: string, dir: string): string =>
  redactDiagnosticText(
    text
      .split(/\r?\n/)
      .map((line) => {
        const prefix = line.startsWith(dir) ? dir : '';
        const m = /^(\s*)(.+?):(\(.*)$/.exec(line.slice(prefix.length));
        if (!m) return line;
        const account = (m[2] as string).trim();
        return `${prefix}${m[1]}${WELL_KNOWN_ACCOUNT.test(account) ? account : '<account name redacted>'}:${m[3]}`;
      })
      .join('\n'),
  );

export type AccessCheckOutcome = { kind: 'allowed' | 'denied' | 'api-error' | 'unparsed'; mask: string | null };
// Reads one "ACCESSCHECK ..." line of section E1. An API failure ("ERR ...") is NOT a denial: only "allowed=False" is the DACL saying no for this token.
export const accessCheckOutcome = (line: string): AccessCheckOutcome => {
  const ok = /allowed=(True|False) grantedMask=(0x[0-9A-F]{8})/i.exec(line);
  if (ok) return { kind: (ok[1] as string).toLowerCase() === 'true' ? 'allowed' : 'denied', mask: ok[2] as string };
  return { kind: /\bERR\b|^ERROR\b/.test(line) ? 'api-error' : 'unparsed', mask: null };
};

const sameWindowsPath = (a: string, b: string): boolean => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Windows probes
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

type Run = { ok: boolean; status: number | null; stdout: string; stderr: string; failure: string };

const system32 = (name: string): string => path.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', name);
const powershell = (): string => system32(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));

const capture = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv; verbatim?: boolean; timeout?: number } = {}): Run => {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: options.timeout ?? 90_000, windowsHide: true, maxBuffer: 4 << 20, stdio: ['ignore', 'pipe', 'pipe'], env: options.env ?? process.env, windowsVerbatimArguments: options.verbatim });
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  if (r.error) return { ok: false, status: r.status, stdout, stderr, failure: redactDiagnosticText(r.error.message.split('\n')[0] as string) };
  return { ok: r.status === 0, status: r.status, stdout, stderr, failure: r.status === 0 ? '' : `exit ${r.status}` };
};

const message = (err: unknown): string =>
  redactDiagnosticText(
    (err instanceof Error ? err.message.split('\n')[0] : String(err)) as string,
  );

const errInfo = (err: unknown): string => {
  const e = err as NodeJS.ErrnoException;
  return `code=${e.code ?? 'none'} errno=${e.errno ?? 'none'} syscall=${e.syscall ?? 'none'} message="${message(err)}"`;
};
const rawBlock = (emit: Emit, label: string, text: string): void => {
  emit(`${label}:`);
  for (const line of text.split(/\r?\n/)) if (line.trim() !== '') emit(`  | ${line}`);
};
const runReport = (emit: Emit, label: string, run: Run): void => {
  rawBlock(
    emit,
    redactDiagnosticText(`${label} (exit ${run.ok ? 0 : run.status ?? 'none'}${run.failure && !run.ok ? `, ${run.failure}` : ''})`),
    redactDiagnosticText(`${run.stdout}${run.stderr ? `\n[stderr] ${run.stderr}` : ''}`),
  );
};
// A section never throws into the test: its failure is itself a diagnostic line.
const section = (emit: Emit, name: string, body: () => void): void => {
  emit(`===== ${name} =====`);
  try {
    body();
  } catch (err) {
    emit(`!! section "${name}" failed: ${message(err)}`);
  }
};

// Everything the later sections need to know about the process.
export type Identity = { userSid: string | null; localAdminSid: string | null; groups: Group[]; privileges: Privilege[]; summary: string[] };

export type DiagState = { identity: Identity; absolute: string; realpath: string | null; realpathNative: string | null };

const probeNames = (): string[] => [`acl-diag-node-write-${process.pid}.tmp`, `acl-diag-node-write-resolved-${process.pid}.tmp`, `acl-diag-cmd-write-${process.pid}.tmp`, `acl-diag-createfile-plain-${process.pid}.tmp`, `acl-diag-createfile-backup-${process.pid}.tmp`];

// A: who is this process, and what does its access token say?
const diagnoseIdentity = (emit: Emit): Identity => {
  const identity: Identity = { userSid: null, localAdminSid: null, groups: [], privileges: [], summary: [] };
  section(emit, 'A. process identity and token', () => {
    emit(`node ${process.version} ${process.platform}-${process.arch}; pid ${process.pid}; os ${os.release()} (account and domain names are deliberately not reported; trustees are identified by SID)`);
    try {
      identity.userSid = currentUserSid().toUpperCase();
    } catch (err) {
      emit(`currentUserSid() failed: ${message(err)}`);
    }
    try {
      identity.localAdminSid = currentLocalAdministratorSid().toUpperCase();
    } catch (err) {
      emit(`currentLocalAdministratorSid() failed: ${message(err)}`);
    }
    emit(`currentUserSid() = ${identity.userSid ?? 'unavailable'}`);
    emit(`SID that SDDL alias LA (built-in Administrator, RID 500) stands for on this machine = ${identity.localAdminSid ?? 'unavailable'}`);
    const matches = identity.userSid !== null && identity.localAdminSid !== null ? identity.userSid === identity.localAdminSid : null;
    emit(`currentUserSid() equals the LA trustee SID: ${matches === null ? 'cannot be decided' : matches}`);
    identity.summary.push(`current user SID ${identity.userSid ?? 'unavailable'}; equals LA: ${matches === null ? 'unknown' : matches}`);

    // whoami output carries account and group NAMES, so it is parsed and only SIDs, types, attributes and privilege states are reported.
    const groups = capture(system32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh']);
    if (groups.ok) identity.groups = parseWhoamiGroups(groups.stdout);
    else emit(`!! whoami /groups failed (${groups.failure}); group state is unknown`);
    const priv = capture(system32('whoami.exe'), ['/priv', '/fo', 'csv', '/nh']);
    if (priv.ok) identity.privileges = parseWhoamiPriv(priv.stdout);
    else emit(`!! whoami /priv failed (${priv.failure}); privilege state is unknown`);
    emit('token groups (SID | type | state | attributes):');
    for (const line of formatGroups(identity.groups)) emit(`  ${line}`);
    emit('token privileges (name: state):');
    for (const line of formatPrivileges(identity.privileges)) emit(`  ${line}`);
    emit(`token groups parsed: ${identity.groups.length}; deny-only groups: ${identity.groups.filter((g) => groupState(g.attributes) === 'deny-only').map((g) => g.sid).join(', ') || 'none'}`);
    const admins = identity.groups.find((g) => g.sid === 'S-1-5-32-544');
    emit(`BUILTIN\\Administrators (S-1-5-32-544) in token: ${admins ? `${groupState(admins.attributes)} (attributes: ${admins.attributes})` : 'not present'}`);
    identity.summary.push(`Administrators group in token: ${admins ? groupState(admins.attributes) : 'not present'}`);
    for (const name of ['SeBackupPrivilege', 'SeRestorePrivilege', 'SeTakeOwnershipPrivilege', 'SeSecurityPrivilege']) {
      const p = identity.privileges.find((x) => x.name === name);
      emit(`${name}: ${p ? p.state : 'not held by this token'}`);
      if (name !== 'SeTakeOwnershipPrivilege' && name !== 'SeSecurityPrivilege') identity.summary.push(`${name}: ${p ? p.state : 'not held'}`);
    }
    emit('(the user SID itself is not listed among the groups; its token state is read from GetTokenInformation below and, decisively, from the access check in section E)');
  });
  return identity;
};

// B: the directory itself, as the file system sees it.
const diagnosePath = (emit: Emit, label: string, dir: string): { absolute: string; realpath: string | null; realpathNative: string | null } => {
  const found = { absolute: path.resolve(dir), realpath: null as string | null, realpathNative: null as string | null };
  section(emit, `B. target directory (${label})`, () => {
    emit(`path as given: ${redactDiagnosticText(dir)}`);
    emit(`absolute: ${redactDiagnosticText(found.absolute)}`);
    try { found.realpath = fs.realpathSync(dir); } catch (err) { emit(`fs.realpathSync failed: ${errInfo(err)}`); }
    try { found.realpathNative = fs.realpathSync.native(dir); } catch (err) { emit(`fs.realpathSync.native failed: ${errInfo(err)}`); }
    emit(`fs.realpathSync        : ${found.realpath ? redactDiagnosticText(found.realpath) : 'unavailable'}`);
    emit(`fs.realpathSync.native : ${found.realpathNative ? redactDiagnosticText(found.realpathNative) : 'unavailable'}`);
    emit(`resolved path differs from the absolute path (case-insensitive): ${found.realpathNative === null ? 'unknown' : !sameWindowsPath(found.absolute, found.realpathNative)}`);
    try {
      const l = fs.lstatSync(dir);
      emit(`fs.lstatSync: isDirectory=${l.isDirectory()} isSymbolicLink=${l.isSymbolicLink()} (Node reports a junction as a symbolic link) mode=0o${l.mode.toString(8)} ino=${l.ino} dev=${l.dev} nlink=${l.nlink} birthtime=${l.birthtime.toISOString()}`);
    } catch (err) {
      emit(`fs.lstatSync failed: ${errInfo(err)}`);
    }
    try {
      const s = fs.statSync(dir);
      emit(`fs.statSync: isDirectory=${s.isDirectory()} ino=${s.ino} dev=${s.dev}`);
    } catch (err) {
      emit(`fs.statSync failed: ${errInfo(err)}`);
    }
    // Every ancestor: a link anywhere in the chain would send the write somewhere else than the directory whose ACL was changed.
    const links: string[] = [];
    for (let p = found.absolute, last = ''; p !== last; last = p, p = path.dirname(p)) {
      try {
        if (fs.lstatSync(p).isSymbolicLink()) links.push(p);
      } catch (err) {
        links.push(`${p} (lstat failed: ${message(err)})`);
      }
    }
    emit(`ancestors (and the directory) that are symbolic links or junctions: ${redactDiagnosticText(links.join(' ; ')) || 'none'}`);
    const ps = capture(powershell(), ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      '$i = Get-Item -LiteralPath $env:GUARDIAN_DIAG_PATH -Force',
      "'Attributes=' + $i.Attributes",
      "'IsReparsePoint=' + (($i.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)",
      "'LinkType=' + $i.LinkType",
      "'Target=' + ($i.Target -join ',')",
      "try { 'FileSystem=' + [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($i.FullName)).DriveFormat } catch { 'FileSystem=unavailable' }",
    ].join('; ')], { env: { ...process.env, GUARDIAN_DIAG_PATH: dir } });
    runReport(emit, 'PowerShell Get-Item (reparse point type, file system)', ps);
  });
  return found;
};

// C: the ACL as stored, and as icacls prints it.
const diagnoseAcl = (emit: Emit, label: string, dir: string, suppliedSddl: string, identity: Identity): void => {
  section(emit, `C. ACL of the target directory (${label})`, () => {
    // Read the DACL again here, independently of the string the test passed in, so the report shows the ACL as it is NOW.
    let sddl = suppliedSddl;
    try {
      const [fresh] = readSddls([dir]);
      emit(`raw SDDL read now (readSddls): ${fresh}`);
      emit(`raw SDDL passed in by the test : ${suppliedSddl}`);
      emit(`the two are identical: ${fresh === suppliedSddl}`);
      if (fresh !== undefined) sddl = fresh;
    } catch (err) {
      emit(`!! readSddls([dir]) failed, using the SDDL passed in: ${message(err)}`);
    }
    const ctx: AceContext = { userSid: identity.userSid, localAdminSid: identity.localAdminSid, groups: identity.groups };
    const entries = aceList(sddl);
    emit(`DACL control flags: [${daclFlags(sddl).join(',')}]; ${entries.length} entries`);
    entries.forEach((raw, i) => emit(aceReport(i, raw, ctx)));
    for (const line of aclFindings(sddl, ctx)) emit(line);
    // icacls is a separate reader: a failure of one reader never hides the output of the other.
    const ic = capture(system32('icacls.exe'), [dir]);
    runReport(emit, `icacls.exe ${dir} (non-well-known account names replaced by a placeholder)`, { ...ic, stdout: redactIcacls(ic.stdout, dir), stderr: redactIcacls(ic.stderr, dir) });
    emit('(this section reads the stored ACL. It does not show that any entry is EFFECTIVE for this token; section E1 does.)');
  });
};

// The PowerShell program of section E. Single-quoted here-string: the C# is not expanded. C# 5 syntax only (Windows PowerShell 5.1 compiles with csc).
const CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class GuardianDiag {
  [StructLayout(LayoutKind.Sequential)]
  public struct GENERIC_MAPPING { public uint GenericRead; public uint GenericWrite; public uint GenericExecute; public uint GenericAll; }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tpl);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool DeleteFileW(string name);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool DuplicateToken(IntPtr token, int level, out IntPtr dup);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool IsTokenRestricted(IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr buf, int len, out int ret);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr str);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr mem);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool AccessCheck(byte[] sd, IntPtr client, uint desired, ref GENERIC_MAPPING map, IntPtr privs, ref int privsLen, out uint granted, out bool status);

  public static string TokenFacts() {
    IntPtr tok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) return "OpenProcessToken failed win32=" + Marshal.GetLastWin32Error();
    try {
      StringBuilder sb = new StringBuilder();
      sb.Append("IsTokenRestricted=" + IsTokenRestricted(tok));
      IntPtr buf = Marshal.AllocHGlobal(512);
      try {
        int ret;
        if (GetTokenInformation(tok, 20, buf, 512, out ret)) sb.Append("; TokenIsElevated=" + Marshal.ReadInt32(buf)); else sb.Append("; TokenElevation unavailable win32=" + Marshal.GetLastWin32Error());
        if (GetTokenInformation(tok, 18, buf, 512, out ret)) sb.Append("; TokenElevationType=" + Marshal.ReadInt32(buf) + " (1=default, 2=full, 3=limited)"); else sb.Append("; TokenElevationType unavailable win32=" + Marshal.GetLastWin32Error());
        if (GetTokenInformation(tok, 1, buf, 512, out ret)) {
          IntPtr sidText;
          if (ConvertSidToStringSid(Marshal.ReadIntPtr(buf), out sidText)) { sb.Append("; TokenUser.Sid=" + Marshal.PtrToStringUni(sidText)); LocalFree(sidText); } else sb.Append("; TokenUser.Sid unavailable win32=" + Marshal.GetLastWin32Error());
          uint a = (uint)Marshal.ReadInt32(buf, IntPtr.Size);
          sb.Append("; TokenUser.Attributes=0x" + a.ToString("X") + " (deny-only bit 0x10 set: " + ((a & 0x10) != 0) + "; this field is normally 0 for the user SID, so it is weak evidence either way)");
        } else sb.Append("; TokenUser unavailable win32=" + Marshal.GetLastWin32Error());
      } finally { Marshal.FreeHGlobal(buf); }
      return sb.ToString();
    } finally { CloseHandle(tok); }
  }

  // AccessCheck of the directory's security descriptor against an impersonation copy of THIS process token. It evaluates the DACL for the token (groups,
  // deny-only state, restricting SIDs). It does NOT model the backup/restore privilege bypass of a backup-intent open.
  public static string Check(byte[] sd, uint desired) {
    IntPtr tok; IntPtr imp = IntPtr.Zero; IntPtr ps = IntPtr.Zero;
    if (!OpenProcessToken(GetCurrentProcess(), 0x000A, out tok)) return "ERR OpenProcessToken win32=" + Marshal.GetLastWin32Error();
    try {
      if (!DuplicateToken(tok, 2, out imp)) return "ERR DuplicateToken win32=" + Marshal.GetLastWin32Error();
      GENERIC_MAPPING map = new GENERIC_MAPPING();
      map.GenericRead = 0x120089; map.GenericWrite = 0x120116; map.GenericExecute = 0x1200A0; map.GenericAll = 0x1F01FF;
      // The privilege-set buffer starts at 256 bytes. If AccessCheck answers ERROR_INSUFFICIENT_BUFFER (122) it has written the size it needs into psLen: allocate
      // that size and try again. At most 3 calls in total (the first and two retries) and never more than 64 KB, so this cannot loop.
      int size = 256; int attempts = 0;
      while (true) {
        attempts++;
        ps = Marshal.AllocHGlobal(size);
        int psLen = size; uint granted; bool status;
        bool ok = AccessCheck(sd, imp, desired, ref map, ps, ref psLen, out granted, out status);
        int err = ok ? 0 : Marshal.GetLastWin32Error();
        Marshal.FreeHGlobal(ps); ps = IntPtr.Zero;
        if (ok) return "allowed=" + status + " grantedMask=0x" + granted.ToString("X8") + " (AccessCheck calls=" + attempts + ", privilegeSetBuffer=" + size + ")";
        if (err == 122 && attempts < 3 && psLen > size && psLen <= 65536) { size = psLen; continue; }
        return "ERR AccessCheck win32=" + err + " after " + attempts + " call(s); buffer=" + size + " bytes, API asked for " + psLen + (err == 122 ? " (ERROR_INSUFFICIENT_BUFFER, retry limit or size limit reached)" : "");
      }
    } finally {
      if (ps != IntPtr.Zero) Marshal.FreeHGlobal(ps);
      if (imp != IntPtr.Zero) CloseHandle(imp);
      CloseHandle(tok);
    }
  }

  // A CreateFileW call of the kind libuv makes for fs.writeFileSync (create new, write access; libuv's exact access and share bits are not copied), made twice with
  // identical arguments and the same token, directory and process. The ONLY difference between the two calls is FILE_FLAG_BACKUP_SEMANTICS (and the file name).
  // So it isolates that flag's effect for this call shape; it does not prove libuv's own call behaves the same. A created file is closed and deleted at once.
  public static string TryCreate(string file, bool backup) {
    uint flags = 0x80;
    if (backup) flags |= 0x02000000;
    IntPtr h = CreateFileW(file, 0x40000000, 7, IntPtr.Zero, 1, flags, IntPtr.Zero);
    if (h == new IntPtr(-1)) return "CreateFileW FAILED win32=" + Marshal.GetLastWin32Error() + " (5 = ERROR_ACCESS_DENIED)";
    CloseHandle(h);
    bool deleted = DeleteFileW(file);
    int derr = deleted ? 0 : Marshal.GetLastWin32Error();
    return "CreateFileW SUCCEEDED (the file was created); DeleteFileW=" + deleted + (deleted ? "" : " win32=" + derr);
  }
}
`;

const SECTION_E_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$src = @'",
  CSHARP.trim(),
  "'@",
  'Add-Type -TypeDefinition $src',
  '$in = ConvertFrom-Json -InputObject $env:GUARDIAN_DIAG_INPUT',
  "'TOKEN ' + [GuardianDiag]::TokenFacts()",
  "$sections = [System.Security.AccessControl.AccessControlSections]'Owner,Group,Access'",
  "foreach ($p in $in.paths) { try { $sd = [System.IO.Directory]::GetAccessControl($p, $sections).GetSecurityDescriptorBinaryForm(); foreach ($m in $in.masks) { 'ACCESSCHECK ' + $p + ' desired=0x' + ([uint32]$m).ToString('X8') + ' ' + [GuardianDiag]::Check($sd, [uint32]$m) } } catch { 'ERROR accesscheck ' + $p + ': ' + $_.Exception.Message } }",
  "foreach ($f in $in.creates) { try { 'CREATEFILE without backup semantics => ' + [GuardianDiag]::TryCreate($f.plain, $false); 'CREATEFILE with FILE_FLAG_BACKUP_SEMANTICS => ' + [GuardianDiag]::TryCreate($f.backup, $true) } catch { 'ERROR createfile: ' + $_.Exception.Message } }",
].join('\n');

const MASKS: ReadonlyArray<readonly [number, string]> = [
  [0x02000000, 'MAXIMUM_ALLOWED (everything the DACL grants this token)'],
  [0x1, 'LIST_DIRECTORY'],
  [0x2, 'ADD_FILE (what creating a file needs)'],
  [0x4, 'ADD_SUBDIRECTORY'],
  [0x40, 'DELETE_CHILD'],
];

// 'absent' only when the file system says ENOENT. Any other error (access denied included) is 'unknown': the file may well exist.
type Presence = 'present' | 'absent' | 'unknown';
const presence = (file: string): Presence => {
  try {
    fs.lstatSync(file);
    return 'present';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
};

// Removes a probe file and reports honestly: it is only "gone" when the file system said ENOENT afterwards.
const removeProbe = (emit: Emit, file: string): boolean => {
  const first = presence(file);
  if (first === 'absent') return true;
  emit(`  probe file ${redactDiagnosticText(file)} is ${first}; removing it`);
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    emit(`  fs.rmSync failed: ${redactDiagnosticText(errInfo(err))}`);
  }
  if (presence(file) !== 'absent') {
    const del = capture(system32('cmd.exe'), ['/d', '/c', 'del', '/f', '/q', file]);
    emit(`  fallback cmd.exe del: ${del.ok ? 'exit 0' : redactDiagnosticText(`${del.failure} ${del.stderr.trim()}`)}`);
  }
  const last = presence(file);
  emit(
  last === 'absent'
    ? `  probe file removed and verified absent (ENOENT): ${redactDiagnosticText(file)}`
    : `  !!! probe file is ${last.toUpperCase()} after removal attempts, NOT verified gone: ${redactDiagnosticText(file)}`,
  );
  return last === 'absent';
};

// E part 1: access check against the token, and the two CreateFileW calls that differ only in the backup-semantics flag.
const diagnoseAccessCheck = (emit: Emit, dir: string, summary: string[], identity: Identity): void => {
  section(emit, 'E1. access check against the process token, and CreateFileW with and without backup semantics', () => {
    const creates = { plain: path.join(dir, `acl-diag-createfile-plain-${process.pid}.tmp`), backup: path.join(dir, `acl-diag-createfile-backup-${process.pid}.tmp`) };
    const run = capture(powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SECTION_E_PS, 'utf16le').toString('base64')], {
      env: { ...process.env, GUARDIAN_DIAG_INPUT: JSON.stringify({ paths: [dir], masks: MASKS.map(([m]) => m), creates: [creates] }) },
    });
    runReport(emit, 'PowerShell (P/Invoke) output', run);
    for (const [mask, name] of MASKS) emit(`  mask legend ${hex(mask)} = ${name}`);
    for (const line of run.stdout.split(/\r?\n/)) {
      if (/^CREATEFILE /.test(line)) summary.push(line.trim().replace(/\s+/g, ' ').slice(0, 300));
      if (/^TOKEN /.test(line)) {
        summary.push(line.trim().slice(0, 300));
        const tokenSid = /TokenUser\.Sid=(S-1-[\d-]+)/.exec(line)?.[1]?.toUpperCase();
        const verdict = tokenSid === undefined ? 'the token SID could not be read' : identity.userSid === null ? 'currentUserSid() is unavailable' : `token user SID equals currentUserSid(): ${tokenSid === identity.userSid}`;
        emit(`SID read from the process token itself (GetTokenInformation): ${tokenSid ?? 'unavailable'}; ${verdict}`);
        summary.push(`SID from the token: ${verdict}`);
      }
      if (/^ACCESSCHECK /.test(line)) {
        const o = accessCheckOutcome(line);
        const text = o.kind === 'allowed' ? `ALLOWED by the DACL for this token (granted ${o.mask})` : o.kind === 'denied' ? 'DENIED by the DACL for this token' : o.kind === 'api-error' ? 'API ERROR: this is NOT a verdict on access' : 'output not understood';
        if (/desired=0x00000002 /.test(line)) {
          emit(`AccessCheck for ADD_FILE (0x2): ${text}`);
          summary.push(`AccessCheck ADD_FILE: ${text}`);
        }
      }
    }
    for (const file of Object.values(creates)) removeProbe(emit, file);
  });
};

// D and E part 2: the failing operation itself, and the comparisons.
const diagnoseOperations = (emit: Emit, dir: string, resolved: string | null, summary: string[]): void => {
  section(emit, 'D. the file creation of the failing test, repeated', () => {
    const file = path.join(dir, `acl-diag-node-write-${process.pid}.tmp`);
    let created = false;
    try {
      fs.writeFileSync(file, 'x'); // the same call as the test's assertion
      created = true;
      emit('fs.writeFileSync(file, "x"): SUCCEEDED (the denied directory let this process create a file)');
      summary.push('fs.writeFileSync into the restricted directory: SUCCEEDED');
    } catch (err) {
      emit(`fs.writeFileSync(file, "x"): FAILED as the test expects: ${errInfo(err)} (libuv maps ERROR_ACCESS_DENIED to EPERM)`);
      summary.push(`fs.writeFileSync into the restricted directory: FAILED ${(err as NodeJS.ErrnoException).code ?? ''}`);
    }
    emit(`file exists afterwards: ${presence(file)}`);
    if (created || presence(file) !== 'absent') {
      for (const [label, op] of [
        ['read (fs.readFileSync)', () => `read back "${fs.readFileSync(file, 'utf8')}"`],
        ['modify (fs.appendFileSync)', () => { fs.appendFileSync(file, 'y'); return 'appended'; }],
        ['stat', () => { const s = fs.statSync(file); return `size=${s.size} mode=0o${s.mode.toString(8)}`; }],
      ] as Array<[string, () => string]>) {
        try { emit(`  ${label}: SUCCEEDED, ${op()}`); } catch (err) { emit(`  ${label}: FAILED ${errInfo(err)}`); }
      }
      try {
        const [fileSddl] = readSddls([file]);
        emit(`  SDDL of the created file: ${fileSddl}`);
      } catch (err) {
        emit(`  SDDL of the created file unavailable: ${message(err)}`);
      }
      const ic = capture(system32('icacls.exe'), [file]);
      runReport(emit, `  icacls.exe ${file} (non-well-known account names replaced by a placeholder)`, { ...ic, stdout: redactIcacls(ic.stdout, file), stderr: redactIcacls(ic.stderr, file) });
      removeProbe(emit, file);
    }
  });

  section(emit, 'E2. comparisons: listing, resolved path, a different API path', () => {
    const list = (label: string, p: string): void => {
      try { emit(`fs.readdirSync via ${label}: SUCCEEDED, ${fs.readdirSync(p).length} entries`); summary.push(`fs.readdirSync via ${label}: SUCCEEDED`); } catch (err) { emit(`fs.readdirSync via ${label}: FAILED ${errInfo(err)}`); summary.push(`fs.readdirSync via ${label}: FAILED ${(err as NodeJS.ErrnoException).code ?? ''}`); }
    };
    list('the original path', dir);
    if (resolved !== null && !sameWindowsPath(dir, resolved)) {
      list('the resolved path', resolved);
      const file = path.join(resolved, `acl-diag-node-write-resolved-${process.pid}.tmp`);
      try { fs.writeFileSync(file, 'x'); emit('fs.writeFileSync via the resolved path: SUCCEEDED'); } catch (err) { emit(`fs.writeFileSync via the resolved path: FAILED ${errInfo(err)}`); }
      removeProbe(emit, file);
    } else {
      emit('the resolved path is the same as the original path, so there is no separate resolved-path comparison to make');
    }
    // cmd.exe redirection creates the file with a plain CreateFile call (no backup-semantics flag), under the same token as this process.
    const file = path.join(dir, `acl-diag-cmd-write-${process.pid}.tmp`);
    const cmd = capture(process.env.ComSpec ?? system32('cmd.exe'), ['/d', '/s', '/c', `"echo x>"${file}""`], { verbatim: true });
    emit(
      redactDiagnosticText(
        `cmd.exe "echo x>file" (same token, plain CreateFile): ${cmd.ok ? 'SUCCEEDED' : `FAILED exit ${cmd.status}`} ${cmd.stderr.trim()} ${cmd.stdout.trim()}`.trim(),
      ),
    );
    summary.push(redactDiagnosticText(`cmd.exe redirect create: ${cmd.ok ? 'SUCCEEDED' : 'FAILED'} ${cmd.stderr.trim().slice(0, 80)}`));
    emit(`cmd.exe created a file: ${presence(file)}`);
    removeProbe(emit, file);
  });
};

// Last line of defense: no probe file of this run may survive, whatever happened above.
const sweep = (emit: Emit, dir: string): void => {
  section(emit, 'cleanup check', () => {
    const left = probeNames().map((n) => path.join(dir, n)).filter((f) => presence(f) !== 'absent');
    emit(`diagnostic probe files still present: ${left.length === 0 ? 'none' : redactDiagnosticText(left.join(', '))}`);
    for (const f of left) removeProbe(emit, f);
  });
};

// Runs one step so that its failure is reported as a line and never stops the steps after it. Returns undefined when the step threw.
const guarded = <T>(emit: Emit, name: string, step: () => T): T | undefined => {
  try {
    return step();
  } catch (err) {
    emit(`!! step "${name}" failed: ${message(err)}`);
    return undefined;
  }
};

// Before restrict(): who we are, and what the directory is. The returned state is what diagnoseAfterRestrict compares against.
export const diagnoseBeforeRestrict = (emit: Emit, dir: string, originalSddl: string): DiagState => {
  const state: DiagState = { identity: { userSid: null, localAdminSid: null, groups: [], privileges: [], summary: [] }, absolute: path.resolve(dir), realpath: null, realpathNative: null };
  if (process.platform !== 'win32') {
    emit('not Windows: nothing to diagnose');
    return state;
  }
  state.identity = guarded(emit, 'A identity', () => diagnoseIdentity(emit)) ?? state.identity;
  const where = guarded(emit, 'B path', () => diagnosePath(emit, 'before restrict()', dir));
  if (where) Object.assign(state, where);
  guarded(emit, 'C acl', () => diagnoseAcl(emit, 'before restrict()', dir, originalSddl, state.identity));
  return state;
};

// Immediately after restrict(): the same directory again, the stored ACL again, then the operations. Every step runs even if an earlier one failed.
export const diagnoseAfterRestrict = (emit: Emit, dir: string, before: DiagState, restrictedSddl: string): void => {
  if (process.platform !== 'win32') return;
  const summary: string[] = [...before.identity.summary];
  const after = guarded(emit, 'B path', () => diagnosePath(emit, 'after restrict()', dir));
  guarded(emit, 'B comparison', () =>
    section(emit, 'B. did the target change across restrict()?', () => {
      if (!after) throw new Error('the path report after restrict() failed, so there is nothing to compare');
      emit(`absolute path unchanged: ${sameWindowsPath(before.absolute, after.absolute)}`);
      emit(`resolved path unchanged: ${before.realpathNative === null || after.realpathNative === null ? 'unknown' : sameWindowsPath(before.realpathNative, after.realpathNative)}`);
    }));
  guarded(emit, 'C acl', () => diagnoseAcl(emit, 'after restrict()', dir, restrictedSddl, before.identity));
  guarded(emit, 'E1 access check', () => diagnoseAccessCheck(emit, dir, summary, before.identity));
  guarded(emit, 'D/E2 operations', () => diagnoseOperations(emit, dir, after?.realpathNative ?? null, summary));
  guarded(emit, 'cleanup check', () => sweep(emit, dir));
  guarded(emit, 'summary', () =>
    section(emit, 'SUMMARY (observations only; read the sections above for the evidence)', () => {
      for (const line of summary) emit(`  ${line}`);
    }));
};
