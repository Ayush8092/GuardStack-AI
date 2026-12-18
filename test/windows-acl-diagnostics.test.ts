import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessCheckOutcome, aceReport, aceScope, aclFindings, describeMask, formatGroups, formatPrivileges, groupState, parseAce, parseRights, parseWhoamiGroups, parseWhoamiPriv, redactIcacls, resolveTrustee, trusteeRelation, type AceContext } from './windows-acl-diagnostics.js';

// The pure half of test/windows-acl-diagnostics.ts, on every platform. It proves how SDDL text, access masks and `whoami /fo csv` output are READ. It says nothing about what
// Windows does with a token or an ACL: that is observed only by the Windows-only test.

const LA_SID = 'S-1-5-21-111-222-333-500';
// The two SDDL strings from the failing GitHub Actions run.
const ORIGINAL = 'O:LAD:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)';
const RESTRICTED = 'O:LAD:AI(D;OICI;CCDCLCDT;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1f01b8;;;LA)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)';
const GROUPS_CSV = [
  '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
  '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner"',
  '"BUILTIN\\Users","Alias","S-1-5-32-545","Group used for deny only"',
  '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288","Mandatory group, Enabled by default, Enabled group"',
].join('\r\n');
const ctx = (): AceContext => ({ userSid: LA_SID, localAdminSid: LA_SID, groups: parseWhoamiGroups(GROUPS_CSV) });

test('the denied mask of the failing run decodes to read-data, add-file, append-data and delete-child (SDDL "DC" is ADD_FILE on a directory)', () => {
  assert.equal(parseRights('CCDCLCDT'), 0x47);
  assert.equal(describeMask(0x47), '0x00000047 = LIST_DIRECTORY/READ_DATA|ADD_FILE/WRITE_DATA|ADD_SUBDIRECTORY/APPEND_DATA|DELETE_CHILD');
  // the explicit allow entry icacls wrote is full control minus exactly those four rights
  assert.equal(parseRights('0x1f01b8'), 0x1f01ff & ~0x47);
  assert.equal(parseRights('FA'), 0x1f01ff);
  assert.equal(parseRights('XX'), null);
  assert.equal(parseRights(''), null);
});

test('the deny entry of the failing run applies to the directory itself and names the current user', () => {
  const deny = parseAce('(D;OICI;CCDCLCDT;;;LA)');
  assert.ok(deny);
  assert.equal(deny.kind, 'deny');
  assert.equal(deny.inheritOnly, false);
  assert.equal(deny.inherited, false);
  assert.match(aceScope(deny), /^this directory \+ subdirectories \+ files$/);
  assert.equal(resolveTrustee('LA', LA_SID), LA_SID);
  assert.equal(trusteeRelation(resolveTrustee('LA', LA_SID), LA_SID, []), 'THE CURRENT USER');
});

test('an inherit-only entry is reported as NOT applying to the directory itself', () => {
  const ace = parseAce('(D;OICIIO;CCDCLCDT;;;LA)');
  assert.ok(ace);
  assert.equal(ace.inheritOnly, true);
  assert.match(aceScope(ace), /^INHERIT-ONLY: does NOT apply to this directory itself/);
  const report = aclFindings('O:LAD:(D;OICIIO;CCDCLCDT;;;LA)(A;OICI;FA;;;LA)', ctx());
  assert.match(report[0] as string, /naming the current user: 1 \(applying to the directory itself: 0; inherit-only: 1\)/);
});

test('findings for the restricted DACL: one deny first, explicit and inherited allows for the user, nobody unexpected', () => {
  const report = aclFindings(RESTRICTED, ctx());
  assert.match(report[0] as string, /naming the current user: 1 \(applying to the directory itself: 1; inherit-only: 0\)/);
  assert.ok(report.some((l) => /covers ADD_FILE\/WRITE_DATA \(0x2\): true/.test(l)));
  assert.ok(report.some((l) => /comes before every allow entry that applies to the directory \(text order only\): true/.test(l)));
  assert.ok(report.some((l) => /#3 explicit 0x001F01B8; #6 inherited 0x001F01FF/.test(l)));
  assert.ok(report.some((l) => /other than the current user, SYSTEM, Administrators, CREATOR OWNER and OWNER RIGHTS: none/.test(l)));
  assert.ok(report.some((l) => /DACL control flags: \[AI\]/.test(l)));
});

test('findings for the original DACL: no deny entry and only an inherited allow entry for the user', () => {
  const report = aclFindings(ORIGINAL, ctx());
  assert.match(report[0] as string, /naming the current user: 0/);
  assert.ok(report.some((l) => /allow entries for the current user that apply to the directory itself: #2 inherited 0x001F01FF/.test(l)));
});

test('an unresolvable trustee is reported as such, never guessed', () => {
  assert.equal(resolveTrustee('LA', undefined), null);
  assert.equal(resolveTrustee('ZZ', LA_SID), null);
  assert.equal(trusteeRelation(null, LA_SID, []), 'trustee could not be resolved to a SID');
  assert.match(aceReport(0, '(A;;FA;;;ZZ)', ctx()), /trustee could not be resolved/);
  assert.match(aceReport(0, 'not an ace', ctx()), /not an ACE this reader understands/);
});

test('whoami /groups csv: SIDs come from the third column and the state is read from the attribute text', () => {
  const groups = parseWhoamiGroups(GROUPS_CSV);
  assert.deepEqual(groups.map((g) => g.sid), ['S-1-1-0', 'S-1-5-32-544', 'S-1-5-32-545', 'S-1-16-12288']);
  assert.equal(groupState(groups[1]?.attributes ?? ''), 'enabled');
  assert.equal(groupState(groups[2]?.attributes ?? ''), 'deny-only');
  assert.equal(groupState('Mandatory group'), 'not enabled / unknown');
  assert.match(trusteeRelation('S-1-5-32-544', LA_SID, groups), /a token group, enabled/);
  assert.match(trusteeRelation('S-1-5-32-545', LA_SID, groups), /a token group, deny-only/);
  assert.equal(trusteeRelation('S-1-5-4', LA_SID, groups), 'NOT the user and NOT a group in this token');
});

test('whoami /priv csv: name, description and state, quoted commas kept inside a field', () => {
  const csv = '"SeBackupPrivilege","Back up files and directories","Disabled"\r\n"SeChangeNotifyPrivilege","Bypass traverse checking, per user","Enabled"\r\nnot a privilege row';
  assert.deepEqual(parseWhoamiPriv(csv), [
    { name: 'SeBackupPrivilege', description: 'Back up files and directories', state: 'Disabled' },
    { name: 'SeChangeNotifyPrivilege', description: 'Bypass traverse checking, per user', state: 'Enabled' },
  ]);
});

test('group and privilege reports carry SIDs, attributes and states but never an account or group name', () => {
  const csv = '"CONTOSO\\secret-group","Group","S-1-5-21-1-2-3-1234","Mandatory group, Enabled by default, Enabled group"\r\n"Everyone","Well-known group","S-1-1-0","Group used for deny only"';
  const lines = formatGroups(parseWhoamiGroups(csv));
  assert.deepEqual(lines, [
    'S-1-5-21-1-2-3-1234 | Group | enabled | attributes: Mandatory group, Enabled by default, Enabled group',
    'S-1-1-0 | Well-known group | deny-only | attributes: Group used for deny only',
  ]);
  assert.ok(!lines.join('\n').includes('secret-group'));
  assert.deepEqual(formatPrivileges(parseWhoamiPriv('"SeRestorePrivilege","Restore files and directories","Disabled"')), ['SeRestorePrivilege: Disabled']);
});

test('icacls output keeps every ACE and the directory path, and replaces only non-well-known account names', () => {
  const dir = 'C:\\Users\\x\\Temp\\ws\\.guardian';
  const raw = [
    `${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)`,
    `${' '.repeat(dir.length)} BUILTIN\\Administrators:(OI)(CI)(F)`,
    `${' '.repeat(dir.length)} RUNNERVM\\someone:(DENY)(OI)(CI)(RD,WD,AD,DC)`,
    `${' '.repeat(dir.length)} Everyone:(I)(OI)(CI)(R)`,
    '',
    'Successfully processed 1 files; Failed processing 0 files',
  ].join('\r\n');
  const out = redactIcacls(raw, dir);
  assert.ok(!out.includes('someone') && !out.includes('RUNNERVM'));
  assert.ok(out.includes(`${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)`));
  assert.ok(out.includes('BUILTIN\\Administrators:(OI)(CI)(F)'));
  assert.ok(out.includes('<account name redacted>:(DENY)(OI)(CI)(RD,WD,AD,DC)'));
  assert.ok(out.includes('Everyone:(I)(OI)(CI)(R)'));
  assert.ok(out.includes('Successfully processed 1 files; Failed processing 0 files'));
});

test('an AccessCheck API failure is reported as an API error, never as a denial', () => {
  assert.deepEqual(accessCheckOutcome('ACCESSCHECK C:\\d desired=0x00000002 allowed=False grantedMask=0x00000000 (AccessCheck calls=1, privilegeSetBuffer=256)'), { kind: 'denied', mask: '0x00000000' });
  assert.deepEqual(accessCheckOutcome('ACCESSCHECK C:\\d desired=0x00000002 allowed=True grantedMask=0x00000002 (AccessCheck calls=2, privilegeSetBuffer=512)'), { kind: 'allowed', mask: '0x00000002' });
  assert.equal(accessCheckOutcome('ACCESSCHECK C:\\d desired=0x00000002 ERR AccessCheck win32=122 after 3 call(s); buffer=1024 bytes, API asked for 2048 (ERROR_INSUFFICIENT_BUFFER, retry limit or size limit reached)').kind, 'api-error');
  assert.equal(accessCheckOutcome('ERROR accesscheck C:\\d: boom').kind, 'api-error');
  assert.equal(accessCheckOutcome('something else').kind, 'unparsed');
});

test('findings also name a deny entry whose trustee is a group of the token', () => {
  const report = aclFindings('O:LAD:(D;OICI;CCDCLCDT;;;BU)(A;OICI;FA;;;LA)', { userSid: LA_SID, localAdminSid: LA_SID, groups: parseWhoamiGroups(GROUPS_CSV) });
  assert.ok(report.some((l) => /deny entries naming a group of the token: #0 BU/.test(l)));
});
