import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error the script is plain JavaScript without declarations
import { EXPECTED_JOBS, MAX_PAGES, PAGE_SIZE, candidateRuns, createGet, fetchAllPages, jobFingerprint, jobProblems, listRunJobs, listWorkflowRuns, runFingerprint, stepsProblem, verifyCi, workflowFilePath } from '../scripts/assert-ci-success.mjs';

// The release gate that requires a successful CI matrix for the exact tagged commit, tested on sample API data. Nothing here calls GitHub,
// so it shows the decision logic and the workflow wiring are right, not that the real API answers the way the samples do.

type Job = { name: string; status?: string; conclusion: string | null; steps?: { name: string; conclusion: string | null }[] };
const SHA = 'a'.repeat(40);
const jobs = (): Job[] =>
  (EXPECTED_JOBS as string[]).map((name) => ({ name, status: 'completed', conclusion: 'success', steps: name.includes('windows') ? [{ name: 'Windows evidence (process tree, ACLs) must run, not skip', conclusion: 'success' }] : [] }));
const run = (over: Record<string, unknown> = {}) => ({ id: 10, head_sha: SHA, path: '.github/workflows/ci.yml', event: 'push', status: 'completed', conclusion: 'success', ...over });

test('six matrix jobs are expected: three operating systems times Node 22 and 24', () => {
  assert.equal((EXPECTED_JOBS as string[]).length, 6);
  assert.ok((EXPECTED_JOBS as string[]).includes('test (windows-latest, 24)'));
});

test('a successful run with all six jobs and the Windows evidence step is accepted', async () => {
  const r = await verifyCi(SHA, [run()], async () => jobs());
  assert.deepEqual(r, { ok: true, runId: 10, problems: [] });
});

test('no run for the exact commit, or only runs of other commits, is refused', async () => {
  assert.equal((await verifyCi(SHA, [], async () => jobs())).ok, false);
  assert.equal((await verifyCi(SHA, [run({ head_sha: 'b'.repeat(40) })], async () => jobs())).ok, false);
});

test('pull_request runs, other workflows, in-progress and failed runs are not evidence', async () => {
  for (const bad of [run({ event: 'pull_request' }), run({ path: '.github/workflows/codeql.yml' }), run({ status: 'in_progress', conclusion: null }), run({ conclusion: 'failure' }), run({ conclusion: 'cancelled' })]) {
    assert.equal((await verifyCi(SHA, [bad], async () => jobs())).ok, false, JSON.stringify(bad));
  }
  assert.equal((candidateRuns([run({ event: 'pull_request' }), run({ event: 'workflow_dispatch', id: 11 })], SHA) as unknown[]).length, 1);
});

test('one failed, skipped, cancelled, missing or duplicated matrix job refuses publishing', async () => {
  for (const conclusion of ['failure', 'skipped', 'cancelled', null]) {
    const list = jobs();
    (list[3] as Job).conclusion = conclusion;
    assert.equal((await verifyCi(SHA, [run()], async () => list)).ok, false, String(conclusion));
  }
  assert.equal((await verifyCi(SHA, [run()], async () => jobs().slice(1))).ok, false);
  assert.equal((await verifyCi(SHA, [run()], async () => [...jobs(), ...jobs().slice(0, 1)])).ok, false);
  assert.ok((jobProblems(jobs().slice(1)) as string[])[0]?.startsWith('job did not run:'));
});

test('a Windows job whose evidence step is missing, skipped or failed refuses publishing even though the job succeeded', async () => {
  for (const steps of [[], [{ name: 'Windows evidence (process tree, ACLs) must run, not skip', conclusion: 'skipped' }], [{ name: 'Windows evidence (process tree, ACLs) must run, not skip', conclusion: 'failure' }]]) {
    const list = jobs().map((j) => (j.name.includes('windows') ? { ...j, steps } : j));
    assert.equal((await verifyCi(SHA, [run()], async () => list)).ok, false, JSON.stringify(steps));
  }
});

test('an unexpected extra job means the matrix changed and the gate must be updated', () => {
  assert.ok((jobProblems([...jobs(), { name: 'test (ubuntu-latest, 26)', conclusion: 'success' }]) as string[]).some((p) => p.startsWith('unexpected job')));
});

test('a newer workflow run (different run id) that succeeded is accepted even when an older run of the same commit failed', async () => {
  const r = await verifyCi(SHA, [run({ id: 5, conclusion: 'failure' }), run({ id: 9 })], async () => jobs());
  assert.equal(r.ok, true);
  assert.equal(r.runId, 9);
});

// A GitHub "Re-run" keeps the same run id and raises run_attempt; the run object then describes the latest attempt.
test('a re-run of the same run id (run_attempt 2) whose latest attempt succeeded is accepted, and its jobs are read for that run id', async () => {
  const requested: number[] = [];
  const rerun = run({ id: 42, run_attempt: 2, path: '.github/workflows/ci.yml@refs/heads/main' });
  const r = await verifyCi(SHA, [rerun], async (id: number) => {
    requested.push(id);
    return jobs();
  });
  assert.deepEqual(r, { ok: true, runId: 42, problems: [] });
  assert.deepEqual(requested, [42]);
});

test('a re-run of the same run id (run_attempt 2) that is still unfinished is refused, and no jobs are read', async () => {
  const requested: number[] = [];
  const rerun = run({ id: 42, run_attempt: 2, status: 'in_progress', conclusion: null });
  const r = await verifyCi(SHA, [rerun], async (id: number) => {
    requested.push(id);
    return jobs();
  });
  assert.equal(r.ok, false);
  assert.equal(r.runId, null);
  assert.ok((r.problems as string[]).some((p) => p.includes('run 42 has not completed')));
  assert.deepEqual(requested, []);
});

test('GitHub path format: the file path may carry an @ref suffix and is accepted', async () => {
  for (const path of ['.github/workflows/ci.yml@main', '.github/workflows/ci.yml@refs/heads/main', '.github/workflows/ci.yml@refs/tags/v0.3.1', '.github/workflows/ci.yml']) {
    const r = await verifyCi(SHA, [run({ path })], async () => jobs());
    assert.equal(r.ok, true, path);
  }
  assert.equal(workflowFilePath('.github/workflows/ci.yml@refs/heads/main'), '.github/workflows/ci.yml');
  assert.equal((candidateRuns([run({ path: '.github/workflows/ci.yml@main', event: 'workflow_dispatch' })], SHA) as unknown[]).length, 1);
});

test('a different workflow path is refused with or without an @ref suffix', async () => {
  for (const path of [
    '.github/workflows/codeql.yml@main',
    '.github/workflows/codeql.yml@refs/heads/main',
    '.github/workflows/ci.yml.bak@main',
    '.github/workflows/xci.yml@main',
    'other/.github/workflows/ci.yml@main',
    'ci.yml@main',
    '.github/workflows/ci.yml@',
    '@main',
    ''
  ]) {
    assert.equal((await verifyCi(SHA, [run({ path })], async () => jobs())).ok, false, path);
    assert.equal((candidateRuns([run({ path })], SHA) as unknown[]).length, 0, path);
  }
  assert.equal((candidateRuns([run({ path: undefined }), run({ path: 7 })], SHA) as unknown[]).length, 0);
});

test('an @ref suffix does not relax the commit, event or conclusion checks', async () => {
  const path = '.github/workflows/ci.yml@refs/heads/main';
  for (const bad of [run({ path, head_sha: 'b'.repeat(40) }), run({ path, event: 'pull_request' }), run({ path, conclusion: 'failure' }), run({ path, status: 'in_progress', conclusion: null })]) {
    assert.equal((await verifyCi(SHA, [bad], async () => jobs())).ok, false, JSON.stringify(bad));
  }
  const list = jobs();
  (list[0] as Job).conclusion = 'failure';
  assert.equal((await verifyCi(SHA, [run({ path })], async () => list)).ok, false);
});

// Policy: the newest eligible run decides (not "any success is enough").
test('policy: an older successful run followed by a newer failed run is refused', async () => {
  const path = '.github/workflows/ci.yml@refs/heads/main';
  const r = await verifyCi(SHA, [run({ id: 5, path }), run({ id: 9, path, conclusion: 'failure' })], async () => jobs());
  assert.equal(r.ok, false);
  assert.equal(r.runId, null);
  assert.ok((r.problems as string[]).some((p) => p.includes('run 9 concluded failure')));
});

test('policy: a newer run that is cancelled or unfinished also overrides an older success', async () => {
  for (const newer of [run({ id: 9, conclusion: 'cancelled' }), run({ id: 9, status: 'in_progress', conclusion: null })]) {
    assert.equal((await verifyCi(SHA, [run({ id: 5 }), newer], async () => jobs())).ok, false, JSON.stringify(newer));
  }
});

test('policy: a newer run that cannot count (pull_request, another workflow, another commit) does not override an older success', async () => {
  const others = [run({ id: 9, event: 'pull_request', conclusion: 'failure' }), run({ id: 10, path: '.github/workflows/codeql.yml@main', conclusion: 'failure' }), run({ id: 11, head_sha: 'b'.repeat(40), conclusion: 'failure' })];
  const r = await verifyCi(SHA, [run({ id: 5 }), ...others], async () => jobs());
  assert.equal(r.ok, true);
  assert.equal(r.runId, 5);
});

test('policy: the order of the API answer does not matter, only the run id', async () => {
  assert.equal((await verifyCi(SHA, [run({ id: 9, conclusion: 'failure' }), run({ id: 5 })], async () => jobs())).ok, false);
  assert.equal((await verifyCi(SHA, [run({ id: 9 }), run({ id: 5, conclusion: 'failure' })], async () => jobs())).ok, true);
});

// ---- the workflow file ----------------------------------------------------------------------------------------------------------------
const publish = fs.readFileSync('.github/workflows/publish.yml', 'utf8');

test('publish.yml: publishing needs the verify-ci job, which runs the gate with a read-only actions token', () => {
  assert.match(publish, /verify-ci:/);
  assert.match(publish, /publish:\s*\n\s+needs:\s*verify-ci/);
  const verify = publish.slice(publish.indexOf('verify-ci:'), publish.indexOf('\n  publish:'));
  assert.match(verify, /actions:\s*read/);
  assert.match(verify, /node scripts\/assert-ci-success\.mjs/);
  assert.doesNotMatch(verify, /id-token:\s*write/);
  assert.doesNotMatch(verify, /npm publish/);
});

test('publish.yml: only the publish job can mint the OIDC token, nothing continues on error, and npm trusted-publishing settings are untouched', () => {
  assert.doesNotMatch(publish.slice(0, publish.indexOf('jobs:')), /id-token/);
  assert.match(publish.slice(publish.indexOf('\n  publish:')), /id-token:\s*write/);
  assert.doesNotMatch(publish, /continue-on-error/);
  assert.match(publish, /npm publish --provenance --access public/);
  assert.match(publish, /git merge-base --is-ancestor/);
  assert.doesNotMatch(publish, /^\s+environment:/m, 'the environment is documented, not enabled, until the npm trusted-publisher entry is confirmed compatible');
});

// ---- Pagination: both list endpoints are read to the end, and an incomplete read refuses publication. ----

const REPO = 'owner/repo';
type Page = Record<string, unknown>;
// A fake GitHub list endpoint: `pages` answers page N (1-based) with pages[N-1]; a page past the end answers an empty list. Records the paths asked.
function pagedApi(key: string, pages: unknown[][], over: (page: number) => Page = () => ({})) {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    const page = Number(new URL(`https://x${path}`).searchParams.get('page'));
    return { [key]: pages[page - 1] ?? [], ...over(page) };
  };
  return { get, paths };
}
const chunk = <T>(items: T[], size = PAGE_SIZE): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};
// Runs of other commits (noise the filter must drop), ids 1..n.
const noiseRuns = (n: number, firstId = 1) => Array.from({ length: n }, (_, i) => run({ id: firstId + i, head_sha: 'c'.repeat(40) }));
// Filler jobs that are not part of the matrix.
const extraJobs = (n: number, firstId = 1000) => Array.from({ length: n }, (_, i) => ({ id: firstId + i, name: `extra job ${i}`, status: 'completed', conclusion: 'success', steps: [] }));
const withIds = (list: Job[]) => list.map((j, i) => ({ ...j, id: 500 + i }));

test('pagination: the page size stays 100 and the requests ask for it, page by page', async () => {
  assert.equal(PAGE_SIZE, 100);
  const { get, paths } = pagedApi('workflow_runs', chunk(noiseRuns(250)));
  await listWorkflowRuns(get, REPO, SHA);
  assert.equal(paths.length, 6, '100 + 100 + 50: the short page ends the read, then pages 1 to 3 are read again to check consistency');
  assert.ok(paths[0].startsWith(`/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${SHA}&per_page=100&page=1`));
  assert.ok(paths[2].endsWith('&page=3'));
  assert.ok(paths[3].endsWith('&page=1'), 'the last request is the consistency re-read of page 1');
  const jobsApi = pagedApi('jobs', [[]]);
  await listRunJobs(jobsApi.get, REPO, 77);
  assert.equal(jobsApi.paths[0], `/repos/${REPO}/actions/runs/77/jobs?filter=latest&per_page=100&page=1`);
});

test('pagination: more than 100 workflow runs across several pages are all read', async () => {
  const all = noiseRuns(230);
  const { get } = pagedApi('workflow_runs', chunk(all), () => ({ total_count: 230 }));
  const runs = await listWorkflowRuns(get, REPO, SHA);
  assert.equal(runs.length, 230);
  assert.deepEqual(runs.map((r: { id: number }) => r.id), all.map((r) => r.id));
});

test('pagination: the newest eligible run on a LATER page is the one that decides (a success on page 1 does not)', async () => {
  const older = run({ id: 5, conclusion: 'success' });
  const newest = run({ id: 100000, conclusion: 'failure' });
  const filler = noiseRuns(100, 200); // page 1 is full of other commits' runs plus the old success
  const pages = chunk([older, ...filler.slice(1), ...noiseRuns(100, 400), newest]);
  assert.ok(pages.length >= 3);
  const { get } = pagedApi('workflow_runs', pages);
  const runs = await listWorkflowRuns(get, REPO, SHA);
  const r = await verifyCi(SHA, runs, async () => jobs());
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /run 100000 concluded failure/);
});

test('pagination: a newest run that succeeds on a later page overrides an older failure on page 1', async () => {
  const pages = chunk([run({ id: 5, conclusion: 'failure' }), ...noiseRuns(150, 200), run({ id: 9000, conclusion: 'success' })]);
  const { get } = pagedApi('workflow_runs', pages);
  const seen: number[] = [];
  const r = await verifyCi(SHA, await listWorkflowRuns(get, REPO, SHA), async (id: number) => (seen.push(id), jobs()));
  assert.deepEqual(r, { ok: true, runId: 9000, problems: [] });
  assert.deepEqual(seen, [9000]);
});

test('pagination: pull_request, other-workflow and other-commit runs on later pages are still filtered out', async () => {
  const pages = chunk([run({ id: 5 }), ...noiseRuns(120, 200), run({ id: 9001, event: 'pull_request', conclusion: 'failure' }), run({ id: 9002, path: '.github/workflows/other.yml', conclusion: 'failure' })]);
  const { get } = pagedApi('workflow_runs', pages);
  const r = await verifyCi(SHA, await listWorkflowRuns(get, REPO, SHA), async () => jobs());
  assert.deepEqual(r, { ok: true, runId: 5, problems: [] });
});

test('pagination: more than 100 jobs where unexpected jobs sit on later pages is refused', async () => {
  const six = withIds(jobs());
  const pages = chunk([...six, ...extraJobs(104)]); // 110 jobs: 100 on page 1, 10 on page 2
  assert.equal(pages.length, 2);
  const { get } = pagedApi('jobs', pages, () => ({ total_count: 110 }));
  const list = await listRunJobs(get, REPO, 10);
  assert.equal(list.length, 110);
  const problems = jobProblems(list) as string[];
  assert.equal(problems.length, 104);
  assert.ok(problems.every((p) => p.startsWith('unexpected job')));
  const r = await verifyCi(SHA, [run()], async (id: number) => listRunJobs(get, REPO, id));
  assert.equal(r.ok, false);
});

test('pagination: a matrix job that only appears on page 2 is found, and one missing from every page is refused', async () => {
  const six = withIds(jobs());
  const late = [...extraJobs(100 - 5), ...six.slice(0, 5)]; // page 1: 95 extras + 5 matrix jobs; page 2: the sixth
  const found = pagedApi('jobs', [[...late], [six[5]]]);
  const withAll = await listRunJobs(found.get, REPO, 10);
  const problems = jobProblems(withAll) as string[];
  assert.equal(problems.filter((p) => p.startsWith('unexpected job')).length, 95);
  assert.ok(!problems.some((p) => p.startsWith('job did not run')), 'the job on page 2 counts');
  const missing = pagedApi('jobs', [[...extraJobs(95), ...six.slice(0, 5)], []]);
  assert.ok((jobProblems(await listRunJobs(missing.get, REPO, 10)) as string[]).includes(`job did not run: ${EXPECTED_JOBS[5]}`));
});

test('pagination: duplicate, failed, cancelled and unfinished jobs found on a later page still refuse publishing', async () => {
  const six = withIds(jobs());
  const filler = extraJobs(100);
  const dup = { ...six[0], id: 9999 }; // same name, different id: a real duplicate
  const later = pagedApi('jobs', [filler, [...six, dup]]);
  assert.match((jobProblems(await listRunJobs(later.get, REPO, 10)) as string[]).join('\n'), /appears more than once: test \(ubuntu-latest, 22\)/);
  const cancelled = withIds(jobs()).map((j) => (j.name === EXPECTED_JOBS[2] ? { ...j, conclusion: 'cancelled' } : j));
  const c = pagedApi('jobs', [filler, cancelled]);
  assert.match((jobProblems(await listRunJobs(c.get, REPO, 10)) as string[]).join('\n'), /job cancelled: test \(macos-latest, 22\)/);
  const unfinished = withIds(jobs()).map((j) => (j.name === EXPECTED_JOBS[3] ? { ...j, status: 'in_progress', conclusion: null } : j));
  const u = pagedApi('jobs', [filler, unfinished]);
  assert.match((jobProblems(await listRunJobs(u.get, REPO, 10)) as string[]).join('\n'), /job in_progress: test \(macos-latest, 24\)/);
});

test('pagination: the Windows evidence step is still required on both Windows jobs when they arrive on a later page', async () => {
  const filler = extraJobs(100);
  for (const windowsName of [EXPECTED_JOBS[4], EXPECTED_JOBS[5]]) {
    const six = withIds(jobs()).map((j) => (j.name === windowsName ? { ...j, steps: [{ name: 'Windows evidence (process tree, ACLs) must run, not skip', conclusion: 'skipped' }] } : j));
    const { get } = pagedApi('jobs', [filler, six]);
    assert.match((jobProblems(await listRunJobs(get, REPO, 10)) as string[]).join('\n'), new RegExp(`the Windows evidence step skipped: ${windowsName.replace(/[()]/g, '\\$&')}`));
    const noStep = withIds(jobs()).map((j) => (j.name === windowsName ? { ...j, steps: [] } : j));
    const missing = pagedApi('jobs', [filler, noStep]);
    assert.match((jobProblems(await listRunJobs(missing.get, REPO, 10)) as string[]).join('\n'), /the Windows evidence step is missing/);
  }
});

test('pagination: an API error on a later page of the runs refuses (the read rejects, nothing is judged from page 1)', async () => {
  const get = async (path: string) => {
    if (path.endsWith('&page=2')) throw new Error(`GitHub API ${path} answered 502`);
    return { workflow_runs: [run({ id: 5 }), ...noiseRuns(99, 200)] };
  };
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), /answered 502/);
  await assert.rejects(() => verifyCi(SHA, [run()], async () => listRunJobs(async (path: string) => { const page = Number(path.slice(path.lastIndexOf('=') + 1)); if (page === 3) throw new Error('boom'); return { jobs: extraJobs(100, page * 1000) }; }, REPO, 10)), /boom/);
});

test('pagination: a non-2xx answer on any page makes the GET helper throw, with status and path', async () => {
  const answers = [new Response(JSON.stringify({ workflow_runs: noiseRuns(100) }), { status: 200 }), new Response('rate limited', { status: 403 })];
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer tok');
    return answers.shift() as Response;
  };
  const get = createGet('https://api.example', 'tok', fetchImpl);
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), /GitHub API \/repos\/owner\/repo\/actions\/workflows\/ci\.yml\/runs\?.*&page=2 answered 403/);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith('https://api.example/repos/'));
});

test('pagination: a body without the expected list, or with a non-array, is an error and not an empty result', async () => {
  await assert.rejects(() => fetchAllPages(async () => ({}), { key: 'jobs' }), /no "jobs" list/);
  await assert.rejects(() => fetchAllPages(async () => ({ jobs: null }), { key: 'jobs' }), /no "jobs" list/);
  await assert.rejects(() => fetchAllPages(async () => ({ jobs: 'x' }), { key: 'jobs' }), /no "jobs" list/);
  await assert.rejects(() => fetchAllPages(async () => null, { key: 'jobs' }), /no "jobs" list/);
  const secondPageBroken = async (page: number) => (page === 1 ? { jobs: extraJobs(100) } : { message: 'oops' });
  await assert.rejects(() => fetchAllPages(secondPageBroken, { key: 'jobs' }), /page 2 has no "jobs" list/);
});

test('termination: an empty final page after a full page ends the read; a short page ends it without asking for another page (every page is then read again)', async () => {
  const exact = pagedApi('workflow_runs', [noiseRuns(100)]); // exactly one full page: page 2 is asked for and is empty
  assert.equal((await listWorkflowRuns(exact.get, REPO, SHA)).length, 100);
  assert.equal(exact.paths.length, 4, 'page 1, the empty page 2, then both pages again');
  const empty = pagedApi('workflow_runs', [[]]);
  assert.deepEqual(await listWorkflowRuns(empty.get, REPO, SHA), []);
  assert.equal(empty.paths.length, 2, 'an empty single page is read, then read again');
  const short = pagedApi('jobs', [extraJobs(100), extraJobs(3, 5000)]);
  assert.equal((await listRunJobs(short.get, REPO, 10)).length, 103);
  assert.equal(short.paths.length, 4, 'two pages, then both pages again');
  const emptyAfterTwoFull = pagedApi('jobs', [extraJobs(100), extraJobs(100, 3000), []]);
  assert.equal((await listRunJobs(emptyAfterTwoFull.get, REPO, 10)).length, 200);
  assert.equal(emptyAfterTwoFull.paths.length, 6, 'three pages, then all three again');
});

test('termination: an empty result for the commit still refuses (no run exists), it is not an error and not a pass', async () => {
  const { get } = pagedApi('workflow_runs', [[]]);
  const r = await verifyCi(SHA, await listWorkflowRuns(get, REPO, SHA), async () => jobs());
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /no ci\.yml run/);
});

test('no infinite loops: an API that ignores the page number and repeats a full page is refused on the second page', async () => {
  let calls = 0;
  const same = noiseRuns(100);
  await assert.rejects(() => fetchAllPages(async () => (calls++, { workflow_runs: same }), { key: 'workflow_runs' }), /repeated results already read/);
  assert.equal(calls, 2);
});

test('no infinite loops: an API that never ends (fresh full pages forever) stops at the page cap and refuses', async () => {
  let calls = 0;
  await assert.rejects(
    () => fetchAllPages(async (page: number) => (calls++, { workflow_runs: noiseRuns(100, page * 1000) }), { key: 'workflow_runs' }),
    new RegExp(`more than ${MAX_PAGES} pages`),
  );
  assert.equal(calls, MAX_PAGES);
  // Without ids nothing can be de-duplicated, so the cap alone must stop an endless identical answer.
  let idless = 0;
  await assert.rejects(() => fetchAllPages(async () => (idless++, { jobs: Array.from({ length: 100 }, () => ({ name: 'x' })) }), { key: 'jobs', maxPages: 5 }), /more than 5 pages/);
  assert.equal(idless, 5);
});

test('no truncation: a total_count larger than what was read refuses, a matching or absent total_count does not', async () => {
  const short = pagedApi('workflow_runs', chunk(noiseRuns(150)), () => ({ total_count: 1200 }));
  await assert.rejects(() => listWorkflowRuns(short.get, REPO, SHA), /reported 1200 "workflow_runs" but only 150 could be read/);
  const exact = pagedApi('workflow_runs', chunk(noiseRuns(150)), () => ({ total_count: 150 }));
  assert.equal((await listWorkflowRuns(exact.get, REPO, SHA)).length, 150);
  const none = pagedApi('workflow_runs', chunk(noiseRuns(150)));
  assert.equal((await listWorkflowRuns(none.get, REPO, SHA)).length, 150);
});

test('pagination: a run that shifts onto the next page while reading is counted once, not twice', async () => {
  const all = noiseRuns(101);
  const pages = [all.slice(0, 100), [all[99], all[100]]]; // item 100 appears at the end of page 1 and again at the start of page 2
  const { get } = pagedApi('workflow_runs', pages, () => ({ total_count: 101 }));
  const runs = await listWorkflowRuns(get, REPO, SHA);
  assert.equal(runs.length, 101);
});

test('pagination: main() uses the paginated helpers and no longer reads a single page of 100', () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /await listWorkflowRuns\(get, repo, sha\)/);
  assert.match(gate, /listRunJobs\(get, repo, id\)/);
  assert.doesNotMatch(gate, /per_page=100\)\)\.workflow_runs/);
});

// ---- Consistency: page-number pagination is not a snapshot, so page 1 is read again at the end and must not have changed. ----

// A fake endpoint over a LIVE list: every request slices the list as it is now, so a test can change it between requests.
// `afterRequest(n, list)` runs after request n (1-based) has been answered; the answer already given is not affected.
function liveApi(key: string, list: any[], afterRequest: (n: number, list: any[]) => void = () => {}) {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    const page = Number(new URL(`https://x${path}`).searchParams.get('page'));
    const body = { [key]: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total_count: list.length };
    afterRequest(paths.length, list);
    return body;
  };
  return { get, paths };
}
const CHANGED = /changed while it was being read/;
const RETRY = /re-run the publish workflow/i;

test('consistency: unchanged first-page ids and count are accepted, after exactly one re-read of page 1', async () => {
  const list = [run({ id: 5 }), ...noiseRuns(149, 200)];
  const { get, paths } = liveApi('workflow_runs', list);
  const runs = await listWorkflowRuns(get, REPO, SHA);
  assert.equal(runs.length, 150);
  assert.equal(paths.length, 4, 'page 1, page 2, then page 1 and page 2 again');
  assert.ok(paths[2].endsWith('&page=1'));
  assert.deepEqual(await verifyCi(SHA, runs, async () => jobs()), { ok: true, runId: 5, problems: [] });
});

test('consistency: a read that fits one page is read twice, never more, and no further page is asked for', async () => {
  const { get, paths } = liveApi('workflow_runs', noiseRuns(40));
  assert.equal((await listWorkflowRuns(get, REPO, SHA)).length, 40);
  assert.equal(paths.length, 2);
  assert.deepEqual(pageNumbers(paths), [1, 1]);
});

test('consistency: a new run that appears after the last page was read refuses, even though the newest run was never seen', async () => {
  const list = noiseRuns(150);
  const newest = run({ id: 99999, conclusion: 'failure' });
  const { get, paths } = liveApi('workflow_runs', list, (n) => { if (n === 2) list.unshift(newest); });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message));
  assert.equal(paths.length, 3, 'one re-read and no silent retry');
});

test('consistency: a new run that appears between the first and second page refuses (the boundary item is read twice)', async () => {
  const list = noiseRuns(150);
  const { get, paths } = liveApi('workflow_runs', list, (n) => { if (n === 1) list.unshift(run({ id: 99999 })); });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
  assert.equal(paths.length, 3);
});

test('consistency: first-page ids that change while total_count stays the same refuse', async () => {
  const list = noiseRuns(150);
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list[0] = run({ id: 77777 }); });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
  assert.equal(list.length, 150, 'the count really did stay the same');
});

test('consistency: a changed total_count with the same first-page ids refuses', async () => {
  const list = noiseRuns(150);
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list.push(run({ id: 88888 })); }); // lands at the end, page 1 is untouched
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
});

test('consistency: a changed run never reaches the verdict, so a failed newest run cannot be hidden by an older success', async () => {
  const list = [run({ id: 5, conclusion: 'success' }), ...noiseRuns(149, 200)];
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list.unshift(run({ id: 99999, conclusion: 'failure' })); });
  let judged = false;
  await assert.rejects(async () => { const runs = await listWorkflowRuns(get, REPO, SHA); judged = true; return verifyCi(SHA, runs, async () => jobs()); }, CHANGED);
  assert.equal(judged, false);
});

test('consistency: the jobs list changing during pagination refuses (a new job, a replaced job, a job whose state changed, a changed count)', async () => {
  const base = () => [...withIds(jobs()), ...extraJobs(104)]; // 110 jobs over two pages
  const cases: Record<string, (list: any[]) => void> = {
    'a replaced job on page 1': (list) => { list[0] = { ...list[0], id: 424242 }; },
    'a job whose conclusion changed on page 1': (list) => { list[0] = { ...list[0], conclusion: 'failure' }; },
    'a job whose status changed on page 1': (list) => { list[1] = { ...list[1], status: 'in_progress', conclusion: null }; },
    'a job added on the last page (count only)': (list) => { list.push(...extraJobs(1, 8000)); },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const list = base();
    const { get, paths } = liveApi('jobs', list, (n) => { if (n === 2) mutate(list); });
    await assert.rejects(() => listRunJobs(get, REPO, 10), CHANGED, label);
    assert.equal(paths.length, 3, label);
  }
  const stable = liveApi('jobs', base());
  assert.equal((await listRunJobs(stable.get, REPO, 10)).length, 110, 'an unchanged jobs list is read normally');
  assert.equal(stable.paths.length, 4);
});

test('consistency: a changed jobs list refuses the whole gate (verifyCi throws, nothing is judged from the stale list)', async () => {
  const list = [...withIds(jobs()), ...extraJobs(104)];
  const { get } = liveApi('jobs', list, (n) => { if (n === 2) list[0] = { ...list[0], id: 424242 }; });
  await assert.rejects(() => verifyCi(SHA, [run()], async (id: number) => listRunJobs(get, REPO, id)), CHANGED);
});

test('consistency: a failing re-read of page 1 refuses, for runs and for jobs', async () => {
  const failing = (key: string, list: any[]) => {
    let page1Reads = 0;
    return async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get('page'));
      if (page === 1 && ++page1Reads === 2) throw new Error(`GitHub API ${path.split('?')[0]} answered 503`);
      return { [key]: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total_count: list.length };
    };
  };
  await assert.rejects(() => listWorkflowRuns(failing('workflow_runs', noiseRuns(150)), REPO, SHA), /answered 503/);
  await assert.rejects(() => listRunJobs(failing('jobs', extraJobs(150)), REPO, 10), /answered 503/);
});

test('consistency: a malformed re-read of page 1 refuses, it is not treated as unchanged', async () => {
  const list = noiseRuns(150);
  let page1Reads = 0;
  const get = async (path: string) => {
    const page = Number(new URL(`https://x${path}`).searchParams.get('page'));
    if (page === 1 && ++page1Reads === 2) return { message: 'Server Error' };
    return { workflow_runs: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total_count: list.length };
  };
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), /re-read of page 1 has no "workflow_runs" list/);
});

test('consistency: a changed list is refused once and never retried by the gate itself', async () => {
  const list = noiseRuns(150);
  const { get, paths } = liveApi('workflow_runs', list, (n) => { list.unshift(run({ id: 90000 + n })); }); // changes after EVERY request
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
  assert.equal(paths.length, 3, 'one pass of pages plus one re-read: no loop until a pass is obtained');
});

test('consistency: the refusal message carries no token, no ids and no response content', async () => {
  const list = noiseRuns(150);
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list.unshift(run({ id: 99999 })); });
  const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
    const u = new URL(url);
    return new Response(JSON.stringify(await get(u.pathname + u.search)), { status: 200, headers: init.headers });
  };
  const apiGet = createGet('https://api.example', 'secret-token-value', fetchImpl);
  await assert.rejects(() => listWorkflowRuns(apiGet, REPO, SHA), (e: Error) => {
    assert.match(e.message, CHANGED);
    assert.doesNotMatch(e.message, /secret-token-value|Bearer|99999|head_sha|api\.example/);
    return true;
  });
});

test('consistency: the list helpers turn the re-read on, a bare fetchAllPages call does not', async () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.equal((gate.match(/recheckFirstPage: true/g) ?? []).length, 2, 'runs and jobs');
  let bare = 0;
  await fetchAllPages(async (page: number) => (bare++, { jobs: page === 1 ? extraJobs(100) : [] }), { key: 'jobs' });
  assert.equal(bare, 2);
});

// ---- Fingerprints: a re-run or a state change must be seen even when ids and total_count stay the same. ----

const WIN_STEP = 'Windows evidence (process tree, ACLs) must run, not skip';

test('fingerprint: same run id and total_count but a changed run_attempt refuses (a re-run)', async () => {
  const list = noiseRuns(150).map((r) => ({ ...r, run_attempt: 1 }));
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list[0] = { ...list[0], run_attempt: 2 }; });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message));
  assert.equal(list.length, 150, 'the count really did stay the same');
  assert.equal(list[0].id, 1, 'and so did the id');
});

test('fingerprint: same run id and total_count but a changed conclusion refuses', async () => {
  const list = [run({ id: 5, conclusion: 'success', run_attempt: 1 }), ...noiseRuns(149, 200)];
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list[0] = { ...list[0], conclusion: 'failure' }; });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
  assert.equal(list.length, 150);
});

test('fingerprint: same run id and total_count but a changed status refuses (a state transition)', async () => {
  const list = [run({ id: 5, status: 'in_progress', conclusion: null, run_attempt: 1 }), ...noiseRuns(149, 200)];
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list[0] = { ...list[0], status: 'completed', conclusion: 'success' }; });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
});

test('fingerprint: unchanged runs, attempts and states pass, and the order of the first page is compared as read', async () => {
  const list = noiseRuns(150).map((r) => ({ ...r, run_attempt: 2 }));
  const { get, paths } = liveApi('workflow_runs', list);
  assert.equal((await listWorkflowRuns(get, REPO, SHA)).length, 150);
  assert.equal(paths.length, 4);
  // Same members, different order on page 1: the fingerprints are not sorted, so this is a change.
  const swapped = noiseRuns(150);
  const reordered = liveApi('workflow_runs', swapped, (n) => { if (n === 2) [swapped[0], swapped[1]] = [swapped[1], swapped[0]]; });
  await assert.rejects(() => listWorkflowRuns(reordered.get, REPO, SHA), CHANGED);
});

test('fingerprint: same job id and state but a changed Windows evidence step conclusion refuses', async () => {
  const winName = EXPECTED_JOBS.find((n: string) => n.includes('windows')) as string;
  const base = () => [...extraJobs(100), ...withIds(jobs())]; // the Windows jobs sit on page 2, so put one on page 1 to be fingerprinted
  const withWinFirst = () => {
    const list = base();
    const win = withIds(jobs()).find((j) => j.name === winName) as Job & { id: number };
    list[0] = { ...win, id: 31337 }; // a Windows job at the top of page 1
    return list;
  };
  const list = withWinFirst();
  const { get, paths } = liveApi('jobs', list, (n) => {
    if (n === 2) list[0] = { ...list[0], steps: [{ name: WIN_STEP, conclusion: 'failure' }] };
  });
  await assert.rejects(() => listRunJobs(get, REPO, 10), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message));
  assert.equal(paths.length, 3);
  assert.equal(list[0].id, 31337, 'job id unchanged');
  assert.equal(list[0].conclusion, 'success', 'job conclusion unchanged');
  assert.equal(list.length, 106, 'total_count unchanged');
});

test('fingerprint: a Windows evidence step that disappears or is renamed while reading also refuses', async () => {
  for (const [label, steps] of [['removed', []], ['renamed', [{ name: 'Windows evidence (something else)', conclusion: 'success' }]]] as const) {
    const list = [...extraJobs(99), { id: 31337, name: EXPECTED_JOBS[4], status: 'completed', conclusion: 'success', steps: [{ name: WIN_STEP, conclusion: 'success' }] }, ...extraJobs(5, 7000)];
    const { get } = liveApi('jobs', list, (n) => { if (n === 2) list[99] = { ...list[99], steps: [...steps] }; });
    await assert.rejects(() => listRunJobs(get, REPO, 10), CHANGED, label);
  }
});

test('fingerprint: unchanged jobs with Windows evidence steps pass', async () => {
  const list = [{ id: 31337, name: EXPECTED_JOBS[4], status: 'completed', conclusion: 'success', steps: [{ name: WIN_STEP, conclusion: 'success' }] }, ...extraJobs(105)];
  const { get, paths } = liveApi('jobs', list);
  assert.equal((await listRunJobs(get, REPO, 10)).length, 106);
  assert.equal(paths.length, 4);
});

test('fingerprint: only the Windows evidence step is part of the job fingerprint, other steps are not', () => {
  const win = { id: 1, status: 'completed', conclusion: 'success', steps: [{ name: 'Checkout', conclusion: 'success' }, { name: WIN_STEP, conclusion: 'success' }] };
  const otherStepChanged = { ...win, steps: [{ name: 'Checkout', conclusion: 'failure' }, { name: WIN_STEP, conclusion: 'success' }] };
  assert.equal(jobFingerprint(win), jobFingerprint(otherStepChanged), 'an unrelated step does not trigger a refusal');
  assert.notEqual(jobFingerprint(win), jobFingerprint({ ...win, steps: [{ name: 'Checkout', conclusion: 'success' }, { name: WIN_STEP, conclusion: 'failure' }] }));
  assert.notEqual(jobFingerprint(win), jobFingerprint({ ...win, id: 2 }));
  assert.notEqual(jobFingerprint(win), jobFingerprint({ ...win, conclusion: 'failure' }));
  assert.equal(jobFingerprint({ id: 1, status: 'completed', conclusion: 'success' }), jobFingerprint({ id: 1, status: 'completed', conclusion: 'success', steps: [] }), 'no steps and an empty steps list match');
  assert.doesNotThrow(() => jobFingerprint({ id: 1, steps: 'not a list' }));
  assert.doesNotThrow(() => jobFingerprint(null));
});

test('fingerprint: run fingerprints separate id, attempt, status and conclusion, with no separator ambiguity', () => {
  const base = { id: 1, run_attempt: 1, status: 'completed', conclusion: 'success' };
  for (const change of [{ id: 2 }, { run_attempt: 2 }, { status: 'queued' }, { conclusion: 'failure' }]) {
    assert.notEqual(runFingerprint(base), runFingerprint({ ...base, ...change }), JSON.stringify(Object.keys(change)));
  }
  assert.notEqual(runFingerprint({ id: '1:2', run_attempt: 3 }), runFingerprint({ id: '1', run_attempt: '2:3' }));
  assert.equal(runFingerprint(base), runFingerprint({ ...base, name: 'ignored', display_title: 'ignored', updated_at: 'later' }), 'fields that are not part of the identity or state do not count');
});

test('fingerprint: the generic retry message still carries no token, ids or response content', async () => {
  const list = noiseRuns(150).map((r) => ({ ...r, run_attempt: 1 }));
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 2) list[0] = { ...list[0], run_attempt: 2 }; });
  const fetchImpl = async (url: string) => { const u = new URL(url); return new Response(JSON.stringify(await get(u.pathname + u.search)), { status: 200 }); };
  const apiGet = createGet('https://api.example', 'secret-token-value', fetchImpl);
  await assert.rejects(() => listWorkflowRuns(apiGet, REPO, SHA), (e: Error) => {
    assert.match(e.message, CHANGED);
    assert.doesNotMatch(e.message, /secret-token-value|Bearer|run_attempt|completed|success|head_sha|api\.example/);
    return true;
  });
});

test('fingerprint: the list helpers pass the explicit fingerprints and they are not sorted', () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /recheckFirstPage: true, fingerprint: runFingerprint/);
  assert.match(gate, /recheckFirstPage: true, fingerprint: jobFingerprint/);
  const start = gate.indexOf('function defaultFingerprint');
  const end = gate.indexOf('// All jobs of the latest attempt');
  assert.ok(start > 0 && end > start, 'found the pagination and fingerprint code');
  const region = gate.slice(start, end); // the newest-run policy sorts elsewhere; the comparison code itself must not
  assert.doesNotMatch(region, /\.sort\(/, 'fingerprints are never sorted before they are compared');
  assert.match(region, /batch\.map\(fingerprint\)\.join\(/, 'both reads are compared as ordered sequences');
});

// ---- Full re-read: every page is read again after the first pass, not only page 1. ----

const pageNumbers = (paths: string[]) => paths.map((x) => Number(new URL(`https://x${x}`).searchParams.get('page')));
const winJob = (over: Record<string, unknown> = {}) => ({ id: 31337, name: EXPECTED_JOBS[4], status: 'completed', conclusion: 'success', steps: [{ name: WIN_STEP, conclusion: 'success' }], ...over });

test('reread: unchanged multi-page results pass, and every page is read again in order', async () => {
  const runsList = [run({ id: 5, run_attempt: 1 }), ...noiseRuns(249, 200)]; // 250 runs: 3 pages
  const r = liveApi('workflow_runs', runsList);
  const runs = await listWorkflowRuns(r.get, REPO, SHA);
  assert.equal(runs.length, 250);
  assert.deepEqual(pageNumbers(r.paths), [1, 2, 3, 1, 2, 3]);
  assert.deepEqual(await verifyCi(SHA, runs, async () => jobs()), { ok: true, runId: 5, problems: [] });
  const jobsList = [...withIds(jobs()), ...extraJobs(224)]; // 230 jobs: 3 pages
  const j = liveApi('jobs', jobsList);
  assert.equal((await listRunJobs(j.get, REPO, 10)).length, 230);
  assert.deepEqual(pageNumbers(j.paths), [1, 2, 3, 1, 2, 3]);
});

test('reread: a changed job name is detected even when its id and state are unchanged', async () => {
  const job = { id: 7, name: EXPECTED_JOBS[0], status: 'completed', conclusion: 'success', steps: [] };
  assert.notEqual(jobFingerprint(job), jobFingerprint({ ...job, name: 'renamed job' }));
  assert.notEqual(jobFingerprint(job), jobFingerprint({ ...job, name: undefined }));
  assert.equal(jobFingerprint(job), jobFingerprint({ ...job }), 'an identical job has an identical fingerprint');
  const list = [...withIds(jobs()), ...extraJobs(104)]; // 110 jobs, two pages
  const { get, paths } = liveApi('jobs', list, (n) => { if (n === 2) list[0] = { ...list[0], name: 'renamed job' }; });
  const before = { id: list[0].id, status: list[0].status, conclusion: list[0].conclusion, length: list.length };
  await assert.rejects(() => listRunJobs(get, REPO, 10), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message));
  assert.deepEqual({ id: list[0].id, status: list[0].status, conclusion: list[0].conclusion, length: list.length }, before, 'only the name changed');
  assert.equal(paths.length, 3);
});

test('reread: a change on page 2 is detected although page 1 and the total_count are unchanged (jobs)', async () => {
  const base = () => [...withIds(jobs()), ...extraJobs(104)]; // 110 jobs: page 1 = 100, page 2 = 10
  const cases: Record<string, (list: any[]) => void> = {
    'a job whose conclusion changed': (list) => { list[105] = { ...list[105], conclusion: 'failure' }; },
    'a job whose status changed': (list) => { list[105] = { ...list[105], status: 'in_progress', conclusion: null }; },
    'a job that was renamed': (list) => { list[105] = { ...list[105], name: 'renamed job' }; },
    'a job replaced by another id': (list) => { list[105] = { ...list[105], id: 424242 }; },
    'two jobs swapped (order only)': (list) => { [list[101], list[102]] = [list[102], list[101]]; },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const list = base();
    const page1Before = JSON.stringify(list.slice(0, PAGE_SIZE));
    const { get, paths } = liveApi('jobs', list, (n) => { if (n === 2) mutate(list); });
    await assert.rejects(() => listRunJobs(get, REPO, 10), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message), label);
    assert.equal(JSON.stringify(list.slice(0, PAGE_SIZE)), page1Before, `${label}: page 1 is unchanged`);
    assert.equal(list.length, 110, `${label}: total_count is unchanged`);
    assert.deepEqual(pageNumbers(paths), [1, 2, 1, 2], `${label}: page 1 re-read matches, page 2 re-read does not, and nothing is retried`);
  }
});

test('reread: a change on page 2 or 3 is detected although page 1 and the total_count are unchanged (runs)', async () => {
  const withAttempts = () => noiseRuns(250).map((r) => ({ ...r, run_attempt: 1 }));
  for (const [label, index, expected] of [['page 2', 120, [1, 2, 3, 1, 2]], ['page 3', 220, [1, 2, 3, 1, 2, 3]]] as const) {
    const list = withAttempts();
    const page1Before = JSON.stringify(list.slice(0, PAGE_SIZE));
    const { get, paths } = liveApi('workflow_runs', list, (n) => { if (n === 3) list[index] = { ...list[index], run_attempt: 2 }; });
    await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED, label);
    assert.equal(JSON.stringify(list.slice(0, PAGE_SIZE)), page1Before, `${label}: page 1 is unchanged`);
    assert.equal(list.length, 250, `${label}: total_count is unchanged`);
    assert.deepEqual(pageNumbers(paths), expected, label);
  }
});

test('reread: a changed Windows evidence step on a later page is detected, for both Windows jobs', async () => {
  for (const name of [EXPECTED_JOBS[4], EXPECTED_JOBS[5]]) {
    for (const [label, steps] of [
      ['concluded failure', [{ name: WIN_STEP, conclusion: 'failure' }]],
      ['skipped', [{ name: WIN_STEP, conclusion: 'skipped' }]],
      ['removed', []],
      ['renamed', [{ name: 'Windows evidence (something else)', conclusion: 'success' }]],
    ] as const) {
      const list: any[] = [...extraJobs(120), winJob({ name }), ...extraJobs(5, 9000)]; // the Windows job sits at index 120, on page 2
      const page1Before = JSON.stringify(list.slice(0, PAGE_SIZE));
      const { get, paths } = liveApi('jobs', list, (n) => { if (n === 2) list[120] = { ...list[120], steps: [...steps] }; });
      await assert.rejects(() => listRunJobs(get, REPO, 10), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message), `${name} ${label}`);
      assert.equal(JSON.stringify(list.slice(0, PAGE_SIZE)), page1Before, `${name} ${label}: page 1 is unchanged`);
      assert.equal(list.length, 126, `${name} ${label}: total_count is unchanged`);
      assert.equal(list[120].conclusion, 'success', `${name} ${label}: the job's own state is unchanged`);
      assert.deepEqual(pageNumbers(paths), [1, 2, 1, 2], `${name} ${label}`);
    }
  }
});

test('reread: an unrelated step changing on a later page is not a reason to refuse', async () => {
  const list: any[] = [...extraJobs(120), winJob({ steps: [{ name: 'Checkout', conclusion: 'success' }, { name: WIN_STEP, conclusion: 'success' }] }), ...extraJobs(5, 9000)];
  const { get, paths } = liveApi('jobs', list, (n) => { if (n === 2) list[120] = { ...list[120], steps: [{ name: 'Checkout', conclusion: 'failure' }, { name: WIN_STEP, conclusion: 'success' }] }; });
  assert.equal((await listRunJobs(get, REPO, 10)).length, 126);
  assert.deepEqual(pageNumbers(paths), [1, 2, 1, 2]);
});

test('reread: a failing or malformed re-read of a LATER page refuses, for runs and for jobs', async () => {
  const serve = (key: string, list: any[], onSecondPage2: (page: number) => any) => {
    let page2Reads = 0;
    return async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get('page'));
      if (page === 2 && ++page2Reads === 2) return onSecondPage2(page);
      return { [key]: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total_count: list.length };
    };
  };
  const down = () => { throw new Error('GitHub API /repos/owner/repo/actions answered 503'); };
  await assert.rejects(() => listWorkflowRuns(serve('workflow_runs', noiseRuns(150), down), REPO, SHA), /answered 503/);
  await assert.rejects(() => listRunJobs(serve('jobs', extraJobs(150), down), REPO, 10), /answered 503/);
  const malformed = () => ({ message: 'Server Error' });
  await assert.rejects(() => listWorkflowRuns(serve('workflow_runs', noiseRuns(150), malformed), REPO, SHA), /re-read of page 2 has no "workflow_runs" list/);
  await assert.rejects(() => listRunJobs(serve('jobs', extraJobs(150), malformed), REPO, 10), /re-read of page 2 has no "jobs" list/);
});

test('reread: a total_count that differs only on the re-read of a later page refuses', async () => {
  const list = noiseRuns(150);
  let page2Reads = 0;
  const get = async (path: string) => {
    const page = Number(new URL(`https://x${path}`).searchParams.get('page'));
    const total = page === 2 && ++page2Reads === 2 ? 999 : list.length;
    return { workflow_runs: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total_count: total };
  };
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
});

test('reread: a refusal from a later page names no token, ids or response content, and is not retried', async () => {
  const list: any[] = [...extraJobs(120), winJob(), ...extraJobs(5, 9000)];
  const { get, paths } = liveApi('jobs', list, (n) => { if (n === 2) list[120] = { ...list[120], steps: [{ name: WIN_STEP, conclusion: 'failure' }] }; });
  const fetchImpl = async (url: string) => { const u = new URL(url); return new Response(JSON.stringify(await get(u.pathname + u.search)), { status: 200 }); };
  const apiGet = createGet('https://api.example', 'secret-token-value', fetchImpl);
  await assert.rejects(() => listRunJobs(apiGet, REPO, 10), (e: Error) => {
    assert.match(e.message, CHANGED);
    assert.doesNotMatch(e.message, /secret-token-value|Bearer|31337|Windows evidence|failure|api\.example/);
    return true;
  });
  assert.equal(paths.length, 4, 'no automatic retry');
});

test('reread: the code re-reads every page, in order, from the pages recorded on the first read', () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /assertPagesUnchanged\(getPage, key, pages, fingerprint\)/);
  assert.match(gate, /for \(let i = 0; i < pages\.length; i\+\+\)/);
  assert.match(gate, /JSON\.stringify\(\[\s*job\?\.id,\s*job\?\.name,/, 'the job name is part of the fingerprint');
});

// ---- Production hardening: page totals, the audit findings, and the documented limits. ----

const TOTALS = /different total_count values/;
const MALFORMED = /malformed total_count/;
// Serves the same list on every read, with the total_count that `totalOf(page)` gives that page (`{}` = none). The totals never change between the
// first pass and the re-read, so the re-read matches every original page and only the agreement between pages can refuse.
const staticTotals = (key: string, list: any[], totalOf: (page: number) => Record<string, unknown>) => {
  const { get, paths } = pagedApi(key, chunk(list), totalOf);
  return { get, paths };
};
const asFetch = (get: (path: string) => Promise<unknown>) => async (url: string) => {
  const u = new URL(url);
  return new Response(JSON.stringify(await get(u.pathname + u.search)), { status: 200 });
};

test('totals: pages that report different total_count values are refused although the re-read matches every original page (runs)', async () => {
  for (const [label, list, totals] of [
    ['page 2 reports one more', noiseRuns(150), [150, 151]],
    ['page 2 reports one fewer', noiseRuns(150), [150, 149]],
    ['page 1 reports more', noiseRuns(150), [151, 150]],
    ['only page 3 differs', noiseRuns(250), [250, 250, 251]],
  ] as const) {
    const { get, paths } = staticTotals('workflow_runs', [...list], (page) => ({ total_count: totals[page - 1] }));
    await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), (e: Error) => TOTALS.test(e.message) && RETRY.test(e.message) && !/reported \d+ "/.test(e.message), label);
    const pages = Math.ceil(list.length / PAGE_SIZE);
    assert.deepEqual(pageNumbers(paths), [...Array(pages).keys(), ...Array(pages).keys()].map((i) => i + 1), `${label}: both passes ran and matched, then the totals refused; nothing was retried`);
  }
});

test('totals: pages that report different total_count values are refused although the re-read matches every original page (jobs)', async () => {
  const { get, paths } = staticTotals('jobs', [...withIds(jobs()), ...extraJobs(144)], (page) => ({ total_count: page === 1 ? 150 : 151 }));
  await assert.rejects(() => listRunJobs(get, REPO, 10), TOTALS);
  assert.deepEqual(pageNumbers(paths), [1, 2, 1, 2]);
});

test('totals: an empty final page that reports a different total_count is refused too', async () => {
  const { get } = staticTotals('workflow_runs', noiseRuns(100), (page) => ({ total_count: page === 1 ? 100 : 101 }));
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), TOTALS);
  const ok = staticTotals('workflow_runs', noiseRuns(100), () => ({ total_count: 100 }));
  assert.equal((await listWorkflowRuns(ok.get, REPO, SHA)).length, 100, 'exactly one full page plus an empty page, same total on both: accepted');
});

test('totals: the largest total is no longer taken silently (150 then 1200 is inconsistent, not "truncated")', async () => {
  const { get } = staticTotals('workflow_runs', noiseRuns(150), (page) => ({ total_count: page === 1 ? 150 : 1200 }));
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), (e: Error) => TOTALS.test(e.message) && !/could be read/.test(e.message));
  assert.doesNotMatch(fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8'), /Math\.max\(/);
});

test('totals: a total_count reported by some pages but not others is refused, in either order and in every mode', async () => {
  for (const withTotal of [(page: number) => page === 1, (page: number) => page === 2]) {
    const { get } = staticTotals('workflow_runs', noiseRuns(150), (page) => (withTotal(page) ? { total_count: 150 } : {}));
    await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), /on some pages but not on others/);
    const bare = staticTotals('jobs', extraJobs(150), (page) => (withTotal(page) ? { total_count: 150 } : {}));
    await assert.rejects(() => fetchAllPages(async (page: number) => bare.get(`/x?page=${page}`), { key: 'jobs' }), /on some pages but not on others/);
  }
});

test('totals: a malformed total_count is refused on a single page and on every page of a multi-page read', async () => {
  const bad: unknown[] = ['150', '', null, 1.5, -1, Infinity, NaN, true, {}, [], 2 ** 60];
  for (const value of bad) {
    const one = staticTotals('workflow_runs', noiseRuns(40), () => ({ total_count: value }));
    await assert.rejects(() => listWorkflowRuns(one.get, REPO, SHA), MALFORMED, `single page: ${String(value)}`);
    const many = staticTotals('workflow_runs', noiseRuns(150), () => ({ total_count: value }));
    await assert.rejects(() => listWorkflowRuns(many.get, REPO, SHA), MALFORMED, `consistent on every page: ${String(value)}`);
    const mixed = staticTotals('jobs', extraJobs(150), (page) => ({ total_count: page === 1 ? 150 : value }));
    await assert.rejects(() => listRunJobs(mixed.get, REPO, 10), MALFORMED, `second page only: ${String(value)}`);
  }
  assert.equal((await listWorkflowRuns(staticTotals('workflow_runs', noiseRuns(5), () => ({ total_count: 5 })).get, REPO, SHA)).length, 5, 'a well-formed total passes');
  assert.equal((await listWorkflowRuns(staticTotals('workflow_runs', [], () => ({ total_count: 0 })).get, REPO, SHA)).length, 0, 'zero is a valid total');
});

test('totals: with the live client a missing total_count is refused; a plain fake client without the mark keeps the lenient behaviour', async () => {
  const none = staticTotals('workflow_runs', noiseRuns(150), () => ({}));
  const live = createGet('https://api.example', 'tok', asFetch(none.get));
  assert.equal(live.requireTotalCount, true, 'createGet marks its client');
  await assert.rejects(() => listWorkflowRuns(live, REPO, SHA), /reported no total_count/);
  const noneJobs = staticTotals('jobs', extraJobs(150), () => ({}));
  await assert.rejects(() => listRunJobs(createGet('https://api.example', 'tok', asFetch(noneJobs.get)), REPO, 10), /reported no total_count/);
  const single = staticTotals('workflow_runs', noiseRuns(10), () => ({}));
  await assert.rejects(() => listWorkflowRuns(createGet('https://api.example', 'tok', asFetch(single.get)), REPO, SHA), /reported no total_count/, 'a one-page list needs its total too');
  const present = staticTotals('workflow_runs', noiseRuns(150), () => ({ total_count: 150 }));
  assert.equal((await listWorkflowRuns(createGet('https://api.example', 'tok', asFetch(present.get)), REPO, SHA)).length, 150);
  assert.equal((await listWorkflowRuns(none.get, REPO, SHA)).length, 150, 'a plain fake without the mark: absent everywhere is still accepted (existing behaviour)');
  await assert.rejects(() => fetchAllPages(async (page: number) => none.get(`/x?page=${page}`), { key: 'workflow_runs', requireTotal: true }), /reported no total_count/);
});

test('totals: with the live client a truncated list is still refused, and the 1,000-result cap cannot pass as complete', async () => {
  const capped = noiseRuns(1000); // the API serves 10 pages and then nothing, but says there are 1,200
  const { get } = staticTotals('workflow_runs', capped, () => ({ total_count: 1200 }));
  await assert.rejects(() => listWorkflowRuns(createGet('https://api.example', 'tok', asFetch(get)), REPO, SHA), /reported 1200 "workflow_runs" but only 1000 could be read/);
});

test('audit: main() builds the live client, so the production gate holds the API to the strict total_count rule', () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /const get = createGet\(api, token\);/);
  assert.match(gate, /get\.requireTotalCount = true;/);
  assert.equal((gate.match(/requireTotal: get\.requireTotalCount === true/g) ?? []).length, 2, 'runs and jobs');
});

test('audit: an eligible run without a usable id refuses, because the newest run could not be determined', async () => {
  for (const id of [undefined, null, '7', 0, -3, 1.5, NaN, Infinity]) {
    let asked = false;
    const r = await verifyCi(SHA, [run({ id: 9, conclusion: 'failure' }), run({ id }), run({ id: 5, conclusion: 'success' })], async () => (asked = true, jobs()));
    assert.equal(r.ok, false, String(id));
    assert.match(r.problems.join('\n'), /no usable id/, String(id));
    assert.equal(asked, false, `${String(id)}: no jobs were fetched`);
  }
  // A run that is not eligible does not matter, whatever its id looks like.
  const ok = await verifyCi(SHA, [run({ id: 5 }), run({ id: undefined, event: 'pull_request' }), run({ id: null, head_sha: 'c'.repeat(40) }), run({ id: 'x', path: '.github/workflows/other.yml' })], async () => jobs());
  assert.deepEqual(ok, { ok: true, runId: 5, problems: [] });
});

test('audit: every Windows evidence step must have succeeded, not only the first one found', () => {
  const withSteps = (steps: unknown) => jobs().map((j) => (j.name.includes('windows') ? { ...j, steps } : j)) as Job[];
  const ok = { name: WIN_STEP, conclusion: 'success' };
  assert.deepEqual(jobProblems(withSteps([ok, { name: 'Windows evidence (second)', conclusion: 'success' }])), []);
  for (const order of [[ok, { name: 'Windows evidence (second)', conclusion: 'failure' }], [{ name: 'Windows evidence (second)', conclusion: 'skipped' }, ok], [ok, { name: 'Windows evidence (second)', conclusion: null }]]) {
    const problems = jobProblems(withSteps(order)) as string[];
    assert.equal(problems.length, 2, 'both Windows jobs are refused');
    assert.ok(problems.every((p) => /^the Windows evidence step (failure|skipped|did not finish): test \(windows-latest, (22|24)\)$/.test(p)), problems.join('|'));
  }
  assert.deepEqual(jobProblems(withSteps([{ name: 'Checkout', conclusion: 'success' }, { name: 'Upload', conclusion: null }, ok])), [], 'well-formed unrelated steps are ignored (a null conclusion is a step that has not finished, and is well-formed)');
  // an absent steps value is a missing evidence step; any other value that is not a list is malformed (see the strict-steps tests below)
  assert.deepEqual((jobProblems(withSteps(undefined)) as string[]).map((p) => p.replace(/windows-latest, \d+/, 'W')), ['the Windows evidence step is missing: test (W)', 'the Windows evidence step is missing: test (W)']);
  assert.deepEqual((jobProblems(withSteps([])) as string[]).map((p) => p.replace(/windows-latest, \d+/, 'W')), ['the Windows evidence step is missing: test (W)', 'the Windows evidence step is missing: test (W)']);
});

test('audit: the documentation states the single-page limit and does not claim real API verification', () => {
  const docs = fs.readFileSync('docs/release-verification.md', 'utf8');
  assert.match(docs, /Single-page responses are re-read too/);
  assert.doesNotMatch(docs, /Single-page responses are not re-read/);
  assert.match(docs, /not guaranteed to be an atomic snapshot/);
  assert.match(docs, /has \*\*not\*\* been run against the real GitHub API/);
  assert.match(docs, /narrows the window; it does not close it/);
  assert.doesNotMatch(docs, /atomic snapshot of the API is guaranteed|guarantees? (an )?atomic/i);
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.doesNotMatch(gate, /ONE page is read once and is NOT re-read/);
  assert.match(gate, /a single page included, is read\s*\/\/\s*twice/);
  assert.match(gate, /not guaranteed to be an atomic snapshot of the API/);
});

// ---- Final production-readiness corrections: single-page re-read, the wider run fingerprint, strict Windows steps. ----

test('single page: an unchanged single-page list is read exactly twice, for runs and for jobs, in both gate functions', async () => {
  const r = liveApi('workflow_runs', [run({ id: 5 }), ...noiseRuns(10, 200)]);
  const runs = await listWorkflowRuns(r.get, REPO, SHA);
  assert.equal(runs.length, 11);
  assert.deepEqual(pageNumbers(r.paths), [1, 1]);
  assert.deepEqual(await verifyCi(SHA, runs, async () => jobs()), { ok: true, runId: 5, problems: [] });
  const j = liveApi('jobs', withIds(jobs()));
  assert.equal((await listRunJobs(j.get, REPO, 10)).length, 6);
  assert.deepEqual(pageNumbers(j.paths), [1, 1]);
  const none = liveApi('workflow_runs', []);
  assert.deepEqual(await listWorkflowRuns(none.get, REPO, SHA), []);
  assert.deepEqual(pageNumbers(none.paths), [1, 1], 'an empty answer is re-read too');
});

test('single page: a run that lands after the first read of a one-page list refuses, and the failed newest run is never hidden by an older success', async () => {
  const list = [run({ id: 5, conclusion: 'success' }), ...noiseRuns(10, 200)];
  const { get, paths } = liveApi('workflow_runs', list, (n) => { if (n === 1) list.unshift(run({ id: 99999, conclusion: 'failure' })); });
  let judged = false;
  await assert.rejects(async () => { const runs = await listWorkflowRuns(get, REPO, SHA); judged = true; return verifyCi(SHA, runs, async () => jobs()); }, (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message));
  assert.equal(judged, false);
  assert.equal(paths.length, 2, 'one re-read and no silent retry');
});

test('single page: every kind of change between the two reads of one page refuses (runs and jobs)', async () => {
  const runCases: Record<string, (list: any[]) => void> = {
    'a run appended': (list) => { list.push(run({ id: 70000 })); },
    'a run removed': (list) => { list.pop(); },
    'a run replaced': (list) => { list[0] = run({ id: 70001 }); },
    'a conclusion changed': (list) => { list[0] = { ...list[0], conclusion: 'failure' }; },
    'a run_attempt changed': (list) => { list[0] = { ...list[0], run_attempt: 2 }; },
    'two runs swapped': (list) => { [list[0], list[1]] = [list[1], list[0]]; },
  };
  for (const [label, mutate] of Object.entries(runCases)) {
    const list = [run({ id: 5, run_attempt: 1 }), ...noiseRuns(10, 200)];
    const { get, paths } = liveApi('workflow_runs', list, (n) => { if (n === 1) mutate(list); });
    await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED, label);
    assert.equal(paths.length, 2, label);
  }
  const jobCases: Record<string, (list: any[]) => void> = {
    'a job appended': (list) => { list.push(...extraJobs(1, 8000)); },
    'a job renamed': (list) => { list[0] = { ...list[0], name: 'renamed job' }; },
    'a job conclusion changed': (list) => { list[1] = { ...list[1], conclusion: 'failure' }; },
    'a Windows evidence step changed': (list) => { list[4] = { ...list[4], steps: [{ name: WIN_STEP, conclusion: 'failure' }] }; },
  };
  for (const [label, mutate] of Object.entries(jobCases)) {
    const list = withIds(jobs());
    const { get, paths } = liveApi('jobs', list, (n) => { if (n === 1) mutate(list); });
    await assert.rejects(() => listRunJobs(get, REPO, 10), CHANGED, label);
    assert.equal(paths.length, 2, label);
  }
});

test('single page: a total_count that changes between the two reads of one page refuses', async () => {
  let reads = 0;
  const list = noiseRuns(10);
  const get = async () => ({ workflow_runs: list, total_count: ++reads === 1 ? 10 : 11 });
  await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), CHANGED);
  assert.equal(reads, 2);
});

test('single page: a failing, malformed or list-less re-read of one page refuses (it is never treated as unchanged)', async () => {
  const serve = (key: string, list: any[], second: () => any) => {
    let reads = 0;
    return async () => (++reads === 2 ? second() : { [key]: list, total_count: list.length });
  };
  const down = () => { throw new Error('GitHub API /repos/owner/repo/actions answered 503'); };
  await assert.rejects(() => listWorkflowRuns(serve('workflow_runs', noiseRuns(10), down), REPO, SHA), /answered 503/);
  await assert.rejects(() => listRunJobs(serve('jobs', withIds(jobs()), down), REPO, 10), /answered 503/);
  await assert.rejects(() => listWorkflowRuns(serve('workflow_runs', noiseRuns(10), () => ({ message: 'Server Error' })), REPO, SHA), /re-read of page 1 has no "workflow_runs" list/);
  await assert.rejects(() => listRunJobs(serve('jobs', withIds(jobs()), () => null), REPO, 10), /re-read of page 1 has no "jobs" list/);
});

test('single page: the live client refuses a one-page list whose re-read answers non-2xx, and the message carries no secret', async () => {
  const answers = [new Response(JSON.stringify({ workflow_runs: noiseRuns(10), total_count: 10 }), { status: 200 }), new Response('rate limited', { status: 403 })];
  const apiGet = createGet('https://api.example', 'secret-token-value', async () => answers.shift() as Response);
  await assert.rejects(() => listWorkflowRuns(apiGet, REPO, SHA), (e: Error) => /answered 403/.test(e.message) && !/secret-token-value|Bearer/.test(e.message));
});

test('single page: the code no longer limits the re-read to lists of several pages', () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /if \(recheckFirstPage\) await assertPagesUnchanged/);
  assert.doesNotMatch(gate, /recheckFirstPage && page > 1/);
});

// ---- runFingerprint: head_sha, path and event are part of it. ----

const FP_BASE = { id: 1, run_attempt: 1, status: 'completed', conclusion: 'success', head_sha: SHA, path: '.github/workflows/ci.yml@refs/heads/main', event: 'push' };

test('run fingerprint: head_sha, path and event each change it, alone, with id, attempt, status and conclusion unchanged', () => {
  for (const change of [{ head_sha: 'b'.repeat(40) }, { path: '.github/workflows/codeql.yml@refs/heads/main' }, { path: '.github/workflows/ci.yml@refs/heads/other' }, { event: 'pull_request' }, { event: 'workflow_dispatch' }]) {
    assert.notEqual(runFingerprint(FP_BASE), runFingerprint({ ...FP_BASE, ...change }), JSON.stringify(change));
  }
  assert.equal(runFingerprint(FP_BASE), runFingerprint({ ...FP_BASE }), 'an identical run has an identical fingerprint');
  assert.notEqual(runFingerprint({ ...FP_BASE, head_sha: undefined }), runFingerprint(FP_BASE), 'a missing head_sha is not the same as a present one');
  assert.notEqual(runFingerprint({ ...FP_BASE, path: undefined }), runFingerprint(FP_BASE));
  assert.notEqual(runFingerprint({ ...FP_BASE, event: undefined }), runFingerprint(FP_BASE));
  assert.doesNotThrow(() => runFingerprint(null));
  assert.doesNotThrow(() => runFingerprint(undefined));
  // no separator ambiguity between the new fields either
  assert.notEqual(runFingerprint({ ...FP_BASE, path: 'a', event: 'b:c' }), runFingerprint({ ...FP_BASE, path: 'a:b', event: 'c' }));
  assert.equal(JSON.parse(runFingerprint(FP_BASE)).length, 7, 'id, run_attempt, status, conclusion, head_sha, path, event');
});

test('run fingerprint: a head_sha, path or event that changes while the pages are read refuses, on several pages and on one', async () => {
  const mutations: Record<string, (r: any) => any> = {
    head_sha: (r) => ({ ...r, head_sha: 'd'.repeat(40) }),
    path: (r) => ({ ...r, path: '.github/workflows/codeql.yml@refs/heads/main' }),
    event: (r) => ({ ...r, event: 'pull_request' }),
  };
  for (const [field, mutate] of Object.entries(mutations)) {
    for (const [shape, size, index, trigger] of [['several pages, first page', 150, 0, 2], ['several pages, last page', 150, 120, 2], ['one page', 10, 0, 1]] as const) {
      const list = noiseRuns(size).map((r) => ({ ...r, run_attempt: 1 }));
      const before = { id: list[index].id, run_attempt: list[index].run_attempt, status: list[index].status, conclusion: list[index].conclusion, length: list.length };
      const { get } = liveApi('workflow_runs', list, (n) => { if (n === trigger) list[index] = mutate(list[index]); });
      await assert.rejects(() => listWorkflowRuns(get, REPO, SHA), (e: Error) => CHANGED.test(e.message) && RETRY.test(e.message), `${field}, ${shape}`);
      assert.deepEqual({ id: list[index].id, run_attempt: list[index].run_attempt, status: list[index].status, conclusion: list[index].conclusion, length: list.length }, before, `${field}, ${shape}: only ${field} changed`);
    }
  }
});

test('run fingerprint: the run list helper passes runFingerprint, which now names head_sha, path and event, and the refusal leaks none of them', async () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /run\?\.head_sha, run\?\.path, run\?\.event\]/);
  const list = noiseRuns(10);
  const { get } = liveApi('workflow_runs', list, (n) => { if (n === 1) list[0] = { ...list[0], head_sha: 'e'.repeat(40) }; });
  const apiGet = createGet('https://api.example', 'secret-token-value', asFetch(get));
  await assert.rejects(() => listWorkflowRuns(apiGet, REPO, SHA), (e: Error) => {
    assert.match(e.message, CHANGED);
    assert.doesNotMatch(e.message, /secret-token-value|Bearer|eeeeeeee|aaaaaaaa|\.github\/workflows|push|head_sha|api\.example/);
    return true;
  });
});

// ---- Strict Windows steps: a malformed steps list or entry is refused, never skipped. ----

const OK_STEP = { name: WIN_STEP, conclusion: 'success' };
const windowsWith = (steps: unknown) => jobs().map((j) => (j.name.includes('windows') ? { ...j, steps } : j)) as Job[];
const MALFORMED_STEPS = /^the Windows job's steps list .+, so the evidence step cannot be trusted: test \(windows-latest, (22|24)\)$/;

test('strict steps: a Windows steps value that is not a list is refused on both Windows jobs, with a message that quotes no value', async () => {
  for (const value of ['steps', '', null, {}, { 0: OK_STEP }, 7, 0, true, false, NaN]) {
    const problems = jobProblems(windowsWith(value)) as string[];
    assert.equal(problems.length, 2, `both Windows jobs: ${String(value)}`);
    assert.ok(problems.every((p) => MALFORMED_STEPS.test(p) && p.includes('is not a list')), `${String(value)}: ${problems.join('|')}`);
    const r = await verifyCi(SHA, [run()], async () => windowsWith(value));
    assert.equal(r.ok, false, String(value));
    assert.equal(r.runId, null);
  }
});

test('strict steps: a malformed entry anywhere in a Windows steps list refuses it, even when a valid evidence step succeeded beside it', async () => {
  const entries: [string, unknown][] = [
    ['null', null],
    ['undefined', undefined],
    ['a string', 'Windows evidence (process tree, ACLs) must run, not skip'],
    ['a number', 7],
    ['a boolean', true],
    ['an array', [OK_STEP]],
    ['an object without a name', { conclusion: 'success' }],
    ['an object with a null name', { name: null, conclusion: 'success' }],
    ['an object with a numeric name', { name: 5, conclusion: 'success' }],
    ['an object with an object name', { name: { text: WIN_STEP }, conclusion: 'success' }],
    ['a step without a conclusion', { name: 'Checkout' }],
    ['a step with a numeric conclusion', { name: 'Checkout', conclusion: 0 }],
    ['a step with an object conclusion', { name: 'Checkout', conclusion: {} }],
    ['a step with a boolean conclusion', { name: 'Checkout', conclusion: false }],
  ];
  for (const [label, bad] of entries) {
    for (const steps of [[bad], [bad, OK_STEP], [OK_STEP, bad], [OK_STEP, { name: 'Checkout', conclusion: 'success' }, bad]]) {
      const problems = jobProblems(windowsWith(steps)) as string[];
      assert.equal(problems.length, 2, `${label} (${steps.length} entries): both Windows jobs`);
      assert.ok(problems.every((p) => MALFORMED_STEPS.test(p)), `${label}: ${problems.join('|')}`);
      assert.equal((await verifyCi(SHA, [run()], async () => windowsWith(steps))).ok, false, label);
    }
  }
});

test('strict steps: the malformed-steps refusal never reports a missing or failed evidence step instead, and is not hidden by one', () => {
  const problems = jobProblems(windowsWith([null, { name: WIN_STEP, conclusion: 'failure' }])) as string[];
  assert.equal(problems.length, 2);
  assert.ok(problems.every((p) => p.includes('steps list') && !p.includes('evidence step failure') && !p.includes('evidence step is missing')));
  const noEvidence = jobProblems(windowsWith([{ name: 'Checkout', conclusion: 'success' }, 'x'])) as string[];
  assert.ok(noEvidence.every((p) => p.includes('steps list') && !p.includes('is missing')));
});

test('strict steps: well-formed lists are still judged as before (success accepted; missing, skipped, failed and unfinished refused)', () => {
  assert.deepEqual(jobProblems(windowsWith([OK_STEP])), []);
  assert.deepEqual(jobProblems(windowsWith([{ name: 'Checkout', conclusion: 'success' }, OK_STEP, { name: 'Upload', conclusion: null }])), []);
  assert.deepEqual(jobProblems(windowsWith([{ ...OK_STEP, conclusion: 'success' }, { name: 'Windows evidence (second)', conclusion: 'success' }])), []);
  for (const [steps, text] of [[[], 'is missing'], [[{ ...OK_STEP, conclusion: 'skipped' }], 'skipped'], [[{ ...OK_STEP, conclusion: 'failure' }], 'failure'], [[{ ...OK_STEP, conclusion: null }], 'did not finish']] as const) {
    const problems = jobProblems(windowsWith(steps)) as string[];
    assert.equal(problems.length, 2);
    assert.ok(problems.every((p) => p.includes(text)), `${text}: ${problems.join('|')}`);
  }
  const absent = jobs().map((j) => (j.name.includes('windows') ? { name: j.name, status: j.status, conclusion: j.conclusion } : j)) as Job[];
  assert.ok((jobProblems(absent) as string[]).every((p) => p.startsWith('the Windows evidence step is missing')), 'no steps value at all is a missing evidence step');
});

test('strict steps: non-Windows jobs are not held to the Windows steps rule, and an unfinished or failed Windows job keeps its own message', () => {
  const list = jobs().map((j) => (j.name.includes('windows') ? j : { ...j, steps: 'not a list' as unknown as Job['steps'] }));
  assert.deepEqual(jobProblems(list), []);
  const failed = windowsWith('x').map((j) => (j.name === EXPECTED_JOBS[4] ? { ...j, conclusion: 'failure' } : j));
  const problems = jobProblems(failed) as string[];
  assert.ok(problems.includes(`job failure: ${EXPECTED_JOBS[4]}`));
  assert.ok(!problems.some((p) => p.includes(EXPECTED_JOBS[4]) && p.includes('steps list')), 'a failed job is reported as failed, not as malformed');
});

test('strict steps: stepsProblem is exact about the shape, and describes without quoting', () => {
  assert.equal(stepsProblem([]), null);
  assert.equal(stepsProblem([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: null }, { name: 'c', conclusion: 'x', number: 3, extra: {} }]), null);
  for (const bad of [undefined, null, 'a', 1, {}, [null], [1], [[]], [{}], [{ name: 'a' }], [{ name: 'a', conclusion: 1 }], [{ name: 1, conclusion: null }]]) {
    const problem = stepsProblem(bad);
    assert.equal(typeof problem, 'string', JSON.stringify(bad));
    assert.doesNotMatch(problem as string, /secret|Bearer/);
  }
});

test('strict steps: the job fingerprint never throws on malformed steps, tells malformed apart from empty, and notices a job turning malformed', async () => {
  const win = { id: 1, name: EXPECTED_JOBS[4], status: 'completed', conclusion: 'success' };
  for (const steps of ['x', null, {}, 7, [null], ['x'], [{ name: 5 }], [{ name: WIN_STEP }], [OK_STEP, null]]) {
    assert.doesNotThrow(() => jobFingerprint({ ...win, steps }), JSON.stringify(steps));
    assert.notEqual(jobFingerprint({ ...win, steps }), jobFingerprint({ ...win, steps: [] }), `${JSON.stringify(steps)} is not the same as no steps`);
    assert.notEqual(jobFingerprint({ ...win, steps }), jobFingerprint({ ...win, steps: [OK_STEP] }), JSON.stringify(steps));
  }
  assert.equal(jobFingerprint({ ...win, steps: [OK_STEP] }), jobFingerprint({ ...win, steps: [{ name: 'Checkout', conclusion: 'failure' }, OK_STEP] }), 'unrelated well-formed steps still do not count');
  assert.equal(jobFingerprint({ ...win }), jobFingerprint({ ...win, steps: [] }), 'no steps value and an empty list still match');
  // a Windows job whose steps turn malformed while the pages are read (a later page, and a single page)
  for (const [label, size, index] of [['later page', 126, 120], ['single page', 6, 4]] as const) {
    const list: any[] = size === 126 ? [...extraJobs(120), winJob(), ...extraJobs(5, 9000)] : withIds(jobs());
    const { get } = liveApi('jobs', list, (n) => { if (n === (size === 126 ? 2 : 1)) list[index] = { ...list[index], steps: [null, OK_STEP] }; });
    await assert.rejects(() => listRunJobs(get, REPO, 10), CHANGED, label);
  }
  // and a job that was malformed and becomes well-formed counts as a change as well
  const list2: any[] = [...extraJobs(120), winJob({ steps: [null] }), ...extraJobs(5, 9000)];
  const second = liveApi('jobs', list2, (n) => { if (n === 2) list2[120] = { ...list2[120], steps: [OK_STEP] }; });
  await assert.rejects(() => listRunJobs(second.get, REPO, 10), CHANGED);
});

test('strict steps: the gate script validates steps strictly and no longer filters with an optional chain', () => {
  const gate = fs.readFileSync('scripts/assert-ci-success.mjs', 'utf8');
  assert.match(gate, /export function stepsProblem\(steps\)/);
  assert.doesNotMatch(gate, /WINDOWS_STEP\.test\(s\?\.name \?\? ''\)/, 'a null or nameless entry is no longer coerced into a non-match');
  assert.doesNotMatch(gate, /Array\.isArray\(found\[0\]\.steps\) \? found\[0\]\.steps : \[\]/, 'a non-list steps value is no longer replaced by an empty list');
});

test('strict steps: through the live client, a Windows job with a malformed steps list refuses the whole gate', async () => {
  const six = withIds(windowsWith([OK_STEP, null]));
  const api = (path: string) => (path.includes('/jobs?') ? { jobs: six, total_count: six.length } : { workflow_runs: [run()], total_count: 1 });
  const get = createGet('https://api.example', 'tok', async (url: string) => { const u = new URL(url); return new Response(JSON.stringify(api(u.pathname + u.search)), { status: 200 }); });
  const r = await verifyCi(SHA, await listWorkflowRuns(get, REPO, SHA), async (id: number) => listRunJobs(get, REPO, id));
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /steps list/);
});
