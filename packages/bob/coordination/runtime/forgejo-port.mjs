/** Source operations only. Keep credentials and transport details out of persisted errors. */
const origin = 'https://git.forgegraf.com';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const ref = value => typeof value === 'string' && !!value && !value.includes('..') && !value.includes('@{') &&
  !/[\s?:#\\*\[~^\x00-\x1f\x7f]/.test(value) && !value.endsWith('.') &&
  !value.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'));
const matches = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const positive = n => Number.isSafeInteger(n) && n > 0;
const limit = 50;

function unavailable(message, status) {
  return Object.assign(new Error('Forgejo ' + message), { code: status === 404 ? 'NotFound' : 'ForgeUnavailable', status });
}
function requireValue(valid) {
  if (!valid) throw unavailable('source identity or response is invalid');
}
function repoPath(repo) {
  requireValue(typeof repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) &&
    repo.split('/').every(part => !/^\.{1,2}$/.test(part)));
  return '/repos/' + repo;
}

export function forgejoPort({ forgejo, fetch: transport = globalThis.fetch, timeoutMs = 15_000 }) {
  const token = value => typeof value === 'string' && /^[!-~]+$/.test(value);
  requireValue([origin, origin + '/'].includes(forgejo?.instanceUrl) && token(forgejo.token) &&
    (forgejo.reviewToken === undefined || token(forgejo.reviewToken)));
  const { token: source, reviewToken } = forgejo;
  async function request(path, { method = 'GET', body, auth = source, allow = [], empty = false, page = false } = {}) {
    let response;
    try {
      response = await transport(origin + '/api/v1' + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: 'token ' + auth, accept: 'application/json', ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch { throw unavailable('request failed'); }
    if (!response.ok) {
      if (allow.includes(response.status)) return { refused: response.status };
      throw unavailable('HTTP ' + response.status, response.status);
    }
    if (empty) return {};
    let data;
    try { data = await response.json(); }
    catch { throw unavailable('invalid JSON'); }
    if (!page) return data;
    const count = response.headers.get('x-total-count');
    return { data, count: count === null ? null : /^\d+$/.test(count) ? Number(count) : NaN,
      next: /rel="next"/i.test(response.headers.get('link') ?? '') };
  }
  const git = (repo, path, options) => request(repoPath(repo) + path, options);

  // Rebuild each URL locally. Never send credentials to a pagination link.
  // Forgejo /status reports page-local total_count and a global X-Total-Count.
  async function collect(repo, path, key, items = data => data) {
    const rows = [], seen = new Set();
    let expected;
    for (let page = 1; page <= 20; page++) {
      const { data, count, next } = await git(repo, path + (path.includes('?') ? '&' : '?') + 'limit=' + limit + '&page=' + page, { page: true });
      const batch = items(data);
      if (page === 1) expected = count;
      if (!Array.isArray(batch) || batch.length > limit || count !== expected ||
          (count !== null && (!Number.isSafeInteger(count) || rows.length + batch.length > count))) return null;
      for (const row of batch) {
        const id = key(row);
        if (!id || seen.has(id)) return null;
        seen.add(id);
        rows.push(row);
      }
      if (count !== null && rows.length === count) return next ? null : rows;
      if (!next && count === null && batch.length < limit) return rows;
      if (!batch.length) return null;
    }
    return null;
  }

  async function defaultBranch(repo) {
    const result = await git(repo, '');
    requireValue(matches(result?.full_name, repo) && ref(result.default_branch));
    return result.default_branch;
  }
  const sameRepo = (pr, repo) => matches(pr?.head?.repo?.full_name, repo) && matches(pr?.base?.repo?.full_name, repo);
  const sameBranches = (pr, repo, head, base) => sameRepo(pr, repo) && pr.head.ref === head && pr.base.ref === base && pr.state === 'open';
  const link = (repo, pr) => {
    const url = origin + '/' + repo + '/pulls/' + pr.number;
    requireValue(positive(pr.number) && matches(pr.html_url, url));
    return { number: pr.number, url };
  };
  async function findPullRequest(repo, branch, base) {
    requireValue(ref(branch) && ref(base));
    const prs = await collect(repo, '/pulls?state=open', pr => positive(pr?.number) && pr.number);
    requireValue(prs);
    const candidates = prs.filter(pr => sameBranches(pr, repo, branch, base));
    requireValue(candidates.length < 2);
    return candidates.length ? link(repo, candidates[0]) : null;
  }
  async function readPull(repo, number, branch) {
    requireValue(positive(number));
    const pr = await git(repo, '/pulls/' + number);
    requireValue(sameRepo(pr, repo) && pr.number === number && ref(pr.head.ref) && sha(pr.head.sha) &&
      (branch === undefined || pr.head.ref === branch) && pr.base.ref === await defaultBranch(repo) &&
      (pr.state === 'open' || pr.state === 'closed') && typeof pr.merged === 'boolean' &&
      (!pr.merged || (pr.state === 'closed' && sha(pr.merge_commit_sha))));
    link(repo, pr);
    return pr;
  }

  async function combinedStatus(repo, revision) {
    requireValue(sha(revision));
    const states = new Set();
    const statuses = await collect(repo, '/commits/' + revision + '/status',
      s => typeof s?.context === 'string' && s.context.trim(), data => {
        if (data?.total_count === 0 && data.statuses === null && data.sha === '' && data.state === '') return [];
        if (data?.sha !== revision || !Array.isArray(data.statuses) || data.total_count !== data.statuses.length ||
            (data.repository !== undefined && !matches(data.repository?.full_name, repo))) return null;
        states.add(data.state);
        return data.statuses;
      });
    if (!statuses || statuses.some(s =>
      (s.sha !== undefined && s.sha !== revision) ||
      (s.url !== undefined && !matches(s.url, origin + '/api/v1' + repoPath(repo) + '/statuses/' + revision)))) {
      return { state: 'error', total: 0 };
    }
    const total = statuses.length;
    for (const s of statuses) states.add(s.status);
    if (['error', 'failure', 'cancelled', 'canceled', 'skipped'].some(state => states.has(state))) return { state: 'failure', total };
    if (!total) return { state: 'none', total };
    return { state: states.size === 1 && states.has('success') ? 'success' : 'pending', total };
  }

  async function decision(repo, pr) {
    const reviews = await collect(repo, '/pulls/' + pr.number + '/reviews', r => positive(r?.id) && r.id);
    requireValue(reviews && positive(pr.user?.id));
    const latest = new Map();
    for (const review of reviews) {
      if (['COMMENT', 'COMMENTED', 'PENDING', 'REQUEST_REVIEW'].includes(review.state)) continue;
      requireValue(positive(review.user?.id) && ['APPROVED', 'REQUEST_CHANGES', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state));
      const previous = latest.get(review.user.id);
      if (!previous || review.id > previous.id) latest.set(review.user.id, review);
    }
    const votes = [...latest.values()].filter(r => r.dismissed === false && r.stale === false);
    if (votes.some(r => ['REQUEST_CHANGES', 'CHANGES_REQUESTED'].includes(r.state))) return 'blocked';
    return votes.some(r => r.user.id !== pr.user.id && r.commit_id === pr.head.sha && r.state === 'APPROVED') ? 'approved' : 'missing';
  }
  const current = (pr, revision) => pr.state === 'open' && !pr.merged && pr.draft === false && pr.head.sha === revision;

  return {
    defaultBranch, findPullRequest, combinedStatus,
    async branchHead(repo, branch) {
      requireValue(ref(branch));
      const result = await git(repo, '/branches/' + encodeURIComponent(branch), { allow: [404] });
      if (result?.refused === 404) return null;
      requireValue(result?.name === branch && sha(result.commit?.id));
      return result.commit.id;
    },
    async openPullRequest(repo, { head, base, title, body }) {
      requireValue(ref(head) && ref(base) && typeof title === 'string' && base === await defaultBranch(repo));
      const pr = await git(repo, '/pulls', { method: 'POST', body: { head, base, title: title.slice(0, 240), body }, allow: [409, 422] });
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
      const closed = await git(repo, '/pulls/' + number, { method: 'PATCH', body: { state: 'closed' } });
      requireValue(closed?.number === number && closed.state === 'closed' && closed.merged === false);
      try {
        await git(repo, '/issues/' + number + '/comments', { method: 'POST', body: { body: comment }, empty: true });
        return { comment: 'posted' };
      } catch (error) { return { comment: error.status ? 'skipped (HTTP ' + error.status + ')' : 'skipped (network error)' }; }
    },
    async approve(repo, number, revision) {
      const pr = await readPull(repo, number);
      const refused = { approved: false, reason: 'A current independent Forgejo approval is required' };
      if (!current(pr, revision) || (await combinedStatus(repo, revision)).state !== 'success') return refused;
      const vote = await decision(repo, pr);
      if (vote === 'approved') return { approved: true };
      if (vote === 'blocked' || !reviewToken || reviewToken === source) return refused;
      const reviewer = await request('/user', { auth: reviewToken, allow: [403] });
      if (!positive(reviewer?.id) || reviewer.id === pr.user.id) return refused;
      const result = await git(repo, '/pulls/' + number + '/reviews', { method: 'POST', auth: reviewToken,
        body: { event: 'APPROVED', commit_id: revision }, allow: [403, 422] });
      if (result?.state !== 'APPROVED' || result.commit_id !== revision || result.user?.id !== reviewer.id) return refused;
      const fresh = await readPull(repo, number, pr.head.ref);
      return current(fresh, revision) && await decision(repo, fresh) === 'approved' ? { approved: true } : refused;
    },
    async merge(repo, number, revision) {
      const pr = await readPull(repo, number);
      const refused = { merged: false, reason: 'Forgejo merge gates are unsatisfied for this revision' };
      if (!current(pr, revision) || pr.mergeable !== true || await decision(repo, pr) !== 'approved' ||
          (await combinedStatus(repo, revision)).state !== 'success') return refused;
      const result = await git(repo, '/pulls/' + number + '/merge', { method: 'POST', empty: true,
        body: { Do: 'merge', head_commit_id: revision, delete_branch_after_merge: false }, allow: [403, 405, 409, 422] });
      if (result.refused) return refused;
      const fresh = await readPull(repo, number, pr.head.ref);
      if (!fresh.merged || fresh.head.sha !== revision) return refused;
      return { merged: true, mergeSha: fresh.merge_commit_sha };
    },
    async containsCommit(repo, head, ancestor) {
      requireValue(sha(head) && sha(ancestor));
      if (head === ancestor) return true;
      for (let page = 1; page <= 4; page++) {
        const rows = await git(repo, '/commits?sha=' + head + '&limit=50&page=' + page + '&stat=false&verification=false&files=false');
        requireValue(Array.isArray(rows) && rows.every(c => sha(c?.sha)) && (page !== 1 || rows[0]?.sha === head));
        if (rows.some(c => c.sha === ancestor)) return true;
        if (rows.length < limit) return false;
      }
      return false;
    },
  };
}
