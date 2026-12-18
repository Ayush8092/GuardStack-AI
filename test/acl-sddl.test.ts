import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aceList, aces, addedAces, addedDenyFor, daclFlags, daclSection, denyAces, explicitAcesFor, inheritanceProblems, inheritedAcesFor, isDeny, repairCommand, restoreBlockers, restoreFailureReport, restoreProblems } from './acl-sddl.js';

// The SDDL comparison rules that test/cache-state-dir-windows-acl.test.ts relies on, run on every platform against SYNTHETIC SDDL strings written in the format
// the .NET security APIs return. This checks how the comparison reads and judges SDDL text. It does not show what Windows or icacls.exe does to a real directory:
// that is only observed by the Windows-only test, which has not been run in its current form on Windows.

const USER = 'S-1-5-21-1111-2222-3333-1001';
const HEAD = `O:${USER}G:S-1-5-21-1111-2222-3333-513`;
const INHERITED = ['(A;OICIID;FA;;;SY)', '(A;OICIID;FA;;;BA)', `(A;OICIID;FA;;;${USER})`];
const sddl = (flags: string, ...entries: string[]): string => `${HEAD}D:${flags}${entries.join('')}`;
const DENY_USER = `(D;OICI;CCDCLCSWRPWPSDRC;;;${USER})`;
const EXPLICIT_SY = '(A;OICI;FA;;;SY)';
const EXPLICIT_BA = '(A;OICI;FA;;;BA)';

test('the DACL is read as its ordered entries and its control flags; a SACL after it is ignored', () => {
  const s = `${sddl('PAI', ...INHERITED)}S:AI(AU;SA;FA;;;WD)`;
  assert.deepEqual(aceList(s), INHERITED);
  assert.deepEqual(daclFlags(s), ['P', 'AI']);
  assert.deepEqual(daclFlags(sddl('', ...INHERITED)), []);
  assert.deepEqual(daclFlags(sddl('ARAI', ...INHERITED)), ['AR', 'AI']);
  assert.deepEqual(aceList('O:SYG:SY'), []);
  assert.deepEqual(aces(sddl('', '(A;;FA;;;SY)', '(A;;FA;;;BA)')), ['(A;;FA;;;BA)', '(A;;FA;;;SY)']);
});

test('deny entries are recognised by type: D, OD, XD and ZD, not A', () => {
  for (const type of ['D', 'OD', 'XD', 'ZD']) assert.equal(isDeny(`(${type};OICI;FA;;;SY)`), true, type);
  for (const type of ['A', 'OA', 'XA', 'ZA', 'AU']) assert.equal(isDeny(`(${type};OICI;FA;;;SY)`), false, type);
  assert.deepEqual(denyAces(sddl('', DENY_USER, ...INHERITED)), [DENY_USER]);
});

test('the multiset difference counts duplicates and ignores order', () => {
  assert.deepEqual(addedAces(['x', 'x', 'y'], ['x']), ['x', 'y']);
  assert.deepEqual(addedAces(['x'], ['x', 'x']), []);
  assert.deepEqual(addedAces(['b', 'a'], ['a', 'b']), []);
});

test('a restore that brings back the original entries, with only the AI flag added, is accepted', () => {
  assert.deepEqual(restoreProblems(sddl('', ...INHERITED), sddl('AI', ...INHERITED)), []);
  assert.deepEqual(restoreProblems(sddl('', ...INHERITED), sddl('', ...INHERITED)), []);
  // the allow entries do not depend on their order
  assert.deepEqual(restoreProblems(sddl('', ...INHERITED), sddl('AI', ...[...INHERITED].reverse())), []);
});

test('a deny entry that the restriction added and the restore left behind is rejected', () => {
  const original = sddl('', ...INHERITED);
  const left = sddl('AI', DENY_USER, ...INHERITED);
  const problems = restoreProblems(original, left);
  assert.ok(problems.some((p) => p.includes('a deny entry the original did not have remains') && p.includes(DENY_USER)), problems.join(' | '));
  assert.ok(problems.some((p) => p.startsWith('the entries differ')), problems.join(' | '));
});

test('a legitimate deny entry the original already had is accepted when it survives with the same order, and rejected when it is lost or moved', () => {
  const inheritedDeny = `(D;OICIID;DC;;;${USER})`;
  const original = sddl('', inheritedDeny, ...INHERITED);
  assert.deepEqual(restoreProblems(original, sddl('AI', inheritedDeny, ...INHERITED)), [], 'the deny entry is kept: this must not be reported as a new deny entry');
  const moved = restoreProblems(original, sddl('AI', ...INHERITED, inheritedDeny));
  assert.deepEqual(moved, ['the original has a deny entry, so the order of the entries must be unchanged too']);
  const lost = restoreProblems(original, sddl('AI', ...INHERITED));
  assert.ok(lost.some((p) => p.startsWith('a deny entry the original had is gone')), lost.join(' | '));
  // a SECOND deny entry on top of the original one is introduced, whatever the original had
  const doubled = restoreProblems(original, sddl('AI', DENY_USER, inheritedDeny, ...INHERITED));
  assert.ok(doubled.some((p) => p.startsWith('a deny entry the original did not have remains')), doubled.join(' | '));
});

test('a changed or lost control flag is rejected; only AI may appear', () => {
  const original = sddl('', ...INHERITED);
  assert.ok(restoreProblems(original, sddl('PAI', ...INHERITED)).some((p) => p.startsWith('the protected-DACL flag changed')));
  assert.ok(restoreProblems(original, sddl('ARAI', ...INHERITED)).some((p) => p.startsWith('control flag added (only AI may be): AR')));
  assert.ok(restoreProblems(sddl('PAI', ...INHERITED), sddl('AI', ...INHERITED)).some((p) => p.startsWith('the protected-DACL flag changed')));
  assert.ok(restoreProblems(sddl('AR', ...INHERITED), sddl('AI', ...INHERITED)).some((p) => p.startsWith('control flag lost: AR')));
  assert.deepEqual(restoreProblems(sddl('AI', ...INHERITED), sddl('AI', ...INHERITED)), []);
});

test('a restore that lost an original entry or left an extra allow entry is rejected', () => {
  const original = sddl('', ...INHERITED);
  assert.ok(restoreProblems(original, sddl('AI', INHERITED[0] as string, INHERITED[2] as string)).some((p) => p.startsWith('the entries differ') && p.includes('lost: (A;OICIID;FA;;;BA)')));
  assert.ok(restoreProblems(original, sddl('AI', ...INHERITED, EXPLICIT_SY)).some((p) => p.startsWith('the entries differ') && p.includes(`added: ${EXPLICIT_SY}`)));
});

test('the deny entry the restriction adds is found even when the original already has a deny entry for someone else (the check is not vacuous)', () => {
  const other = '(D;OICIID;DC;;;S-1-5-21-1111-2222-3333-2002)';
  const original = sddl('', other, ...INHERITED);
  const restricted = sddl('AI', DENY_USER, other, ...INHERITED, EXPLICIT_SY, EXPLICIT_BA);
  assert.deepEqual(addedDenyFor(original, restricted, USER), [DENY_USER]);
  // the restriction did not take effect: nothing new for this user, although a deny entry exists
  assert.deepEqual(addedDenyFor(original, sddl('AI', other, ...INHERITED), USER), []);
  // a deny entry for the user that was already there is not "added"
  assert.deepEqual(addedDenyFor(sddl('', DENY_USER), sddl('AI', DENY_USER), USER), []);
});

test('entries set directly on the directory are told apart from inherited ones, and SYSTEM and Administrators are found by their two-letter names', () => {
  const s = sddl('AI', DENY_USER, EXPLICIT_SY, EXPLICIT_BA, ...INHERITED);
  assert.deepEqual(explicitAcesFor(s, [USER], 'deny'), [DENY_USER]);
  assert.deepEqual(explicitAcesFor(s, ['S-1-5-18', 'S-1-5-32-544']), [EXPLICIT_SY, EXPLICIT_BA]);
  assert.deepEqual(explicitAcesFor(sddl('', ...INHERITED), [USER], 'deny'), []);
  assert.deepEqual(explicitAcesFor(sddl('', ...INHERITED), ['S-1-5-18', 'S-1-5-32-544']), [], 'inherited entries (flag ID) are not direct entries');
  assert.deepEqual(explicitAcesFor(sddl('', `(A;OICI;FA;;;${USER})`), [USER], 'deny'), [], 'an allow entry is not a deny entry');
});

// ---- empty DACLs, SACL sections, protection, deny entries and the AI normalization -------------------------------------------------------------------------

const SACL = 'S:AI(AU;SA;FA;;;WD)(AU;FA;FA;;;BA)';

test('an EMPTY DACL has no entries and its flags are read from the DACL only, never from the SACL that follows it', () => {
  for (const [flags, expected] of [['', []], ['P', ['P']], ['AI', ['AI']], ['PAI', ['P', 'AI']], ['ARAI', ['AR', 'AI']]] as const) {
    const s = `${sddl(flags)}${SACL}`;
    assert.deepEqual(aceList(s), [], `entries of an empty DACL "D:${flags}" followed by a SACL`);
    assert.deepEqual(daclFlags(s), expected, `flags of "D:${flags}" followed by a SACL (the SACL's own AI must not be counted)`);
    assert.equal(daclSection(s), flags);
  }
  // the SACL's flags would be wrongly read as DACL flags by a parser that only looks for the first '(' after "D:"
  assert.deepEqual(daclFlags(`${sddl('')}S:PAI(AU;SA;FA;;;WD)`), [], 'a SACL with P and AI does not make an empty, unprotected DACL protected');
  assert.deepEqual(daclFlags(sddl('NO_ACCESS_CONTROL')), ['NO_ACCESS_CONTROL']);
  assert.deepEqual(aceList(sddl('NO_ACCESS_CONTROL')), []);
});

test('a SACL after a DACL with entries is not read as part of the DACL, and a SACL entry is never counted as a DACL entry', () => {
  const s = `${sddl('PAI', ...INHERITED)}${SACL}`;
  assert.deepEqual(aceList(s), INHERITED);
  assert.deepEqual(daclFlags(s), ['P', 'AI']);
  assert.deepEqual(denyAces(s), []);
  // an audit entry whose text looks like a deny entry (type D) is still a SACL entry
  const odd = `${sddl('AI', ...INHERITED)}S:AI(D;;FA;;;WD)`;
  assert.deepEqual(aceList(odd), INHERITED);
  assert.deepEqual(denyAces(odd), []);
  // the sections may come in another order: the DACL still ends where the next section starts
  const reordered = `S:AI(AU;SA;FA;;;WD)${HEAD}D:P${INHERITED[0]}`;
  assert.deepEqual(aceList(reordered), [INHERITED[0]]);
  assert.deepEqual(daclFlags(reordered), ['P']);
  assert.equal(daclSection(`${HEAD}`), null, 'no DACL section at all');
  assert.deepEqual(daclFlags(HEAD), []);
});

test('a conditional entry with parentheses inside its expression is one entry', () => {
  const conditional = '(XA;;FA;;;WD;(@User.Title == "VP (acting)"))';
  const s = `${sddl('AI', conditional, ...INHERITED)}${SACL}`;
  assert.deepEqual(aceList(s), [conditional, ...INHERITED]);
});

test('protected DACLs: protection is read from the DACL flags and a change of it is a problem in both directions', () => {
  assert.deepEqual(daclFlags(sddl('PAI', ...INHERITED)), ['P', 'AI']);
  assert.deepEqual(restoreProblems(sddl('P', ...INHERITED), sddl('PAI', ...INHERITED)), [], 'a protected directory stays protected; AI may appear');
  assert.ok(restoreProblems(sddl('P', ...INHERITED), sddl('AI', ...INHERITED)).some((p) => p.startsWith('the protected-DACL flag changed')));
  assert.ok(restoreProblems(sddl('', ...INHERITED), sddl('PAI', ...INHERITED)).some((p) => p.startsWith('the protected-DACL flag changed')));
});

test('AI normalization: "D:" becoming "D:AI" is accepted only when the entries and the protection are unchanged, for empty, protected and unprotected DACLs', () => {
  assert.deepEqual(restoreProblems(sddl(''), sddl('AI')), [], 'empty DACL');
  assert.deepEqual(restoreProblems(sddl('', ...INHERITED), sddl('AI', ...INHERITED)), [], 'inherited entries');
  assert.deepEqual(restoreProblems(sddl('P', ...INHERITED), sddl('PAI', ...INHERITED)), [], 'protected');
  assert.deepEqual(restoreProblems(sddl('', `(D;OICIID;DC;;;${USER})`, ...INHERITED), sddl('AI', `(D;OICIID;DC;;;${USER})`, ...INHERITED)), [], 'with a legitimate original deny entry');
  // AI together with any other change is still a problem: the normalization excuses nothing but the flag
  assert.ok(restoreProblems(sddl('', ...INHERITED), sddl('AI', ...INHERITED, EXPLICIT_SY)).length > 0, 'AI plus an extra entry');
  assert.ok(restoreProblems(sddl('', ...INHERITED), sddl('PAI', ...INHERITED)).length > 0, 'AI plus protection');
  assert.ok(restoreProblems(sddl('', ...INHERITED), sddl('AI', DENY_USER, ...INHERITED)).length > 0, 'AI plus a new deny entry');
  // and the reverse is not an allowed normalization: an original AI is not dropped
  assert.ok(restoreProblems(sddl('AI', ...INHERITED), sddl('', ...INHERITED)).some((p) => p.startsWith('control flag lost: AI')));
  // a SACL after the DACL does not change any of this
  assert.deepEqual(restoreProblems(`${sddl('', ...INHERITED)}${SACL}`, `${sddl('AI', ...INHERITED)}${SACL}`), []);
  assert.deepEqual(restoreProblems(sddl(''), `${sddl('AI')}${SACL}`), [], 'empty DACL, restored one followed by a SACL: the SACL is no entry and no flag');
});

test('deny entries: types, new versus original, and a deny entry inside a SACL section is not one', () => {
  const original = sddl('', ...INHERITED);
  assert.deepEqual(denyAces(`${sddl('AI', DENY_USER, ...INHERITED)}${SACL}`), [DENY_USER]);
  assert.ok(restoreProblems(original, sddl('AI', DENY_USER, ...INHERITED)).some((p) => p.includes('a deny entry the original did not have remains')));
  assert.deepEqual(addedDenyFor(original, `${sddl('AI', DENY_USER, ...INHERITED)}${SACL}`, USER), [DENY_USER]);
  assert.deepEqual(addedDenyFor(original, `${sddl('AI', ...INHERITED)}S:AI(D;;FA;;;${USER})`, USER), [], 'a SACL entry of deny type is not a deny entry of the DACL');
});

test('inheritanceProblems: a child must have the same entries and the same protection as its untouched counterpart', () => {
  const untouched = sddl('', ...INHERITED);
  assert.deepEqual(inheritanceProblems(untouched, untouched), []);
  assert.deepEqual(inheritanceProblems(untouched, sddl('AI', ...[...INHERITED].reverse())), [], 'order of allow entries and the AI marker do not matter');
  assert.ok(inheritanceProblems(untouched, sddl('', INHERITED[0] as string)).some((p) => p.startsWith('the entries differ') && p.includes('missing:')));
  assert.ok(inheritanceProblems(untouched, sddl('', ...INHERITED, EXPLICIT_SY)).some((p) => p.includes(`extra: ${EXPLICIT_SY}`)));
  const protectedChild = inheritanceProblems(untouched, sddl('P', ...INHERITED));
  assert.deepEqual(protectedChild, ['the DACL protection differs (untouched not protected, this one protected)'], 'same entries, but the child no longer inherits');
  assert.deepEqual(inheritanceProblems(sddl('P', ...INHERITED), untouched), ['the DACL protection differs (untouched protected, this one not protected)']);
  assert.deepEqual(inheritanceProblems(`${untouched}${SACL}`, `${sddl('AI', ...INHERITED)}${SACL}`), []);
});

test('inherited entries are found by trustee (S-1-5-4 is written IU) and only when the inherited flag is present', () => {
  const inherited = '(A;OICIID;0x1200a9;;;IU)';
  const direct = '(A;OICI;0x1200a9;;;IU)';
  assert.deepEqual(inheritedAcesFor(`${sddl('AI', inherited, direct, ...INHERITED)}${SACL}`, ['S-1-5-4']), [inherited]);
  assert.deepEqual(inheritedAcesFor(sddl('AI', direct, ...INHERITED), ['S-1-5-4']), []);
  assert.deepEqual(inheritedAcesFor(sddl('AI', '(A;OICIID;0x1200a9;;;S-1-5-4)'), ['S-1-5-4']), ['(A;OICIID;0x1200a9;;;S-1-5-4)'], 'the SID spelled out is the same trustee');
  assert.deepEqual(inheritedAcesFor(`${sddl('AI')}S:AI(AU;SAID;FA;;;IU)`, ['S-1-5-4']), [], 'a SACL entry is not a DACL entry');
});

test('the repair command names the deny removal, BOTH grant removals and the explicit allow entry of the current user, and the failure report carries it together with the earlier failure', () => {
  const dir = 'C:\\Users\\x\\AppData\\Local\\Temp\\guardian-acl-fallback-1\\workspace\\.guardian';
  const command = repairCommand(dir, USER);
  assert.equal(command, `icacls "${dir}" /remove:d *${USER} /remove:g *S-1-5-18 /remove:g *S-1-5-32-544 /remove:g *${USER}`);
  const report = restoreFailureReport(dir, USER, 'attempt 3: icacls.exe failed', 'AssertionError: the restored ACL differs');
  for (const part of [`COULD NOT RESTORE the ACL of ${dir}`, 'attempt 3: icacls.exe failed', '/remove:d', '/remove:g *S-1-5-18', '/remove:g *S-1-5-32-544', 'the test had already failed with: AssertionError: the restored ACL differs']) {
    assert.ok(report.includes(part), `${part} is missing from: ${report}`);
  }
  assert.equal(report.split('/remove:g').length - 1, 3, 'the SYSTEM and Administrators grants and the explicit allow entry of the current user');
  assert.equal(restoreFailureReport(dir, USER, 'why').includes('had already failed'), false, 'no earlier failure, none reported');
});

// ---- The built-in Administrator account (GitHub Actions on Windows) --------------------------------------------------------------------------------------
// That account is S-1-5-21-<machine>-500 and SDDL writes it as LA. The original DACL of a new directory already holds an INHERITED full-control entry for it. icacls
// /deny then writes an EXPLICIT copy of that entry with the denied rights removed ((A;OICI;0x1f01b8;;;LA)), which /remove:d leaves behind.

const ADMIN = 'S-1-5-21-1111-2222-3333-500';
const GUEST = 'S-1-5-21-1111-2222-3333-501';
const ADMIN_HEAD = `O:BAG:S-1-5-21-1111-2222-3333-513`;
const adminSddl = (flags: string, ...entries: string[]): string => `${ADMIN_HEAD}D:${flags}${entries.join('')}`;
const RUNNER_INHERITED = ['(A;OICIID;FA;;;SY)', '(A;OICIID;FA;;;BA)', '(A;OICIID;FA;;;LA)', '(A;OICIID;0x1200a9;;;BU)'];
const DENY_LA = '(D;OICI;0x47;;;LA)';
const REDUCED_LA = '(A;OICI;0x1f01b8;;;LA)';

test('the built-in Administrator account is found under its SDDL alias LA, the guest account under LG, other accounts only by their SID', () => {
  const s = adminSddl('AI', DENY_LA, REDUCED_LA, ...RUNNER_INHERITED);
  assert.deepEqual(explicitAcesFor(s, [ADMIN], 'deny'), [DENY_LA]);
  assert.deepEqual(explicitAcesFor(s, [ADMIN], 'allow'), [REDUCED_LA]);
  assert.deepEqual(inheritedAcesFor(s, [ADMIN]), ['(A;OICIID;FA;;;LA)']);
  assert.deepEqual(explicitAcesFor(adminSddl('AI', '(D;OICI;0x47;;;LG)'), [GUEST], 'deny'), ['(D;OICI;0x47;;;LG)']);
  assert.deepEqual(explicitAcesFor(s, ['S-1-5-21-1111-2222-3333-1001']), [], 'an ordinary account is not the Administrator account');
  assert.deepEqual(explicitAcesFor(adminSddl('AI', `(D;OICI;0x47;;;${ADMIN})`), [ADMIN], 'deny'), [`(D;OICI;0x47;;;${ADMIN})`], 'the spelled-out SID still matches');
  assert.deepEqual(explicitAcesFor(s, ['S-1-5-32-544']), [], 'BA is the Administrators group, not the Administrator account');
});

test('the deny entry of the Administrator account is recognised as added by the restriction, and a deny entry that was already there is not', () => {
  const original = adminSddl('AI', ...RUNNER_INHERITED);
  const restricted = adminSddl('AI', DENY_LA, '(A;OICI;FA;;;SY)', '(A;OICI;FA;;;BA)', REDUCED_LA, ...RUNNER_INHERITED);
  assert.deepEqual(addedDenyFor(original, restricted, ADMIN), [DENY_LA]);
  const inheritedDeny = '(D;OICIID;0x40;;;LA)';
  assert.deepEqual(addedDenyFor(adminSddl('AI', inheritedDeny, ...RUNNER_INHERITED), adminSddl('AI', DENY_LA, inheritedDeny, ...RUNNER_INHERITED), ADMIN), [DENY_LA], 'only the new one');
  assert.deepEqual(addedDenyFor(adminSddl('AI', inheritedDeny, ...RUNNER_INHERITED), adminSddl('AI', inheritedDeny, ...RUNNER_INHERITED), ADMIN), [], 'nothing added: no deny entry is claimed to be new');
});

test('the explicit allow entry that icacls leaves for the Administrator account is a restore problem, and the original inherited entries are what a correct restore must leave', () => {
  const original = adminSddl('', ...RUNNER_INHERITED);
  const leftBehind = adminSddl('AI', REDUCED_LA, ...RUNNER_INHERITED);
  const problems = restoreProblems(original, leftBehind);
  assert.ok(problems.some((p) => p.startsWith('the entries differ') && p.includes(`added: ${REDUCED_LA}`)), problems.join(' | '));
  assert.deepEqual(restoreProblems(original, adminSddl('AI', ...RUNNER_INHERITED)), [], 'the original inherited entries, including the inherited one for LA, are what must remain');
});

test('restoreBlockers lists the entries restore() would destroy: explicit entries of the current user (either type) and of SYSTEM and Administrators, never inherited ones', () => {
  assert.deepEqual(restoreBlockers(adminSddl('', ...RUNNER_INHERITED), ADMIN), [], 'a runner directory: only inherited entries, including one for the current user');
  assert.deepEqual(restoreBlockers(sddl('', ...INHERITED), USER), []);
  assert.deepEqual(restoreBlockers(adminSddl('AI', REDUCED_LA, ...RUNNER_INHERITED), ADMIN), [REDUCED_LA], 'an explicit allow entry of the user');
  assert.deepEqual(restoreBlockers(adminSddl('AI', DENY_LA, ...RUNNER_INHERITED), ADMIN), [DENY_LA], 'an explicit deny entry of the user');
  assert.deepEqual(restoreBlockers(sddl('', EXPLICIT_SY, EXPLICIT_BA, ...INHERITED), USER), [EXPLICIT_SY, EXPLICIT_BA]);
  assert.deepEqual(restoreBlockers(sddl('', `(A;OICI;FA;;;${USER})`, ...INHERITED), USER), [`(A;OICI;FA;;;${USER})`]);
  assert.deepEqual(restoreBlockers(`${sddl('', ...INHERITED)}S:AI(AU;SA;FA;;;SY)`, USER), [], 'a SACL entry is not a DACL entry');
});
