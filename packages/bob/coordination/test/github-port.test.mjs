import test from 'node:test';
import assert from 'node:assert/strict';
import { githubPort } from '../runtime/github-port.mjs';

const repo = 'acme/bob', head = 'a'.repeat(40), merged = 'b'.repeat(40);
const github = { token: 'source-test', reviewToken: 'review-test' };
const pull = () => ({
  number: 7, state: 'open', merged: false, mergeable: true, draft: false, user: { id: 1 },
  head: { repo: { full_name: repo }, sha: head, ref: 'bob/test' },
  base: { repo: { full_name: repo }, ref: 'main' },
});
const vote = () => ({ user: { id: 2 }, state: 'APPROVED', commit_id: head });

function fixture(overrides = {}, credentials = github) {
  const pr = pull(), calls = [], reviews = [];
  const handlers = {
    'GET /': () => ({ full_name: repo, default_branch: 'main' }),
    'GET /pulls': () => [pr],
    'GET /pulls/7': () => pr,
    'GET /pulls/7/reviews': () => reviews,
    'POST /pulls/7/reviews': () => { reviews.push(vote()); return vote(); },
    ['GET /commits/' + head + '/status']: () => ({ sha: head, state: 'pending', total_count: 0, statuses: [] }),
    ['GET /commits/' + head + '/check-runs']: () => ({ total_count: 1, check_runs: [{ head_sha: head, status: 'completed', conclusion: 'success' }] }),
    'PUT /pulls/7/merge': () => {
      Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: merged });
      return { merged: true, sha: merged };
    },
    ...overrides,
  };
  const fetch = async (url, options) => {
    const parsed = new URL(url), path = parsed.pathname.slice(('/repos/' + repo).length) || '/';
    calls.push({ url, path, ...options, body: options.body && JSON.parse(options.body) });
    const result = await handlers[options.method + ' ' + path]();
    return result instanceof Response ? result : Response.json(result);
  };
  return { port: githubPort({ github: credentials, fetch }), calls, pr, reviews };
}

test('branch, compare and PR creation race stay on GitHub and select only the matching head', async () => {
  const fork = pull(); fork.head.repo.full_name = 'someone/bob';
  const other = pull(); other.base.ref = 'dev';
  const { port, calls } = fixture({
    'GET /branches/bob%2Ftest': () => ({ name: 'bob/test', commit: { sha: head } }),
    'GET /branches/missing': () => new Response(null, { status: 404 }),
    'POST /pulls': () => new Response(null, { status: 422 }),
    'GET /pulls': () => [fork, other, pull()],
    ['GET /compare/' + head + '...' + merged]: () => ({ base_commit: { sha: head }, merge_base_commit: { sha: head }, status: 'ahead' }),
  });
  assert.equal(await port.branchHead(repo, 'bob/test'), head);
  assert.equal(await port.branchHead(repo, 'missing'), null);
  assert.equal(await port.containsCommit(repo, merged, head), true);
  assert.deepEqual(await port.openPullRequest(repo, { head: 'bob/test', base: 'main', title: 'Title', body: 'Body' }),
    { number: 7, url: 'https://github.com/acme/bob/pull/7' });
  assert(calls.every(call => call.url.startsWith('https://api.github.com/repos/acme/bob/') &&
    call.headers.authorization === 'Bearer source-test' && call.redirect === 'manual'));
});

test('wrong repo, branch, ref and PR number fail before any write', async () => {
  const { port, pr, calls } = fixture();
  await assert.rejects(port.branchHead('../other', 'test'));
  await assert.rejects(port.branchHead(repo, '..'));
  assert.equal(calls.length, 0);
  await assert.rejects(port.pullRequest(repo, 7, 'bob/different'));
  pr.html_url = 'https://github.com/acme/another/pull/7';
  await assert.rejects(port.pullRequest(repo, 7));
  delete pr.html_url;
  pr.number = 8;
  await assert.rejects(port.pullRequest(repo, 7));
  pr.number = 7;
  pr.head.repo.full_name = 'other/bob';
  await assert.rejects(port.closePullRequest(repo, 7, 'superseded'));
  assert(calls.every(c => c.method === 'GET'));
});

test('an absent, stale, incomplete or pending CI signal cannot certify the head', async () => {
  const run = { head_sha: head, status: 'completed', conclusion: 'success' };
  const legacy = { sha: head, state: 'success', total_count: 1, statuses: [{ state: 'success' }] };
  for (const [statuses, runs, n, expected] of [
    [legacy, [run], 1, 'success'],
    [legacy, [], 0, 'success'],
    [{ ...legacy, statuses: [], total_count: 0 }, [], 0, 'none'],
    [{ ...legacy, statuses: [{ state: 'pending' }] }, [run], 1, 'pending'],
    [{ ...legacy, sha: merged }, [run], 1, 'error'],
    [{ ...legacy, statuses: [{ state: 'success', sha: merged }] }, [run], 1, 'error'],
    [{ ...legacy, statuses: [], total_count: 0, state: 'failure' }, [run], 1, 'failure'],
    [{ ...legacy, total_count: 2 }, [run], 1, 'error'],
    [legacy, [{ ...run, head_sha: merged }], 1, 'error'],
    [legacy, [run], 2, 'error'],
    [legacy, [{ ...run, status: 'queued' }], 1, 'pending'],
    [legacy, [{ ...run, conclusion: 'cancelled' }], 1, 'failure'],
    [legacy, [{ ...run, conclusion: 'skipped' }], 1, 'failure'],
  ]) {
    const { port } = fixture({
      ['GET /commits/' + head + '/status']: () => statuses,
      ['GET /commits/' + head + '/check-runs']: () => ({ check_runs: runs, total_count: n }),
    });
    assert.equal((await port.combinedStatus(repo, head)).state, expected);
  }
});

test('approval and merge use independent authorizations and verify both returned commits', async () => {
  const { port, calls } = fixture();
  assert.deepEqual(await port.approve(repo, 7, head), { approved: true });
  assert.deepEqual(await port.merge(repo, 7, head), { merged: true, mergeSha: merged });
  const [review, merge] = calls.filter(c => c.method !== 'GET');
  assert.equal(review.headers.authorization, 'Bearer review-test');
  assert.deepEqual(review.body, { event: 'APPROVE', commit_id: head });
  assert.equal(merge.headers.authorization, 'Bearer source-test');
  assert.deepEqual(merge.body, { sha: head, merge_method: 'merge' });
});

test('missing, author, stale, dismissed or contested reviews stop merges', async () => {
  for (const votes of [[], [{ ...vote(), user: { id: 1 } }], [{ ...vote(), commit_id: merged }],
    [vote(), { ...vote(), state: 'DISMISSED' }], [vote(), { ...vote(), state: 'CHANGES_REQUESTED', user: { id: 3 } }]]) {
    const { port, calls } = fixture({ 'GET /pulls/7/reviews': () => votes }, { token: github.token });
    assert.equal((await port.approve(repo, 7, head)).approved, false);
    assert.equal((await port.merge(repo, 7, head)).merged, false);
    assert(calls.every(c => c.method === 'GET'));
  }
});

test('missing approval readback, stale merge readback and moved head fail closed', async () => {
  const { port, reviews, pr } = fixture({
    'POST /pulls/7/reviews': () => vote(),
    'PUT /pulls/7/merge': () => ({ merged: true, sha: merged }),
  });
  assert.equal((await port.approve(repo, 7, head)).approved, false);
  reviews.push(vote());
  assert.equal((await port.merge(repo, 7, head)).merged, false);
  pr.head.sha = merged;
  assert.equal((await port.approve(repo, 7, head)).approved, false);
  assert.equal((await port.merge(repo, 7, head)).merged, false);
});

test('close is verified, comments are best-effort and errors never echo transport data', async () => {
  const { port } = fixture({
    'PATCH /pulls/7': () => ({ number: 7, state: 'closed', merged: false }),
    'POST /issues/7/comments': () => new Response('private', { status: 403 }),
  });
  assert.deepEqual(await port.closePullRequest(repo, 7, 'archive'), { comment: 'skipped (HTTP 403)' });
  for (const read of [() => { throw Error('private'); }, () => new Response('private'),
    () => new Response('private', { status: 302, headers: { location: 'https://elsewhere.example' } })]) {
    const { port, calls } = fixture({ 'GET /': read });
    await assert.rejects(port.defaultBranch(repo), e => e.code === 'ForgeUnavailable' && !e.message.includes('private'));
    assert.equal(calls.length, 1);
  }
});
