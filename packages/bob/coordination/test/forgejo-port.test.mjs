import test from 'node:test';
import assert from 'node:assert/strict';
import { forgejoPort } from '../runtime/forgejo-port.mjs';

const repo = 'acme/bob', head = 'a'.repeat(40), merged = 'b'.repeat(40);
const origin = 'https://git.forgegraf.com';
const forgejo = { instanceUrl: origin, token: 'source-test', reviewToken: 'review-test' };
const pull = () => ({
  number: 7, html_url: origin + '/' + repo + '/pulls/7', state: 'open', merged: false, mergeable: true, draft: false, user: { id: 1 },
  head: { repo: { full_name: repo }, sha: head, ref: 'bob/test' },
  base: { repo: { full_name: repo }, ref: 'main' },
});
const vote = (extra = {}) => ({ id: 1, user: { id: 2 }, state: 'APPROVED', commit_id: head, stale: false, dismissed: false, ...extra });
const statusPath = 'GET /commits/' + head + '/status';
const status = (context = 'CI', value = 'success') => ({ sha: head, state: 'success', total_count: 1, statuses: [{ context, status: value }] });
const page = (data, count) => Response.json(data, { headers: { 'x-total-count': String(count) } });

function fixture(overrides = {}, credentials = forgejo) {
  const pr = pull(), calls = [], reviews = [];
  const handlers = {
    'GET /': () => ({ full_name: repo, default_branch: 'main' }),
    'GET /user': () => ({ id: 2 }),
    'GET /pulls': () => [pr],
    'GET /pulls/7': () => pr,
    'GET /pulls/7/reviews': () => reviews,
    'POST /pulls/7/reviews': () => { reviews.push(vote()); return vote(); },
    [statusPath]: () => status(),
    'POST /pulls/7/merge': () => {
      Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: merged });
      return new Response(null, { status: 200 });
    },
    ...overrides,
  };
  const fetch = async (url, options) => {
    const parsed = new URL(url), path = parsed.pathname === '/api/v1/user' ? '/user' : parsed.pathname.slice(('/api/v1/repos/' + repo).length) || '/';
    calls.push({ url, path, ...options, body: options.body && JSON.parse(options.body) });
    const result = await handlers[options.method + ' ' + path](Number(parsed.searchParams.get('page')));
    return result instanceof Response ? result : Response.json(result);
  };
  return { port: forgejoPort({ forgejo: credentials, fetch }), calls, pr, reviews };
}

test('branches, ancestry and concurrent PR creation use canonical Forgejo source routes', async () => {
  const fork = pull(); fork.number = 1; fork.head.repo.full_name = 'someone/bob';
  const other = pull(); other.number = 2; other.base.ref = 'dev';
  const { port, calls } = fixture({
    'GET /branches/bob%2Ftest': () => ({ name: 'bob/test', commit: { id: head } }),
    'GET /branches/missing': () => new Response(null, { status: 404 }),
    'POST /pulls': () => new Response(null, { status: 422 }),
    'GET /pulls': n => page(n === 1 ? [fork, other] : [pull()], 3),
    'GET /commits': () => [{ sha: merged }, { sha: head }],
  });
  assert.equal(await port.branchHead(repo, 'bob/test'), head);
  assert.equal(await port.branchHead(repo, 'missing'), null);
  assert.equal(await port.containsCommit(repo, merged, head), true);
  assert.deepEqual(await port.openPullRequest(repo, { head: 'bob/test', base: 'main', title: 'Title', body: 'Body' }),
    { number: 7, url: pull().html_url });
  assert(calls.every(call => call.url.startsWith(origin + '/api/v1/repos/' + repo) && call.redirect === 'manual'));
});

test('crossed repositories, branches, URLs and ambiguous PRs are refused', async () => {
  for (const change of [p => { p.base.repo.full_name = 'another/bob'; }, p => { p.head.repo.full_name = 'other/bob'; },
    p => { p.base.ref = 'dev'; }, p => { p.head.ref = 'bob/dev'; }, p => { p.html_url = 'https://example.org/pulls/7'; }]) {
    const { port, pr } = fixture();
    change(pr);
    await assert.rejects(port.pullRequest(repo, 7, 'bob/test'), { code: 'ForgeUnavailable' });
  }
  const { port } = fixture({ 'GET /pulls': () => [pull(), { ...pull(), number: 8 }] });
  await assert.rejects(port.findPullRequest(repo, 'bob/test', 'main'));
});

test('exact revision and complete successful status contexts required for every write', async () => {
  for (const [data, expected] of [
    [{ sha: '', state: '', statuses: null, total_count: 0 }, 'none'],
    [{ ...status(), sha: merged }, 'error'],
    [{ ...status(), total_count: 2 }, 'error'],
    [{ ...status(), statuses: [{ context: 'CI', status: 'success', sha: merged }] }, 'error'],
    [{ ...status(), statuses: [{ context: 'CI', status: 'success', url: origin + '/api/v1/repos/' + repo + '/statuses/' + merged }] }, 'error'],
    [{ ...status(), state: 'failure' }, 'failure'],
    [status('CI', 'cancelled'), 'failure'], [status('CI', 'pending'), 'pending'], [status('CI', 'skipped'), 'failure'],
    [status('CI', 'unknown'), 'pending'], [status(' ', 'success'), 'error'],
  ]) {
    const { port, calls, reviews } = fixture({ [statusPath]: () => data });
    assert.equal((await port.combinedStatus(repo, head)).state, expected);
    assert.equal((await port.approve(repo, 7, head)).approved, false);
    reviews.push(vote());
    assert.equal((await port.merge(repo, 7, head)).merged, false);
    assert(calls.every(c => c.method === 'GET'));
  }
});

test('status pages use global and page-local counts, rejecting duplicate, truncated and changing sets', async () => {
  for (const [second, count, expected] of [
    [status('build'), 2, 'success'], [status('build', 'failure'), 2, 'failure'], [status('CI'), 2, 'error'],
    [status('build'), 3, 'error'], [{ ...status(), statuses: [], total_count: 0 }, 2, 'error'],
  ]) {
    const { port } = fixture({ [statusPath]: n => n === 1 ? page(status(), 2) : page(second, count) });
    assert.equal((await port.combinedStatus(repo, head)).state, expected);
  }
});

test('review and merge verify independent identities, current status and empty-body merge readback', async () => {
  const { port, calls } = fixture();
  assert.deepEqual(await port.approve(repo, 7, head), { approved: true });
  assert.deepEqual(await port.merge(repo, 7, head), { merged: true, mergeSha: merged });
  const [review, merge] = calls.filter(c => c.method !== 'GET');
  assert.equal(review.headers.authorization, 'token review-test');
  assert.deepEqual(review.body, { event: 'APPROVED', commit_id: head });
  assert.equal(merge.headers.authorization, 'token source-test');
  assert.deepEqual(merge.body, { Do: 'merge', head_commit_id: head, delete_branch_after_merge: false });
  assert.equal(calls.filter(c => c.path.endsWith('/status')).length, 2);
});

test('author credentials, missing or contested votes cannot approve or merge', async () => {
  for (const credentials of [{ ...forgejo, reviewToken: undefined }, { ...forgejo, reviewToken: forgejo.token }, forgejo]) {
    for (const votes of [[], [vote({ user: { id: 1 } })], [vote({ commit_id: merged })], [vote({ stale: true })],
      [vote({ dismissed: true })], [vote({ dismissed: true, id: 2 }), vote()], [vote(), vote({ state: 'REQUEST_CHANGES', user: { id: 3 }, id: 2 })]]) {
      const { port, calls } = fixture({
        'GET /pulls/7/reviews': n => page(votes.slice(n - 1, n), votes.length),
        'GET /user': () => ({ id: 1 }),
      }, credentials);
      assert.equal((await port.approve(repo, 7, head)).approved, false);
      assert.equal((await port.merge(repo, 7, head)).merged, false);
      assert(calls.every(c => c.method === 'GET'));
    }
  }
});

test('existing independent approval works without a review token, even when the merge is refused', async () => {
  const { port, calls, reviews } = fixture({ 'POST /pulls/7/merge': () => new Response(null, { status: 409 }) },
    { ...forgejo, reviewToken: undefined });
  reviews.push(vote());
  assert.deepEqual(await port.approve(repo, 7, head), { approved: true });
  assert.equal((await port.merge(repo, 7, head)).merged, false);
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.path), ['/pulls/7/merge']);
});

test('missing approval readback, stale merge readback, drafts and moved heads fail closed', async () => {
  const { port, reviews, pr } = fixture({
    'POST /pulls/7/reviews': () => vote(),
    'POST /pulls/7/merge': () => new Response(null, { status: 204 }),
  });
  assert.equal((await port.approve(repo, 7, head)).approved, false);
  reviews.push(vote());
  assert.equal((await port.merge(repo, 7, head)).merged, false);
  for (const patch of [{ draft: true }, { draft: false, head: { ...pr.head, sha: merged } }]) {
    Object.assign(pr, patch);
    assert.equal((await port.approve(repo, 7, head)).approved, false);
    assert.equal((await port.merge(repo, 7, head)).merged, false);
  }
});

test('only the configured HTTPS host is accepted, credentials never follow redirects or leak in errors', async () => {
  for (const instanceUrl of ['https://git.forgegraf.com.example.org', 'http://git.forgegraf.com', origin + '/extra', 'https://example.org']) {
    assert.throws(() => fixture({}, { ...forgejo, instanceUrl }), { code: 'ForgeUnavailable' });
  }
  for (const read of [() => { throw Error('private'); }, () => new Response('private'),
    () => new Response('private', { status: 302, headers: { location: 'https://elsewhere.example' } })]) {
    const { port, calls } = fixture({ 'GET /': read });
    await assert.rejects(port.defaultBranch(repo), e => e.code === 'ForgeUnavailable' && !e.message.includes('private'));
    assert.equal(calls.length, 1);
  }
  const { port, calls } = fixture();
  await assert.rejects(port.defaultBranch('../bob'));
  await assert.rejects(port.branchHead(repo, '../branches'));
  assert.equal(calls.length, 0);
});

test('close verifies state, comments are best effort and missing PRs return NotFound', async () => {
  const { port } = fixture({
    'PATCH /pulls/7': () => ({ number: 7, state: 'closed', merged: false }),
    'POST /issues/7/comments': () => new Response('private', { status: 403 }),
    'GET /pulls/8': () => new Response(null, { status: 404 }),
  });
  assert.deepEqual(await port.closePullRequest(repo, 7, 'archive'), { comment: 'skipped (HTTP 403)' });
  await assert.rejects(port.pullRequest(repo, 8), { code: 'NotFound' });
});
