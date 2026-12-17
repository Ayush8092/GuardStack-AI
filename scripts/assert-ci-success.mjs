// Release gate: refuses to publish unless the CI workflow succeeded for the EXACT tagged commit.
//
// "The commit is an ancestor of main" and "the Linux-side npm lifecycle checks pass" are not enough: the lifecycle checks run on one
// operating system only, and an ancestor of main may never have passed (or even run) the six-job matrix. This script asks the GitHub
// API for the runs of .github/workflows/ci.yml whose head_sha is the tagged commit and requires one run that
//   - is the NEWEST eligible run for the commit (a later failed run overrides an earlier success; a re-run that succeeds overrides an earlier failure);
//   - was a push or manual (workflow_dispatch) run: a pull_request run checks out a merge commit, not this commit;
//   - completed with conclusion "success";
//   - has all six matrix jobs (ubuntu, macOS, Windows x Node 22, 24) concluded "success" in their latest attempt;
//   - on each Windows job, has the "Windows evidence" step concluded "success" (the evidence gate ran and passed, it was not skipped).
// GitHub's run path may carry an "@<ref>" suffix (".github/workflows/ci.yml@refs/heads/main"); only the file part is compared, and it must be exact.
// Any other answer, including an API error, is a refusal. It never publishes anything and writes nothing.
// Both list endpoints are read to the end, page by page (100 per page, GitHub's maximum). A page that fails, a response without the expected
// list, a count that disagrees with what was collected, a page that repeats earlier results, or more pages than MAX_PAGES all refuse: an
// incomplete list is never treated as the whole list. GitHub caps a head_sha-filtered run search at 1,000 results; beyond that the reported
// total_count exceeds what can be read, and the gate refuses rather than judge a truncated list.
// Page-number pagination is not a snapshot: a run that lands while the pages are read shifts every later result, and the newest run could be
// missed, and a change on a later page would go unseen by a check of page 1 alone. So once the last page has been read, EVERY page is read
// again, in order, and each must match the first read (same results in the same order, same total_count); a list that fits on ONE page is
// read twice as well. If any page differs, this invocation refuses with a retry message. It never retries on its own: a later workflow
// re-run verifies again from scratch.
// Every page of one read must also report the same, well-formed total_count; with the real client (createGet) one must be reported at all.
//
// What this does NOT guarantee (the GitHub API offers no snapshot to read from):
//   - The list is not guaranteed to be an atomic snapshot of the API, however many pages it has. Every page, a single page included, is read
//     twice, which narrows the window; it does not close it, and a change that happens and reverts between the two passes, or lands after the
//     second pass, is not seen.
//   - The jobs are fetched after the runs, so a run created in between is not seen; nor is anything that changes after the gate returns.
//   - A fetch has no timeout of its own; a stalled connection ends with the CI job, and nothing is published.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo GITHUB_SHA=<commit> node scripts/assert-ci-success.mjs
//
// The job names are GitHub's default for a matrix job without a "name:", "test (<os>, <node>)". Nothing here has been run against the
// real GitHub API: see docs/release-verification.md.

import { pathToFileURL } from 'node:url';

export const CI_WORKFLOW = 'ci.yml';
export const CI_WORKFLOW_PATH = `.github/workflows/${CI_WORKFLOW}`;
export const EXPECTED_JOBS = ['ubuntu-latest', 'macos-latest', 'windows-latest'].flatMap((os) => [22, 24].map((node) => `test (${os}, ${node})`));
export const WINDOWS_STEP = /^Windows evidence\b/;
export const PAGE_SIZE = 100;
// Safety bound so a misbehaving API can never loop forever. 50 pages x 100 is 5,000 results, far above GitHub's 1,000-result search cap.
export const MAX_PAGES = 50;

// How a result is told apart when the pages are read again: its id (a run or job always has one), or its whole text when it has none.
function defaultFingerprint(item) {
  return String(item?.id ?? JSON.stringify(item));
}

// Reads every page once more, in order, and refuses unless each is the page that was read the first time: the same results in the same order
// (as told apart by `fingerprint`) and the same total_count. `pages[i]` holds what page i + 1 looked like on the first read. It stops at the
// first difference. The messages name no ids, counts, tokens or response content.
async function assertPagesUnchanged(getPage, key, pages, fingerprint) {
  for (let i = 0; i < pages.length; i++) {
    const body = await getPage(i + 1);
    const batch = body?.[key];
    if (!Array.isArray(batch)) throw new Error(`GitHub API consistency re-read of page ${i + 1} has no "${key}" list`);
    if (batch.map(fingerprint).join('\n') !== pages[i].signature || !Object.is(body.total_count, pages[i].total)) {
      throw new Error(`GitHub API "${key}" changed while it was being read (a new result appeared or a page is different), so the list may be stale; refusing to publish on it. Nothing was retried: re-run the publish workflow to verify again.`);
    }
  }
}

// The total_count every page of one read must agree on. `pages[i].total` is what page i + 1 reported on the first read. A total is trusted only if
// it is a non-negative integer, only if EVERY page reports the same one (a list that grows or shrinks while it is read changes it), and, when
// `requireTotal` is set, only if it is present at all. A page that carries one while another does not is refused in every mode. Returns the
// agreed total, or undefined when no page reported one (allowed only without `requireTotal`). The messages quote no values.
function agreedTotal(key, pages, requireTotal) {
  for (const { total } of pages) {
    if (total !== undefined && !(Number.isSafeInteger(total) && total >= 0)) throw new Error(`GitHub API "${key}" reported a malformed total_count; refusing to trust the pagination`);
  }
  const reporting = pages.filter((p) => p.total !== undefined).length;
  if (reporting > 0 && reporting < pages.length) throw new Error(`GitHub API "${key}" reported a total_count on some pages but not on others; refusing to trust the pagination`);
  if (new Set(pages.map((p) => p.total)).size > 1) throw new Error(`GitHub API "${key}" reported different total_count values on different pages (the list changed while it was being read, or the response is inconsistent); refusing to publish on it. Nothing was retried: re-run the publish workflow to verify again.`);
  if (reporting === 0 && requireTotal) throw new Error(`GitHub API "${key}" reported no total_count, so a truncated list could not be detected; refusing to trust the pagination`);
  return pages[0].total;
}

// Reads every page of a GitHub list endpoint. `getPage(page)` resolves to the parsed JSON body of that page (1-based) and rejects on an API
// error. `key` names the array in the body ("workflow_runs", "jobs"). Pagination stops at the first page with fewer than `perPage` items (an
// empty page included). Anything that could mean an incomplete or looping read throws, so the caller refuses publication:
//   - the body has no array under `key`;
//   - a non-empty page contributes nothing new (the API ignores `page`, or answers the same page again);
//   - more than `maxPages` pages are needed;
//   - the pages do not all report the same, well-formed `total_count` (see agreedTotal), or none does while `requireTotal` is set;
//   - that single agreed `total_count` is larger than the number of results collected (truncated or shifted results).
// Items that carry an `id` and reappear on a later page (results shifting while a new run lands) are kept once.
// With `recheckFirstPage` (the list helpers below set it; the name is kept from when only page 1 was re-read, it now covers EVERY page), a read
// ends by reading pages 1..N again, in order, a single-page read included: if any page's results, as told apart by `fingerprint(item)` and compared
// in the order read, or its `total_count`, differ from the first read, the list changed while it was being read and this throws (a failing or
// malformed re-read throws too). Nothing here retries.
export async function fetchAllPages(getPage, { key, perPage = PAGE_SIZE, maxPages = MAX_PAGES, recheckFirstPage = false, fingerprint = defaultFingerprint, requireTotal = false } = {}) {
  const items = [];
  const seen = new Set();
  const pages = []; // what each page looked like on the first read, for the re-read
  for (let page = 1; page <= maxPages; page++) {
    const body = await getPage(page);
    const batch = body?.[key];
    if (!Array.isArray(batch)) throw new Error(`GitHub API page ${page} has no "${key}" list`);
    pages.push({ signature: batch.map(fingerprint).join('\n'), total: body.total_count });
    let added = 0;
    for (const item of batch) {
      const id = item?.id;
      if (id !== undefined && id !== null) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      items.push(item);
      added++;
    }
    if (batch.length > 0 && added === 0) throw new Error(`GitHub API page ${page} repeated results already read; refusing to trust the pagination`);
    if (batch.length < perPage) {
      // The consistency check comes first: a list that shifted while it was read also looks truncated, and "changed, retry" is the true cause.
      if (recheckFirstPage) await assertPagesUnchanged(getPage, key, pages, fingerprint);
      const total = agreedTotal(key, pages, requireTotal);
      if (total !== undefined && items.length < total) throw new Error(`GitHub API reported ${total} "${key}" but only ${items.length} could be read; the list is incomplete`);
      return items;
    }
  }
  throw new Error(`GitHub API "${key}" needs more than ${maxPages} pages of ${perPage}; the list cannot be read completely`);
}

// All workflow runs of the CI workflow for `sha`. `get(path)` resolves to parsed JSON and rejects on an API error.
export function listWorkflowRuns(get, repo, sha) {
  return fetchAllPages((page) => get(`/repos/${repo}/actions/workflows/${CI_WORKFLOW}/runs?head_sha=${encodeURIComponent(sha)}&per_page=${PAGE_SIZE}&page=${page}`), { key: 'workflow_runs', recheckFirstPage: true, fingerprint: runFingerprint, requireTotal: get.requireTotalCount === true });
}

// A run is told apart by id, attempt, status, conclusion, head_sha, path and event, so a re-run (same id, new run_attempt), a state change, or a run
// whose commit, workflow file or trigger differs while the pages are read counts as a change even when the ids and the total_count stay the same.
// A fixed-order JSON array keeps a value that contains a separator from making two different states look alike. These strings are only compared,
// never logged.
export const runFingerprint = (run) => JSON.stringify([run?.id, run?.run_attempt, run?.status, run?.conclusion, run?.head_sha, run?.path, run?.event]);

// A job is told apart by id, name, status and conclusion, plus the name and conclusion of its Windows evidence step(s) when it has any, so a job
// whose identity (name) or evidence step changes while the pages are read counts as a change even when its id and state do not. A steps value that
// is not a list, or a list with a malformed entry, has its own fingerprint (it never throws here: jobProblems refuses such a job), so a job whose steps
// turn malformed, or well-formed again, while the pages are read counts as a change too.
export const jobFingerprint = (job) => JSON.stringify([
  job?.id,
  job?.name,
  job?.status,
  job?.conclusion,
  evidenceFingerprint(job?.steps),
]);

// The part of a job fingerprint that comes from `steps`: the Windows evidence steps as [name, conclusion] pairs; "absent" for no steps value;
// "malformed" for anything stepsProblem refuses. A malformed value is never reduced to an empty list, so it cannot look like a job without steps.
function evidenceFingerprint(steps) {
  if (steps === undefined) return [];
  if (stepsProblem(steps) !== null) return 'malformed';
  return steps.filter((s) => WINDOWS_STEP.test(s.name)).map((s) => [s.name, s.conclusion]);
}

// Strict check of a job's `steps` value. Returns null when it is a list whose every entry is an object with a string `name` and a `conclusion` that is a
// string or null (GitHub's documented shape); otherwise a short description of what is wrong. `undefined` (no steps at all) is NOT malformed here: it is
// reported as a missing evidence step. Nothing is ever skipped or dropped silently: one bad entry makes the whole list untrustworthy.
export function stepsProblem(steps) {
  if (!Array.isArray(steps)) return 'is not a list';
  for (const s of steps) {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) return 'has an entry that is not an object';
    if (typeof s.name !== 'string') return 'has an entry without a string name';
    if (s.conclusion !== null && typeof s.conclusion !== 'string') return 'has an entry whose conclusion is neither a string nor null';
  }
  return null;
}

// All jobs of the latest attempt of one run.
export function listRunJobs(get, repo, runId) {
  return fetchAllPages((page) => get(`/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=${PAGE_SIZE}&page=${page}`), { key: 'jobs', recheckFirstPage: true, fingerprint: jobFingerprint, requireTotal: get.requireTotalCount === true });
}

// The GET helper used by the gate: a non-2xx answer throws. `fetchImpl` is injectable for tests; it defaults to Node's built-in fetch.
// The returned function is marked `requireTotalCount`: GitHub documents total_count on both list endpoints, so a response from the real API
// that carries none on any page is not trusted (the list helpers pass that on as `requireTotal`; a plain fake client without the mark is not
// held to it). A total_count that is malformed, or that differs between pages, is refused whether or not the mark is set.
export function createGet(api, token, fetchImpl = fetch) {
  const get = async (path) => {
    const response = await fetchImpl(`${api}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!response.ok) throw new Error(`GitHub API ${path} answered ${response.status}`);
    return response.json();
  };
  get.requireTotalCount = true;
  return get;
}

// The jobs of one run: an empty list means every expected job exists exactly once and succeeded.
export function jobProblems(jobs) {
  const problems = [];
  for (const name of EXPECTED_JOBS) {
    const found = jobs.filter((j) => j.name === name);
    if (found.length === 0) problems.push(`job did not run: ${name}`);
    else if (found.length > 1) problems.push(`job appears more than once: ${name}`);
    else if (found[0].conclusion !== 'success') problems.push(`job ${found[0].conclusion ?? found[0].status ?? 'did not finish'}: ${name}`);
    else if (name.includes('windows')) {
      // A malformed steps list (not a list, or any entry that is not an object with a string name and a string-or-null conclusion) is refused, never
      // filtered or skipped: dropping a bad entry could hide an evidence step that did not succeed.
      const steps = found[0].steps;
      const malformed = steps === undefined ? null : stepsProblem(steps);
      if (malformed !== null) problems.push(`the Windows job's steps list ${malformed}, so the evidence step cannot be trusted: ${name}`);
      else {
        // EVERY step that matches must have succeeded: checking only the first would let a later one that did not succeed go unseen.
        const evidence = (steps ?? []).filter((s) => WINDOWS_STEP.test(s.name));
        const unsuccessful = evidence.find((s) => s.conclusion !== 'success');
        if (evidence.length === 0) problems.push(`the Windows evidence step is missing: ${name}`);
        else if (unsuccessful) problems.push(`the Windows evidence step ${unsuccessful.conclusion ?? 'did not finish'}: ${name}`);
      }
    }
  }
  for (const job of jobs) if (!EXPECTED_JOBS.includes(job.name)) problems.push(`unexpected job (the matrix changed; update this gate): ${job.name}`);
  return problems;
}

// GitHub reports a workflow run's `path` as the workflow file, optionally followed by "@<ref>", e.g. ".github/workflows/ci.yml@main" or
// ".github/workflows/ci.yml@refs/heads/main". Returns the file part only, or null when the value is not a string or the ref suffix is empty.
export function workflowFilePath(path) {
  if (typeof path !== 'string') return null;
  const at = path.indexOf('@');
  if (at === -1) return path;
  return at === path.length - 1 ? null : path.slice(0, at);
}

// Runs that could be evidence for `sha`: this exact workflow file (the ref suffix is ignored, the file path must match exactly), this exact
// commit, a kind of run that checks out this commit.
export function candidateRuns(runs, sha) {
  return runs.filter((r) => r.head_sha === sha && workflowFilePath(r.path) === CI_WORKFLOW_PATH && (r.event === 'push' || r.event === 'workflow_dispatch'));
}

// Policy: the NEWEST eligible run for the commit decides. An older failed run followed by a newer successful one (a re-run) is accepted; an
// older successful run followed by a newer failed, cancelled or unfinished run is refused, because the latest word on the commit is not a pass.
// `jobsOf(runId)` returns the jobs of that run. Returns { ok, problems, runId }.
export async function verifyCi(sha, runs, jobsOf) {
  const eligible = candidateRuns(runs, sha);
  // "Newest" is decided by run id. An eligible run without a usable id would make that order undefined (a comparison with NaN), so refuse.
  if (eligible.some((r) => !Number.isSafeInteger(r.id) || r.id <= 0)) return { ok: false, runId: null, problems: [`an eligible ${CI_WORKFLOW} run for commit ${sha} has no usable id, so the newest run cannot be determined`] };
  const candidates = eligible.sort((a, b) => b.id - a.id);
  if (candidates.length === 0) return { ok: false, runId: null, problems: [`no ${CI_WORKFLOW} run (push or manual) exists for commit ${sha}; wait for CI to finish on this commit, or push it to main first`] };
  const run = candidates[0];
  const problems = [];
  if (run.status !== 'completed') problems.push(`run ${run.id} has not completed (status ${run.status})`);
  else if (run.conclusion !== 'success') problems.push(`run ${run.id} concluded ${run.conclusion}`);
  else problems.push(...jobProblems(await jobsOf(run.id)).map((p) => `run ${run.id}: ${p}`));
  if (problems.length === 0) return { ok: true, runId: run.id, problems: [] };
  if (candidates.length > 1) problems.push(`run ${run.id} is the newest eligible run and decides; ${candidates.length - 1} older run(s) were not considered`);
  return { ok: false, runId: null, problems };
}

async function main() {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha } = process.env;
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  if (!token || !repo || !sha) {
    console.error('GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA are required.');
    process.exit(2);
  }
  const get = createGet(api, token);
  const runs = await listWorkflowRuns(get, repo, sha);
  const result = await verifyCi(sha, runs, (id) => listRunJobs(get, repo, id));
  if (!result.ok) {
    console.error(`CI has not succeeded for ${sha}; refusing to publish:`);
    for (const p of result.problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.error(`CI run ${result.runId} succeeded for ${sha}: all ${EXPECTED_JOBS.length} matrix jobs passed and the Windows evidence step ran.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Could not verify CI, so publishing is refused: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
