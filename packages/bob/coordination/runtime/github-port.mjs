/** GitHub repository operations for Bob coordination. Delivery credentials and
 * services are deliberately outside this port. Never expose transport details,
 * API response bodies or credentials in the worker's persisted errors. */
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const ref = value => typeof value === 'string' && !!value && !value.includes('..') && !/[\s?:#\\]/.test(value) && !value.split('/').some(part => !part || part.startsWith('.'));
const matches = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const positive = n => Number.isSafeInteger(n) && n > 0;

function unavailable(message, status) {
  return Object.assign(new Error('GitHub ' + message), { code: status === 404 ? 'NotFound' : 'ForgeUnavailable', status });
}
function requireValue(valid) {
  if (!valid) throw unavailable('source identity or response is invalid');
}

export function githubPort({ github, fetch: transport = globalThis.fetch, timeoutMs = 15_000 }) {
  const token = value => typeof value === 'string' && /^[!-~]+$/.test(value);
  requireValue(token(github?.token) && (github.reviewToken === undefined || token(github.reviewToken)));
  async function request(repo, path, { method = 'GET', body, auth = github.token, allow = [] } = {}) {
    requireValue(typeof repo === 'string' && /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !/^\.{1,2}$/.test(repo.split('/')[1]));
    let response;
    try {
      response = await transport('https://api.github.com/repos/' + repo + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: 'Bearer ' + auth, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
          ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch { throw unavailable('request failed'); }
    if (!response.ok) {
      if (allow.includes(response.status)) return { refused: response.status };
      throw unavailable('HTTP ' + response.status, response.status);
    }
    try { return await response.json(); }
    catch { throw unavailable('invalid JSON'); }
  }

  async function defaultBranch(repo) {
    const result = await request(repo, '');
    requireValue(matches(result?.full_name, repo) && ref(result.default_branch));
    return result.default_branch;
  }
  const sameRepo = (pr, repo) => matches(pr?.head?.repo?.full_name, repo) && matches(pr?.base?.repo?.full_name, repo);
  const sameBranches = (pr, repo, head, base) => sameRepo(pr, repo) && pr.head.ref === head && pr.base.ref === base && pr.state === 'open';
  const link = (repo, pr) => {
    const url = 'https://github.com/' + repo + '/pull/' + pr.number;
    requireValue(positive(pr.number) && (pr.html_url === undefined || matches(pr.html_url, url)));
    return { number: pr.number, url };
  };
  async function findPullRequest(repo, branch, base) {
    requireValue(ref(branch) && ref(base));
    const query = new URLSearchParams({ state: 'open', head: repo.split('/')[0] + ':' + branch, base, per_page: '100' });
    const prs = await request(repo, '/pulls?' + query);
    requireValue(Array.isArray(prs) && prs.length < 100);
    const candidates = prs.filter(pr => sameBranches(pr, repo, branch, base));
    requireValue(candidates.length < 2);
    return candidates.length ? link(repo, candidates[0]) : null;
  }
  async function readPull(repo, number, branch) {
    requireValue(positive(number));
    const pr = await request(repo, '/pulls/' + number);
    requireValue(sameRepo(pr, repo) && pr.number === number && ref(pr.head.ref) && sha(pr.head.sha) &&
      (branch === undefined || pr.head.ref === branch) && pr.base.ref === await defaultBranch(repo) &&
      (pr.state === 'open' || pr.state === 'closed') && typeof pr.merged === 'boolean' &&
      (!pr.merged || (pr.state === 'closed' && sha(pr.merge_commit_sha))));
    link(repo, pr);
    return pr;
  }

  // Actions generally report check runs alone. An empty legacy status list has
  // GitHub state pending and is allowed only when actual check runs exist.
  async function combinedStatus(repo, revision) {
    requireValue(sha(revision));
    const path = '/commits/' + revision;
    const [legacy, checks] = await Promise.all([
      request(repo, path + '/status?per_page=100'),
      request(repo, path + '/check-runs?filter=latest&per_page=100'),
    ]);
    const statuses = legacy?.statuses, runs = checks?.check_runs;
    if (legacy?.sha !== revision || !Array.isArray(statuses) || !Array.isArray(runs) ||
        statuses.length !== legacy.total_count || runs.length !== checks.total_count ||
        statuses.some(status => !status || (status.sha !== undefined && status.sha !== revision)) ||
        runs.some(run => run?.head_sha !== revision)) return { state: 'error', total: 0 };
    const total = statuses.length + runs.length;
    if (!total) return { state: 'none', total };
    if (['error', 'failure'].includes(legacy.state) || statuses.some(s => ['error', 'failure'].includes(s.state)) ||
        runs.some(run => run.status === 'completed' && run.conclusion !== 'success')) return { state: 'failure', total };
    const green = (statuses.length ? legacy.state === 'success' && statuses.every(s => s.state === 'success') : legacy.state === 'pending') &&
      runs.every(run => run.status === 'completed' && run.conclusion === 'success');
    return { state: green ? 'success' : 'pending', total };
  }

  // GitHub orders reviews chronologically. A dismissal or later change request
  // replaces the same reviewer's earlier decision. Never use stale approvals.
  async function reviewed(repo, pr) {
    const reviews = await request(repo, '/pulls/' + pr.number + '/reviews?per_page=100');
    requireValue(Array.isArray(reviews) && reviews.length < 100 && positive(pr.user?.id));
    const latest = new Map();
    for (const review of reviews) {
      if (['COMMENTED', 'PENDING'].includes(review?.state)) continue;
      requireValue(positive(review?.user?.id) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state));
      latest.set(review.user.id, review);
    }
    const votes = [...latest.values()];
    return !votes.some(review => review.state === 'CHANGES_REQUESTED') &&
      votes.some(review => review.user.id !== pr.user.id && review.commit_id === pr.head.sha && review.state === 'APPROVED');
  }
  const current = (pr, revision) => pr.state === 'open' && !pr.merged && pr.draft === false && pr.head.sha === revision;

  return {
    defaultBranch, findPullRequest, combinedStatus,
    async branchHead(repo, branch) {
      requireValue(ref(branch));
      const result = await request(repo, '/branches/' + encodeURIComponent(branch), { allow: [404] });
      if (result?.refused === 404) return null;
      requireValue(result?.name === branch && sha(result.commit?.sha));
      return result.commit.sha;
    },
    async openPullRequest(repo, { head, base, title, body }) {
      requireValue(ref(head) && ref(base) && typeof title === 'string');
      const pr = await request(repo, '/pulls', { method: 'POST', body: { head, base, title: title.slice(0, 240), body }, allow: [409, 422] });
      if (pr?.refused) {
        const existing = await findPullRequest(repo, head, base);
        if (existing) return existing;
        throw unavailable('open refused', pr.refused);
      }
      requireValue(sameBranches(pr, repo, head, base));
      return link(repo, pr);
    },
    async pullRequest(repo, number, branch) {
      const pr = await readPull(repo, number, branch);
      return { state: pr.state, merged: pr.merged, mergeSha: pr.merged ? pr.merge_commit_sha : null,
        headSha: pr.head.sha, headRepo: repo, mergeable: pr.mergeable === true && pr.draft === false };
    },
    async closePullRequest(repo, number, comment) {
      const pr = await readPull(repo, number);
      requireValue(pr.state === 'open' && !pr.merged);
      const closed = await request(repo, '/pulls/' + number, { method: 'PATCH', body: { state: 'closed' } });
      requireValue(closed?.number === number && closed.state === 'closed' && closed.merged === false);
      try {
        await request(repo, '/issues/' + number + '/comments', { method: 'POST', body: { body: comment } });
        return { comment: 'posted' };
      } catch (error) { return { comment: error.status ? 'skipped (HTTP ' + error.status + ')' : 'skipped (network error)' }; }
    },
    async approve(repo, number, revision) {
      const pr = await readPull(repo, number);
      const refused = { approved: false, reason: 'A current independent GitHub approval is required' };
      if (!current(pr, revision) || (await combinedStatus(repo, revision)).state !== 'success') return refused;
      if (await reviewed(repo, pr)) return { approved: true };
      if (!github.reviewToken || github.reviewToken === github.token) return refused;
      const result = await request(repo, '/pulls/' + number + '/reviews', { method: 'POST', auth: github.reviewToken,
        body: { event: 'APPROVE', commit_id: revision }, allow: [403, 422] });
      if (result?.state !== 'APPROVED' || result.commit_id !== revision) return refused;
      const fresh = await readPull(repo, number);
      return current(fresh, revision) && await reviewed(repo, fresh) ? { approved: true } : refused;
    },
    async merge(repo, number, revision) {
      const pr = await readPull(repo, number);
      const refused = { merged: false, reason: 'GitHub merge gates are unsatisfied for this revision' };
      if (!current(pr, revision) || pr.mergeable !== true || !await reviewed(repo, pr) ||
          (await combinedStatus(repo, revision)).state !== 'success') return refused;
      const result = await request(repo, '/pulls/' + number + '/merge', { method: 'PUT',
        body: { sha: revision, merge_method: 'merge' }, allow: [403, 405, 409, 422] });
      if (result?.merged !== true || !sha(result.sha)) return refused;
      const fresh = await readPull(repo, number);
      if (!fresh.merged || fresh.head.sha !== revision || fresh.merge_commit_sha !== result.sha) return refused;
      return { merged: true, mergeSha: result.sha };
    },
    async containsCommit(repo, head, ancestor) {
      requireValue(sha(head) && sha(ancestor));
      if (head === ancestor) return true;
      const result = await request(repo, '/compare/' + ancestor + '...' + head + '?per_page=1');
      return result?.base_commit?.sha === ancestor && result?.merge_base_commit?.sha === ancestor && result?.status === 'ahead';
    },
  };
}
