import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, Coordinator } from '../runtime/coordinator.mjs';
import { ExecutionCoordinator } from '../runtime/execution.mjs';
import { dispatchBranch, edgeExporter, loadEdgeConfig, parseCommandInput, pickWorkflowState, RELAYED_OPERATIONS } from '../runtime/edge.mjs';
import { DONE_WINDOW_MS, githubPrReader, issueMirror, MAX_ISSUES_PER_BATCH, MIRROR_FULL_SYNC_MS, MIRROR_INTERVAL_MS, parseIssuesConfig, PR_REFRESH_MS, prLinkOf, trackedIssueOf } from '../runtime/issue-mirror.mjs';

const TOKEN = 't'.repeat(40), ENDPOINT = 'https://bob.test/api/sdlc/ingest', ISSUES_URL = 'https://bob.test/api/sdlc/issues';
const GITHUB = { token: 'github-token' };
const T0 = Date.parse('2026-11-21T12:00:00Z');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEAM = { id: 'team-uuid', key: 'GMA' };
const BOB = { id: 'proj-bob', name: 'Bob' };
const policy = { workspaceId: 'gmacko', actorId: 'graham', targets: [{ repository: { integrationId: 'github', repositoryId: 'gmackie/bob' } }], issueProjects: [{ integrationId: 'kanbanger', workspaceId: 'gmacko', teamId: 'GMA', projectId: 'proj-bob' }] };

/** A Kanbanger issue node as listIssues returns it. */
const node = (n, overrides = {}) => ({
  id: uuid(n), identifier: `BOB-${n}`, title: `Issue ${n}`, url: `https://tasks.gmac.io/gmacko/issue/BOB-${n}`,
  updatedAt: new Date(T0 - 60_000).toISOString(), archivedAt: null, state: { name: 'In Progress', type: 'started' },
  team: TEAM, project: BOB, attachments: { nodes: [] }, ...overrides,
});

/** Fake Kanbanger: applies the filters the mirror builds, pages by `first`. */
function fakeKanbanger(nodes) {
  const matches = (n, f) => {
    if (!f) return true;
    if (f.and) return f.and.every(part => matches(n, part));
    if (f.state?.type?.nin) return !f.state.type.nin.includes(n.state.type);
    if (f.state?.type?.in) return f.state.type.in.includes(n.state.type);
    if (f.updatedAt?.gt) return Date.parse(n.updatedAt) > Date.parse(f.updatedAt.gt);
    throw new Error(`unexpected filter ${JSON.stringify(f)}`);
  };
  const k = {
    nodes, queries: 0,
    async listIssues(filter, after, first) {
      k.queries++;
      const all = k.nodes.filter(n => matches(n, filter));
      const start = after ? Number(after) : 0;
      return { nodes: all.slice(start, start + first), hasNextPage: start + first < all.length, endCursor: String(start + first) };
    },
    async mirrorIssue(id) { return k.nodes.find(n => n.id === id || n.identifier === id) ?? null; },
  };
  return k;
}

function mirrorFixture(t, { context = policy, nodes = [], readPr, github = GITHUB, reply } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bob-mirror-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const posts = [];
  let clock = T0;
  const kanbanger = fakeKanbanger(nodes);
  const fetch = async (url, request) => {
    assert.equal(url, ISSUES_URL); assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, `Bearer ${TOKEN}`);
    const body = JSON.parse(request.body); posts.push(body);
    return Response.json(reply ? reply(body) : { accepted: true, stored: body.upserts.length, removed: 0 });
  };
  const logs = [];
  const mirror = issueMirror({ kanbanger, policy: context, endpoint: ENDPOINT, token: TOKEN, checkpoint: join(dir, 'edge.sqlite'), github, readPr, fetch, now: () => clock, log: line => logs.push(line) });
  t.after(() => mirror.close());
  return { mirror, kanbanger, posts, logs, tick: ms => { clock += ms; }, get now() { return clock; } };
}

test('maps a Kanbanger node to a TrackedIssue: clipped title, https url only, dispatchable by policy', () => {
  const issue = trackedIssueOf(node(7, { title: 'x'.repeat(300) }), policy);
  assert.equal(issue.title.length, 160); assert.ok(issue.title.endsWith('…'));
  assert.deepEqual({ ...issue, title: undefined }, {
    id: uuid(7), key: 'BOB-7', title: undefined, url: 'https://tasks.gmac.io/gmacko/issue/BOB-7', state: { name: 'In Progress', type: 'started' },
    project: { id: 'proj-bob', name: 'Bob' }, team: 'GMA', updatedAt: T0 - 60_000, pr: null, dispatchable: true, version: T0 - 60_000,
  });
  assert.equal(trackedIssueOf(node(1, { url: 'http://tasks.gmac.io/x' }), policy).url, null);
  assert.equal(trackedIssueOf(node(1, { project: { id: 'other', name: 'Other' } }), policy).dispatchable, false);
  assert.equal(trackedIssueOf(node(1, { team: { id: 'team-uuid', key: 'ZZZ' } }), policy).dispatchable, false, 'team must match the policy too');
  assert.equal(trackedIssueOf(node(1, { team: { id: 'GMA', key: null } }), policy).dispatchable, true, 'team id may be the key in policy');
  assert.equal(trackedIssueOf(node(1, { archivedAt: new Date(T0).toISOString() }), policy), null);
  assert.equal(trackedIssueOf(node(1, { identifier: 'not a key' }), policy), null);
  assert.equal(trackedIssueOf(node(1, { state: { name: 'Odd', type: 'weird' } }), policy), null);
});

test('GitHub PR joins require a canonical URL, approved repository and same workspace project', () => {
  const good = 'https://github.com/gmackie/bob/pull/324';
  const bad = ['https://git.forgegraf.com/gmackie/bob/pulls/324', 'https://github.com/bad/bob/pull/324',
    'https://github.com/gmackie/bob/pulls/1', 'https://github.com/gmackie/bob/pull/01',
    'https://github.com/gmackie/bob/pull/0', 'https://user@github.com/gmackie/bob/pull/1',
    'https://github.com/other/../gmackie/bob/pull/1', good + '#foo', good + '?q=1', good + '/files'];
  const attached = urls => node(1, { attachments: { nodes: urls.map(url => ({ url })) } });
  assert.equal(prLinkOf(attached(bad), policy), null);
  const n = attached([...bad, good]);
  assert.deepEqual(prLinkOf(n, policy), { repo: 'gmackie/bob', number: 324, url: good });
  assert.equal(prLinkOf(n, null), null);
  assert.equal(prLinkOf(n, { ...policy, workspaceId: 'another' }), null);
  assert.equal(prLinkOf(n, policy, { 'gmackie/bob': 'other/bob' }), null);
  const opaque = integrationId => ({ ...policy, targets: [{ repository: { integrationId, repositoryId: 'bob-id' } }] });
  assert.equal(trackedIssueOf(n, opaque('forgegraph'), { 'bob-id': 'gmackie/bob' }).dispatchable, false);
  assert.equal(trackedIssueOf(n, opaque('github')).dispatchable, false);
  assert.equal(trackedIssueOf(n, opaque('github'), { 'bob-id': 'gmackie/bob' }).dispatchable, true);
  assert.equal(prLinkOf(n, opaque('forgegraph'), { 'bob-id': 'gmackie/bob' }), null);
  assert.equal(prLinkOf(n, opaque('github'), { 'bob-id': 'gmackie/bob' }).url, good);
});

test('removing an attachment clears the mirror even at the same Kanbanger version', async t => {
  const context = structuredClone(policy);
  let reads = 0;
  const f = mirrorFixture(t, { context, nodes: [node(1, { attachments: { nodes: [{ url: 'https://github.com/gmackie/bob/pull/1' }] } })],
    readPr: async () => { reads++; return { state: 'open', checks: 'success', headSha: 'a'.repeat(40) }; } });
  await f.mirror.step();
  const initial = f.posts[0].upserts[0];
  assert.ok(initial.pr);
  f.kanbanger.nodes[0] = node(1);
  f.tick(MIRROR_INTERVAL_MS);
  await f.mirror.step();
  const update = f.posts.at(-1).upserts[0];
  assert.equal(update.pr, null);
  assert.ok(update.version > initial.version);
  assert.equal(reads, 1);
});

test('the first step is a full sync: open issues plus Done/Canceled from the last 24 h, then complete ids', async t => {
  const nodes = [
    node(1), node(2, { state: { name: 'Todo', type: 'unstarted' } }), node(3, { state: { name: 'Backlog', type: 'backlog' } }),
    node(4, { state: { name: 'Done', type: 'completed' }, updatedAt: new Date(T0 - 3_600_000).toISOString() }),
    node(5, { state: { name: 'Done', type: 'completed' }, updatedAt: new Date(T0 - DONE_WINDOW_MS - 60_000).toISOString() }),
    node(6, { state: { name: 'Canceled', type: 'canceled' }, updatedAt: new Date(T0 - 60_000).toISOString() }),
  ];
  const f = mirrorFixture(t, { nodes, github: null });
  const [result] = await f.mirror.step();
  assert.equal(result.kind, 'full');
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.posts[0].upserts.map(i => i.key).sort(), ['BOB-1', 'BOB-2', 'BOB-3', 'BOB-4', 'BOB-6']);
  assert.deepEqual(f.posts[1].upserts, []);
  assert.deepEqual([...f.posts[1].complete.ids].sort(), [uuid(1), uuid(2), uuid(3), uuid(4), uuid(6)].sort());
  assert.ok(f.logs.every(line => !JSON.stringify(line).includes('Issue ')), 'titles never reach the log');
});

test(`posts at most ${MAX_ISSUES_PER_BATCH} issues per request`, async t => {
  const f = mirrorFixture(t, { nodes: Array.from({ length: 950 }, (_, i) => node(i + 1)), github: null });
  await f.mirror.step();
  assert.deepEqual(f.posts.map(p => p.upserts.length), [400, 400, 150, 0]);
  assert.equal(f.posts[3].complete.ids.length, 950);
});

test('only issues whose version moved are sent again', async t => {
  const f = mirrorFixture(t, { nodes: [node(1), node(2)], github: null });
  await f.mirror.step();
  f.posts.length = 0;
  f.tick(MIRROR_INTERVAL_MS);
  await f.mirror.step(); // incremental: both re-read in the overlap window, neither changed
  assert.deepEqual(f.posts, []);
  f.kanbanger.nodes[1] = node(2, { state: { name: 'In Review', type: 'started' }, updatedAt: new Date(f.now).toISOString() });
  f.tick(MIRROR_INTERVAL_MS);
  const [result] = await f.mirror.step();
  assert.equal(result.kind, 'incremental');
  assert.deepEqual(f.posts.map(p => p.upserts.map(i => [i.key, i.state.name])), [[['BOB-2', 'In Review']]]);
  f.posts.length = 0;
  f.tick(MIRROR_FULL_SYNC_MS);
  await f.mirror.step(); // full sync, nothing changed: just the complete list
  assert.deepEqual(f.posts.map(p => p.upserts.length), [0]);
});

test('a full sync drops issues Kanbanger no longer lists', async t => {
  const f = mirrorFixture(t, { nodes: [node(1), node(2)], github: null });
  await f.mirror.step();
  f.kanbanger.nodes.pop();
  f.posts.length = 0;
  f.tick(MIRROR_FULL_SYNC_MS);
  await f.mirror.step();
  assert.deepEqual(f.posts.at(-1).complete.ids, [uuid(1)]);
  // Gone from the sent table: if it comes back it is sent again.
  f.kanbanger.nodes.push(node(2));
  f.posts.length = 0;
  f.tick(MIRROR_FULL_SYNC_MS);
  await f.mirror.step();
  assert.deepEqual(f.posts[0].upserts.map(i => i.key), ['BOB-2']);
});

test('PR join: open (pending, success, failure, no statuses), merged; a failed read keeps the cached PR', async t => {
  const pr = n => ({ attachments: { nodes: [{ url: `https://github.com/gmackie/bob/pull/${n}` }] } });
  const answers = { 11: { state: 'open', checks: 'pending', headSha: 'a'.repeat(40) }, 12: { state: 'open', checks: 'success', headSha: 'b'.repeat(40) }, 13: { state: 'open', checks: 'failure', headSha: 'c'.repeat(40) }, 14: { state: 'open', checks: null, headSha: 'd'.repeat(40) }, 15: { state: 'merged', checks: null, headSha: 'e'.repeat(40) } };
  let down = false;
  const reads = [];
  const readPr = async link => { reads.push(link.number); if (down) throw new Error('GitHub down'); return answers[link.number]; };
  const f = mirrorFixture(t, { nodes: [11, 12, 13, 14, 15].map(n => node(n, pr(n))), readPr });
  await f.mirror.step();
  const sent = Object.fromEntries(f.posts[0].upserts.map(i => [i.key, i.pr]));
  assert.deepEqual(Object.fromEntries(Object.entries(sent).map(([k, p]) => [k, [p.state, p.checks]])), { 'BOB-11': ['open', 'pending'], 'BOB-12': ['open', 'success'], 'BOB-13': ['open', 'failure'], 'BOB-14': ['open', null], 'BOB-15': ['merged', null] });
  assert.deepEqual(sent['BOB-12'], { repo: 'gmackie/bob', number: 12, url: 'https://github.com/gmackie/bob/pull/12', state: 'open', checks: 'success', headSha: 'b'.repeat(40), checkedAt: T0 });
  assert.equal(f.posts[0].upserts.find(i => i.key === 'BOB-12').version, T0, 'version = max(updatedAt, pr.checkedAt)');
  // Pending checks are refreshed first. Settled checks keep the previous cadence.
  reads.length = 0; f.posts.length = 0;
  f.tick(MIRROR_INTERVAL_MS); await f.mirror.step();
  assert.deepEqual(reads, [11]);
  reads.length = 0;
  answers[11] = { state: 'open', checks: 'success', headSha: 'a'.repeat(40) };
  f.tick(PR_REFRESH_MS); await f.mirror.step();
  assert.deepEqual(reads.sort(), [11, 12, 13, 14]);
  assert.deepEqual(f.posts.flatMap(p => p.upserts).map(i => [i.key, i.pr.checks]), [['BOB-11', 'success']], 'only the PR that changed is sent');
  // GitHub down: the cached PR stays, nothing is lost or sent.
  down = true; f.posts.length = 0;
  f.tick(PR_REFRESH_MS); await f.mirror.step(); // a full sync is due by now: it lists every issue, sends none
  assert.deepEqual(f.posts.flatMap(p => p.upserts), []);
  f.posts.length = 0;
  f.kanbanger.nodes[0] = node(11, { ...pr(11), updatedAt: new Date(f.now).toISOString() });
  f.tick(MIRROR_INTERVAL_MS); await f.mirror.step();
  assert.deepEqual(f.posts.flatMap(p => p.upserts).map(i => [i.key, i.pr.checks]), [['BOB-11', 'success']], 'a changed issue keeps its cached PR while GitHub is down');
});

test('without GitHub configured, pr stays null and the mirror still runs', async t => {
  const f = mirrorFixture(t, { nodes: [node(1, { attachments: { nodes: [{ url: 'https://github.com/gmackie/bob/pull/1' }] } })], github: null });
  await f.mirror.step();
  assert.equal(f.posts[0].upserts[0].pr, null);
});

test('refreshes pending checks on the next mirror pass and keeps settled checks cached', async t => {
  const attached = (n) => ({
    nodes: [{ url: `https://github.com/gmackie/bob/pull/${n}` }],
  });
  const reads = [];
  let checks = 'pending';
  const f = mirrorFixture(t, {
    nodes: [
      node(1, { updatedAt: new Date(T0 - 3_600_000).toISOString(), attachments: attached(1) }),
      node(2, { updatedAt: new Date(T0 - 3_600_000).toISOString(), attachments: attached(2) }),
      node(3),
    ],
    readPr: async ({ number }) => {
      reads.push(number);
      return { state: 'open', checks: number === 1 ? checks : 'success', headSha: 'a'.repeat(40) };
    },
  });
  await f.mirror.step();
  reads.length = 0;
  f.posts.length = 0;
  checks = 'success';
  f.tick(MIRROR_INTERVAL_MS);
  await f.mirror.step();
  assert.deepEqual(reads, [1]);
  assert.deepEqual(f.posts.map(p => p.upserts.map(i => [i.key, i.pr.checks])), [[['BOB-1', 'success']]]);
});

test('resends a cached merge when the edge refused its first delivery', async t => {
  let state = 'open';
  let available = true;
  const f = mirrorFixture(t, {
    nodes: [
      node(1, { updatedAt: new Date(T0 - 3_600_000).toISOString(), attachments: {
        nodes: [{ url: 'https://github.com/gmackie/bob/pull/1' }],
      } }),
      node(2),
    ],
    readPr: async () => ({ state, checks: state === 'open' ? 'pending' : null, headSha: 'a'.repeat(40) }),
    reply: () => ({ accepted: available }),
  });
  await f.mirror.step();
  state = 'merged';
  available = false;
  f.tick(MIRROR_INTERVAL_MS);
  await assert.rejects(f.mirror.step(), /did not accept/);
  available = true;
  const [retried] = await f.mirror.step();
  assert.equal(retried.sent, 1);
  assert.equal(f.posts.at(-1).upserts[0].pr.state, 'merged');
});

test('githubPrReader combines commit statuses and check runs only for open, exact-repository PRs', async () => {
  const repo = 'gmackie/bob';
  const root = '/repos/' + repo;
  const pull = (number, char, merged = false) => ({
    number, state: merged ? 'closed' : 'open', merged, merge_commit_sha: merged ? 'd'.repeat(40) : null,
    head: { repo: { full_name: repo }, sha: char.repeat(40), ref: 'topic' },
    base: { repo: { full_name: repo }, ref: 'master' },
  });
  const responses = {
    [root]: { full_name: repo, default_branch: 'master' },
    [root + '/pulls/1']: pull(1, 'a'),
    [root + '/pulls/2']: pull(2, 'b', true),
    [root + '/pulls/3']: pull(3, 'c'),
    [root + '/pulls/5']: { ...pull(5, 'a'), base: { repo: { full_name: 'another/repo' }, ref: 'master' } },
  };
  for (const char of ['a', 'c']) {
    const sha = char.repeat(40);
    responses[root + '/commits/' + sha + '/status'] = { sha, state: 'pending', total_count: 0, statuses: [] };
    const runs = char === 'a' ? [{ head_sha: sha, status: 'completed', conclusion: 'failure' }] : [];
    responses[root + '/commits/' + sha + '/check-runs'] = { total_count: runs.length, check_runs: runs };
  }
  const seen = [];
  const fetch = async (url, request) => {
    const { origin, pathname } = new URL(url);
    seen.push(pathname);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(request.headers.authorization, 'Bearer github-token');
    assert.equal(request.redirect, 'manual');
    return pathname in responses ? Response.json(responses[pathname]) : new Response('no', { status: 404 });
  };
  const read = githubPrReader({ ...GITHUB, fetch });
  assert.deepEqual(await read({ repo, number: 1 }), { state: 'open', checks: 'failure', headSha: 'a'.repeat(40) });
  assert.deepEqual(await read({ repo, number: 2 }), { state: 'merged', checks: null, headSha: 'b'.repeat(40) });
  assert.deepEqual(await read({ repo, number: 3 }), { state: 'open', checks: null, headSha: 'c'.repeat(40) });
  await assert.rejects(read({ repo, number: 4 }), /404/);
  await assert.rejects(read({ repo, number: 5 }), /invalid/);
  assert.ok(!seen.some(path => path.includes('b'.repeat(40))), 'a merged PR needs no status read');
});

test('refresh(issueId) re-reads that issue on the next step whatever the pacing', async t => {
  const f = mirrorFixture(t, { nodes: [node(1), node(2)], github: null });
  await f.mirror.step();
  f.posts.length = 0;
  f.kanbanger.nodes[0] = node(1, { state: { name: 'Done', type: 'completed' }, updatedAt: new Date(f.now + 1).toISOString() });
  f.mirror.refresh(uuid(1));
  const results = await f.mirror.step();
  assert.deepEqual(results.map(r => r.kind), ['refresh']);
  assert.deepEqual(f.posts.map(p => p.upserts.map(i => [i.key, i.state.type])), [[['BOB-1', 'completed']]]);
});

test('a refused post throws and is retried: nothing is marked sent', async t => {
  let ok = false;
  const f = mirrorFixture(t, { nodes: [node(1)], github: null, reply: body => (ok ? { accepted: true, stored: body.upserts.length, removed: 0 } : { accepted: false }) });
  await assert.rejects(f.mirror.step(), /did not accept/);
  ok = true;
  await f.mirror.step();
  assert.deepEqual(f.posts.at(-2).upserts.map(i => i.key), ['BOB-1']);
});

test('the mirror refuses an endpoint or token it should not post to', () => {
  const base = { kanbanger: fakeKanbanger([]), policy, token: TOKEN, checkpoint: join(tmpdir(), 'unused.sqlite') };
  assert.throws(() => issueMirror({ ...base, endpoint: 'http://bob.test/api/sdlc/ingest' }));
  assert.throws(() => issueMirror({ ...base, endpoint: 'https://bob.test/api/sdlc/other' }));
  assert.throws(() => issueMirror({ ...base, endpoint: ENDPOINT, token: 'short' }));
});

test('edge.json issues block: optional, strict, with an optional dispatch profile', t => {
  assert.equal(parseIssuesConfig(undefined), null);
  assert.deepEqual(parseIssuesConfig({}), { intervalMs: MIRROR_INTERVAL_MS, fullSyncMs: MIRROR_FULL_SYNC_MS });
  assert.deepEqual(parseIssuesConfig({ intervalMs: 60_000, fullSyncMs: 900_000, dispatch: { executionProfileId: 'bob-claude', repository: 'gmackie/bob' } }), { intervalMs: 60_000, fullSyncMs: 900_000, dispatch: { executionProfileId: 'bob-claude', repository: 'gmackie/bob' } });
  for (const bad of [true, { intervalMs: 100 }, { fullSyncMs: 1000 }, { extra: 1 }, { dispatch: {} }, { dispatch: { executionProfileId: 'x', repository: 'not a repo' } }, { dispatch: { executionProfileId: 'x', other: 1 } }]) assert.throws(() => parseIssuesConfig(bad), JSON.stringify(bad));
  const dir = mkdtempSync(join(tmpdir(), 'bob-issues-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = config => { const path = join(dir, 'edge.json'); writeFileSync(path, JSON.stringify({ endpoint: ENDPOINT, checkpoint: join(dir, 'edge.sqlite'), tokenEnv: 'EDGE_TOKEN', ...config })); return path; };
  assert.equal(loadEdgeConfig(write({}), { EDGE_TOKEN: TOKEN }).issues, undefined);
  assert.deepEqual(loadEdgeConfig(write({ issues: {} }), { EDGE_TOKEN: TOKEN }).issues, { intervalMs: MIRROR_INTERVAL_MS, fullSyncMs: MIRROR_FULL_SYNC_MS });
  assert.deepEqual(loadEdgeConfig(write({ commands: { operations: ['SetIssueState', 'DispatchIssue'] } }), { EDGE_TOKEN: TOKEN }).commands, { operations: ['SetIssueState', 'DispatchIssue'] });
  assert.throws(() => loadEdgeConfig(write({ issues: { intervalMs: 1 } }), { EDGE_TOKEN: TOKEN }));
});

test('SetIssueState and DispatchIssue inputs are validated like commands.ts', () => {
  assert.ok(RELAYED_OPERATIONS.includes('SetIssueState') && RELAYED_OPERATIONS.includes('DispatchIssue'));
  assert.deepEqual(parseCommandInput('SetIssueState', { issueId: uuid(1), target: 'in_review', junk: 1 }), { issueId: uuid(1), target: 'in_review' });
  assert.deepEqual(parseCommandInput('DispatchIssue', { issueId: uuid(1) }), { issueId: uuid(1) });
  for (const [op, input] of [['SetIssueState', { issueId: 'BOB-1', target: 'done' }], ['SetIssueState', { issueId: uuid(1), target: 'shipped' }], ['DispatchIssue', { issueId: 'nope' }], ['DispatchIssue', null]]) assert.equal(parseCommandInput(op, input), null);
});

test('pickWorkflowState: by name first, else by type and position', () => {
  const states = [
    { id: 's-done', name: 'Done', type: 'completed', position: 4 }, { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
    { id: 's-prog', name: 'In Progress', type: 'started', position: 2 }, { id: 's-rev', name: 'In Review', type: 'started', position: 3 },
    { id: 's-cxl', name: 'Cancelled', type: 'canceled', position: 5 },
  ];
  assert.deepEqual(['todo', 'in_progress', 'in_review', 'done', 'canceled'].map(t => pickWorkflowState(states, t).id), ['s-todo', 's-prog', 's-rev', 's-done', 's-cxl']);
  const odd = [{ id: 'a', name: 'Ready', type: 'unstarted', position: 2 }, { id: 'b', name: 'Doing', type: 'started', position: 3 }, { id: 'c', name: 'Code review', type: 'started', position: 4 }, { id: 'd', name: 'Shipped', type: 'completed', position: 5 }];
  assert.deepEqual(['todo', 'in_progress', 'in_review', 'done', 'canceled'].map(t => pickWorkflowState(odd, t)?.id ?? null), ['a', 'b', 'c', 'd', null]);
  assert.equal(dispatchBranch('BOB-12', 'Fix: the floor — again!'), 'bob/BOB-12-fix-the-floor-again');
  assert.equal(dispatchBranch('BOB-12', ''), 'bob/BOB-12');
});

// ── Commands through the exporter ───────────────────────────────────────────

const target = { environmentId: 'hetzner-bob', projectId: 'bob', repository: { integrationId: 'github', repositoryId: 'gmackie/bob' } };
const execContext = { ...policy, targets: [target] };

function exporterFixture(t, { Klass = Coordinator, context = execContext } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bob-issue-cmd-'));
  const coordinator = new Klass({ database: join(dir, 'coordination.sqlite'), context });
  t.after(() => { coordinator.close(); rmSync(dir, { recursive: true, force: true }); });
  const batches = [];
  let commands = [];
  const fetch = async (url, request) => {
    const body = JSON.parse(request.body); batches.push(body);
    const answer = { accepted: true, watermark: body.watermark, commands }; commands = [];
    return Response.json(answer);
  };
  return {
    coordinator, batches, dir, queue: list => { commands = list; },
    options: { coordinator, endpoint: ENDPOINT, token: TOKEN, checkpoint: join(dir, 'edge.sqlite'), fetch, now: () => T0, log: () => {} },
    results: () => Object.fromEntries(batches.flatMap(b => b.results ?? []).map(r => [r.commandId, r])),
  };
}

function fakeIssueKanbanger({ stateId = 's-prog', fail } = {}) {
  const calls = [];
  const issue = { id: uuid(1), identifier: 'BOB-1', title: 'Fix the floor', url: 'https://tasks.gmac.io/gmacko/issue/BOB-1', state: { id: stateId, name: 'In Progress', type: 'started' }, team: { id: 'team-uuid', key: 'GMA', name: 'GMA' }, project: { id: 'proj-bob', name: 'Bob' } };
  const k = {
    calls,
    async resolveIssue(id) { calls.push(['resolve', id]); if (fail) throw fail; return issue; },
    async workflowStates(teamId) { calls.push(['states', teamId]); return [{ id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 }, { id: 's-prog', name: 'In Progress', type: 'started', position: 2 }, { id: 's-rev', name: 'In Review', type: 'started', position: 3 }, { id: 's-done', name: 'Done', type: 'completed', position: 4 }]; },
    async updateIssueState(id, stateId) { calls.push(['update', id, stateId]); issue.state = { id: stateId }; return issue; },
    async createComment(id, body) { calls.push(['comment', id, body]); return { id: 'c1' }; },
    async mirrorIssue(id) { calls.push(['mirror', id]); return { ...node(1, { title: 'Fix the floor', team: TEAM, project: BOB }), id }; },
    async dispatchBrief(node) {
      calls.push(['brief', node.id]);

      return { description: 'Collapse empty stations.', acceptanceCriteria: ['The floor hides empty stations.', 'The station count remains accurate.'] };
    },
  };
  return k;
}

const command = (commandId, operation, input) => ({ commandId, actor: 'bob-user-1', queuedAt: 1, operation, input });

test('SetIssueState moves the issue, comments without user ids, refreshes the mirror and reports a synthesized operation', async t => {
  const f = exporterFixture(t);
  const kanbanger = fakeIssueKanbanger();
  const refreshed = [];
  const exporter = edgeExporter({ ...f.options, commands: { operations: ['SetIssueState'] }, issues: { kanbanger, mirror: { refresh: id => refreshed.push(id) } } }); t.after(() => exporter.close());
  f.queue([command('set-1', 'SetIssueState', { issueId: uuid(1), target: 'in_review' }), command('set-2', 'SetIssueState', { issueId: uuid(1), target: 'in_review' })]);
  await exporter.flush(); await exporter.flush();
  assert.deepEqual(kanbanger.calls.filter(c => c[0] === 'update' || c[0] === 'comment'), [['update', uuid(1), 's-rev'], ['comment', uuid(1), 'Moved to In Review from the Bob Arcade.']], 'the second command finds it already there: no second write');
  assert.deepEqual(refreshed, [uuid(1), uuid(1)]);
  const r = f.results()['set-1'];
  assert.equal(r.ok, true);
  assert.deepEqual({ ...r.operation, operationId: 'x' }, { contractVersion: '1', operationId: 'x', commandId: 'set-1', state: 'succeeded', resourceId: uuid(1), resourceVersion: 0 });
  assert.ok(!JSON.stringify(kanbanger.calls).includes('bob-user-1'), 'no user id reaches Kanbanger');
});

test('SetIssueState: a Kanbanger refusal is final, an outage is retried, and no issues block means NotSupported', async t => {
  const refused = Object.assign(new Error('Kanbanger rejected the request (HTTP 400)'), { code: 'KanbangerRejected', status: 502, retryable: false });
  const down = Object.assign(new Error('Kanbanger is unavailable (HTTP 503)'), { code: 'KanbangerUnavailable', status: 503, retryable: true });
  const f = exporterFixture(t);
  const ex1 = edgeExporter({ ...f.options, commands: { operations: ['SetIssueState'] }, issues: { kanbanger: fakeIssueKanbanger({ fail: refused }) } }); t.after(() => ex1.close());
  f.queue([command('set-refused', 'SetIssueState', { issueId: uuid(1), target: 'done' })]);
  await ex1.flush(); await ex1.flush();
  assert.deepEqual([f.results()['set-refused'].ok, f.results()['set-refused'].error.code], [false, 'KanbangerRejected']);

  const g = exporterFixture(t);
  const ex2 = edgeExporter({ ...g.options, commands: { operations: ['SetIssueState'] }, issues: { kanbanger: fakeIssueKanbanger({ fail: down }) } }); t.after(() => ex2.close());
  g.queue([command('set-down', 'SetIssueState', { issueId: uuid(1), target: 'done' })]);
  await ex2.flush(); await ex2.flush();
  assert.equal(g.results()['set-down'], undefined, 'transient: no result, the edge re-sends it');

  const h = exporterFixture(t);
  const ex3 = edgeExporter({ ...h.options, commands: { operations: ['SetIssueState'] } }); t.after(() => ex3.close());
  h.queue([command('set-none', 'SetIssueState', { issueId: uuid(1), target: 'done' })]);
  await ex3.flush(); await ex3.flush();
  assert.equal(h.results()['set-none'].error.code, 'NotSupported');
});

test('edge rejects workspace drift for both state changes and dispatch before any writes', async t => {
  const context = { ...execContext, issueProjects: [{ ...policy.issueProjects[0], workspaceId: 'other-workspace' }] };
  const f = exporterFixture(t, { Klass: ExecutionCoordinator, context });
  const kanbanger = fakeIssueKanbanger();
  const exporter = edgeExporter({ ...f.options, commands: { operations: ['DispatchIssue', 'SetIssueState'], coordinator: f.coordinator },
    issues: { kanbanger, dispatch: { executionProfileId: 'p' }, forge: {} } });
  t.after(() => exporter.close());
  f.queue([command('dispatch', 'DispatchIssue', { issueId: uuid(1) }), command('set', 'SetIssueState', { issueId: uuid(1), target: 'in_review' })]);
  await exporter.flush(); await exporter.flush();
  for (const key of ['dispatch', 'set']) assert.equal(f.results()[key].error.code, 'Forbidden');
  assert.equal(f.coordinator.db.prepare('SELECT COUNT(*) AS n FROM coordination_plan').get().n, 0);
  assert.deepEqual(kanbanger.calls.map(c => c[0]).sort(), ['mirror', 'resolve']);
});

test('DispatchIssue creates a one-item plan, starts it and requests the execution, idempotently', async t => {
  const f = exporterFixture(t, { Klass: ExecutionCoordinator });
  const kanbanger = fakeIssueKanbanger();
  const forge = { defaultBranch: async repo => { assert.equal(repo, 'gmackie/bob'); return 'master'; }, branchHead: async (repo, branch) => { assert.equal(branch, 'master'); return 'f'.repeat(40); } };
  const refreshed = [];
  const exporter = edgeExporter({ ...f.options, commands: { operations: ['DispatchIssue'], coordinator: f.coordinator }, issues: { kanbanger, mirror: { refresh: id => refreshed.push(id) }, dispatch: { executionProfileId: 'bob-claude' }, forge } }); t.after(() => exporter.close());
  f.queue([command('dispatch-1', 'DispatchIssue', { issueId: uuid(1) })]);
  await exporter.flush(); await exporter.flush();
  // Delivered again (the edge re-sends until it sees a result): a replay, not a second plan.
  f.queue([command('dispatch-1', 'DispatchIssue', { issueId: uuid(1) })]);
  await exporter.flush(); await exporter.flush();
  const result = f.results()['dispatch-1'];
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.operation.state, 'accepted');
  const plans = f.coordinator.db.prepare('SELECT id, definition, state FROM coordination_plan').all();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].state, 'active');
  const [item] = JSON.parse(plans[0].definition).items;
  assert.match(item.itemId, /^issue-BOB-1-[a-f0-9]{12}$/);
  assert.deepEqual(item.issue, { integrationId: 'kanbanger', workspaceId: 'gmacko', teamId: 'GMA', projectId: 'proj-bob', issueId: uuid(1), identifier: 'BOB-1' });
  assert.equal(item.completionTarget, 'production');
  const attempt = JSON.parse(f.coordinator.db.prepare('SELECT request FROM coordination_attempt').get().request);
  assert.deepEqual({ branch: attempt.workspace.branch, base: attempt.workspace.baseRevision, profile: attempt.executionProfileId, title: attempt.work.title },
    { branch: 'bob/BOB-1-fix-the-floor', base: 'f'.repeat(40), profile: 'bob-claude', title: 'BOB-1: Fix the floor' });
  assert.match(attempt.work.instructions, /markIssueDone: false/);
  assert.match(attempt.work.instructions, /Collapse empty stations\.$/);
  assert.deepEqual(attempt.work.acceptanceCriteria, ['The floor hides empty stations.', 'The station count remains accurate.']);
  assert.equal(f.coordinator.db.prepare('SELECT COUNT(*) AS n FROM coordination_attempt').get().n, 1);
  assert.ok(refreshed.includes(uuid(1)));
});

test('DispatchIssue refuses without a dispatch profile, outside the policy, or for a closed issue', async t => {
  const f = exporterFixture(t, { Klass: ExecutionCoordinator });
  const forge = { defaultBranch: async () => 'master', branchHead: async () => 'f'.repeat(40) };
  const outside = fakeIssueKanbanger();
  outside.mirrorIssue = async id => ({ ...node(1, { project: { id: 'proj-other', name: 'Other' } }), id });
  const closed = fakeIssueKanbanger();
  closed.mirrorIssue = async id => ({ ...node(1, { state: { name: 'Done', type: 'completed' } }), id });
  const cases = [
    ['no-profile', { kanbanger: fakeIssueKanbanger(), forge }, 'NotSupported'],
    ['no-forge', { kanbanger: fakeIssueKanbanger(), dispatch: { executionProfileId: 'p' } }, 'NotSupported'],
    ['outside', { kanbanger: outside, dispatch: { executionProfileId: 'p' }, forge }, 'Forbidden'],
    ['mismatched-repo', { kanbanger: fakeIssueKanbanger(), dispatch: { executionProfileId: 'p', repository: 'gmackie/other' }, forge }, 'NotSupported'],
    ['closed', { kanbanger: closed, dispatch: { executionProfileId: 'p' }, forge }, 'InvalidTransition'],
  ];
  for (const [id, issues, code] of cases) {
    const exporter = edgeExporter({ ...f.options, checkpoint: join(f.dir, `${id}.sqlite`), commands: { operations: ['DispatchIssue'], coordinator: f.coordinator }, issues });
    f.queue([command(id, 'DispatchIssue', { issueId: uuid(1) })]);
    await exporter.flush(); await exporter.flush();
    exporter.close();
    assert.equal(f.results()[id]?.error?.code, code, id);
  }
  assert.equal(f.coordinator.db.prepare('SELECT COUNT(*) AS n FROM coordination_plan').get().n, 0);
});

const cloudTarget = { ...target, environmentId: 'cloudflare-bob' };
const baseRevision = 'f'.repeat(40);
const revision = 'rev-1';
const instructions = 'Collapse empty stations.';
const intentText = JSON.stringify({ instructions, criteria: [{ id: 'floor', text: 'The empty floor is hidden.' }] });
const sha256 = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const grant = {
  issueId: uuid(1), projectId: BOB.id, teamId: TEAM.key, expectedVersion: String(T0 - 60_000),
  documentId: 'intent-1', revision, digest: sha256(intentText), approvalRefs: ['decision-1'],
  expiresAt: '2099-01-01T00:00:00Z', baseRevision, nonGoals: ['Release to production'],
  routes: [
    { runtime: 't3', target, executionProfileId: 'bob-claude', profileRevision: 'v1' },
    { runtime: 'cloudflare', target: cloudTarget, executionProfileId: 'pi-bob', profileRevision: 'v4' },
  ],
};
function managed(t, authorization = grant) {
  const context = { ...policy, targets: [target, cloudTarget], agentSdlc: [authorization] };
  const f = exporterFixture(t, { Klass: ExecutionCoordinator, context });
  const kanbanger = fakeIssueKanbanger();
  kanbanger.readIntent = async () => intentText;
  const forge = { defaultBranch: async () => 'master', branchHead: async () => baseRevision };
  let clock = T0;
  const exporter = edgeExporter({ ...f.options, now: () => clock, commands: { operations: ['DispatchIssue'], coordinator: f.coordinator },
    issues: { kanbanger, dispatch: { executionProfileId: 'legacy' }, forge } });
  t.after(() => exporter.close());
  return { ...f, context, kanbanger, forge, async dispatch(id, input) {
    clock += 60000;
    f.queue([command(id, 'DispatchIssue', { issueId: uuid(1), expectedVersion: T0 - 60_000, ...input })]);
    await exporter.flush(); await exporter.flush();
    return f.results()[id];
  } };
}

test('managed routes refuse legacy targets even when the policy and grant agree', () => {
  const legacy = { ...target, repository: { ...target.repository, integrationId: 'forgegraph' } };
  const assignment = { ...grant, routes: [{ ...grant.routes[0], target: legacy }] };
  const issue = trackedIssueOf(node(1), { ...policy, targets: [legacy], agentSdlc: [assignment] });
  assert.equal(issue.dispatchable, false);
  assert.deepEqual(issue.runtimes, []);
});

test('a reviewed issue offers both runtimes and pins the exact intent to the selected target', async t => {
  for (const route of grant.routes) {
    const f = managed(t);
    assert.deepEqual(trackedIssueOf(node(1), f.context).runtimes, ['t3', 'cloudflare']);
    const result = await f.dispatch('issue-start', { runtime: route.runtime });
    assert.equal(result?.ok, true, JSON.stringify(result));
    const { snapshot, definition } = f.coordinator.item(result.operation.resourceId);
    const request = JSON.parse(f.coordinator.attempt(snapshot.currentAttemptId).request);
    assert.deepEqual(request.target, route.target);
    assert.equal(request.executionProfileId, route.executionProfileId);
    assert.deepEqual(request.work.acceptanceCriteria, ['The empty floor is hidden.']);
    assert.match(request.work.instructions, /Collapse empty stations/);
    assert.equal(definition.items[0].completionTarget, 'execution');
    assert.equal(snapshot.agentRun.runtime, route.runtime);
    assert.equal(snapshot.agentRun.revision, revision);
    const saved = f.coordinator.runManifest(request.attemptId);
    assert.equal(saved.intent.planningOwner, 'kanbanger');
    assert.deepEqual(saved.intent.taskRefs, [{ id: uuid(1), expectedVersion: String(T0 - 60_000) }]);
    assert.equal(saved.intent.subjectPins[0].digest, grant.digest);
    assert.equal(saved.intent.acceptedCriteria[0].revision, revision);
    assert.equal(saved.intent.contextManifestDigest, request.issueSnapshotRef);
    assert.equal(saved.actor.id, 'bob-user-1');
    assert.equal(saved.profileRevision, route.profileRevision);
    assert.equal(saved.source.revision, baseRevision);
    assert.equal(saved.source.subject.provider, 'github');
    assert.equal(saved.runtime, route.runtime);
    assert.equal(snapshot.agentRun.workLink.from.id, request.attemptId);
    assert.equal(snapshot.agentRun.workLink.to.id, uuid(1));
    assert.equal(snapshot.agentRun.workLink.relation, 'implements');
    assert.equal(snapshot.agentRun.workLink.visibility, 'private');
    assert.equal(f.coordinator.call('GetItem', { contractVersion: '1', resourceId: request.itemId }).item.agentRun.manifestDigest, sha256(canonical(saved)));
    assert.equal((await f.dispatch('issue-start', { runtime: route.runtime })).operation.operationId, result.operation.operationId);
    assert.equal(f.coordinator.db.prepare('SELECT count(*) n FROM coordination_attempt').get().n, 1);
  }
});

test('unapproved, changed, expired and ambiguous assignments have no coordination effects', async t => {
  const cases = [
    [{ ...grant, approvalRefs: [] }, {}, 'Forbidden'],
    [{ ...grant, expiresAt: '2000-01-01T00:00:00Z' }, {}, 'Forbidden'],
    [{ ...grant, routes: [grant.routes[0]] }, {}, 'Forbidden'],
    [{ ...grant, digest: sha256('superseded') }, {}, 'VersionConflict'],
    [{ ...grant, baseRevision: 'b'.repeat(40) }, {}, 'VersionConflict'],
    [grant, { expectedVersion: T0 }, 'VersionConflict'],
    [grant, { runtime: 'unknown' }, 'InvalidRequest'],
    [grant, { runtime: undefined, expectedVersion: undefined }, 'Forbidden'],
  ];
  for (const [authorization, input, code] of cases) {
    const f = managed(t, authorization);
    const result = await f.dispatch('refuse', { runtime: 'cloudflare', ...input });
    assert.equal(result?.error?.code, code, JSON.stringify(result));
    assert.equal(f.coordinator.db.prepare('SELECT COUNT(*) n FROM coordination_plan').get().n, 0);
  }
});

test('a worker rechecks the intent and git head before first submission, even after a restart', async t => {
  const f = managed(t);
  const result = await f.dispatch('run', { runtime: 'cloudflare' });
  assert.ok(result?.ok);
  const run = new ExecutionCoordinator({ database: join(f.dir, 'coordination.sqlite'), context: f.context });
  t.after(() => run.close());
  let submits = 0;
  const port = { requireCapabilities: async () => {}, submit: async () => { submits++; } };
  f.kanbanger.readIntent = async () => 'changed';
  const outcome = await run.dispatchOne(port, { verifyRun: { kanbanger: f.kanbanger, forge: f.forge } });
  assert.equal(outcome.state, 'authorization-held');
  assert.equal(submits, 0);
  assert.equal(run.item(result.operation.resourceId).snapshot.state, 'reserved');
});

test('Cloudflare admission recovers by request ID and accepts only its own evidence', async t => {
  const f = managed(t);
  const result = await f.dispatch('run', { runtime: 'cloudflare' });
  const c = f.coordinator;
  const opts = { verifyRun: { kanbanger: f.kanbanger, forge: f.forge } };
  let admission, request, submits = 0;
  const port = {
    requireCapabilities: async () => {}, find: async () => admission,
    submit: async r => {
      submits++; request = r;
      admission = { contractVersion: '1', attemptId: r.attemptId, requestId: r.requestId, executionId: 'ex',
        target: r.target, thread: { environmentId: r.target.environmentId, projectId: 'bob', threadId: 'pi' } };
      throw new Error('lost response');
    },
  };
  assert.equal((await c.dispatchOne(port, { ...opts, now: 0 })).state, 'unknown');
  assert.equal((await c.dispatchOne(port, { ...opts, now: 70000 })).dispatched, true);
  assert.equal(submits, 1);
  assert.deepEqual(c.liveAttempts(), []);
  const status = { attemptId: request.attemptId, executionId: 'ex', checkpoint: 'verifying', inputTokens: 32, outputTokens: 8 };
  port.status = async () => status;
  await c.syncCloudflare(port);
  const item = () => c.item(result.operation.resourceId).snapshot;
  assert.equal(item().agentRun.inputTokens, 32);
  assert.equal(item().agentRun.checkpoint, 'verifying');
  status.checkpoint = 'succeeded';
  status.receipt = { contractVersion: '1', attemptId: 'wrong', executionId: 'ex', eventId: 'event1', sequence: 1,
    environmentId: 'cloudflare-bob', thread: admission.thread, occurredAt: new Date().toISOString(), outcome: 'succeeded',
    sourceSnapshot: { repository: target.repository, commitSha: baseRevision, dirty: true, treeDigest: 'd'.repeat(64),
      patchArtifactRef: 'patch:' + 'a'.repeat(64) }, evidenceRefs: ['verification:' + 'b'.repeat(64), 'patch:' + 'a'.repeat(64)] };
  await assert.rejects(c.syncCloudflare(port), { code: 'ReceiptConflict' });
  assert.equal(item().state, 'running');
  status.receipt.attemptId = request.attemptId;
  await c.syncCloudflare(port);
  assert.equal(item().state, 'completed');
  assert.equal(item().agentRun.checkpoint, 'succeeded');
  assert.equal(item().release, null);
  assert.ok(item().evidenceRefs.includes('patch:' + 'a'.repeat(64)));
  assert.equal(item().agentRun.evidence.subject.revision, baseRevision);
  assert.equal(item().agentRun.evidence.subject.digest, 'sha256:' + 'd'.repeat(64));
  assert.equal(item().agentRun.evidence.producer.id, 'ex');
  assert.equal(item().agentRun.evidence.assertionKind, 'execution-succeeded');
  assert.equal(c.db.prepare('SELECT count(*) n FROM coordination_issue_effect').get().n, 1);
});

test('T3 managed dispatch keeps its own thread, blocks a concurrent runtime, and replays across source changes', async t => {
  const f = managed(t);
  const result = await f.dispatch('first', { runtime: 't3' });
  const c = f.coordinator;
  const { executionPort } = await import('../runtime/execution-port.mjs');
  const { outputValidators } = await import('../runtime/coordinator.mjs');
  const { attemptId } = JSON.parse(c.attempt(c.item(result.operation.resourceId).snapshot.currentAttemptId).request);
  const calls = [];
  const port = executionPort({ bindings: [{ target, baseUrl: 'https://t3.test', authToken: 'private',
    runtime: 't3', workspaceId: policy.workspaceId, profiles: { 'bob-claude': 'v1' } }],
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(url);
      if (url.endsWith('/capabilities/query')) return Response.json({ contractVersion: '1', operations: ['SubmitExecution', 'FindExecution'],
        executionProfiles: ['bob-claude'], validationProfiles: [], eventResume: true, durableExecutionAdmission: true });
      assert.equal(init.headers.Authorization, 'Bearer private');
      assert.equal(body.attemptId, attemptId);
      assert.ok(!init.body.includes('approvalRefs'));
      return Response.json({ contractVersion: '1', requestId: body.requestId, attemptId, executionId: 'exec',
        thread: { environmentId: target.environmentId, projectId: target.projectId, threadId: 'thread-1' }, target });
    } });
  const second = await f.dispatch('second', { runtime: 'cloudflare' });
  assert.equal(second.error.code, 'CapacityUnavailable');
  assert.equal(c.db.prepare('SELECT count(*) n FROM coordination_plan').get().n, 1);
  const sent = await c.dispatchOne(port, { verifyRun: { kanbanger: f.kanbanger, forge: f.forge } });
  assert.ok(sent.dispatched, JSON.stringify(sent));
  assert.equal(c.liveAttempts()[0].thread.threadId, 'thread-1');
  assert.equal(calls.length, 2);
  f.kanbanger.mirrorIssue = async () => null;
  assert.equal((await f.dispatch('first', { runtime: 't3' })).operation.operationId, result.operation.operationId);
  const get = c.call('GetItem', { contractVersion: '1', resourceId: result.operation.resourceId });
  assert.ok(outputValidators.get('GetItem')(get), JSON.stringify(outputValidators.get('GetItem').errors));
});

test('managed runs cannot be marked accepted by a manual Done command in Bob', async t => {
  const f = managed(t);
  const exporter = edgeExporter({ ...f.options, checkpoint: join(f.dir, 'accept.sqlite'),
    commands: { operations: ['SetIssueState'], coordinator: f.coordinator }, issues: { kanbanger: f.kanbanger } });
  t.after(() => exporter.close());
  f.queue([command('mark', 'SetIssueState', { issueId: uuid(1), target: 'done' })]);
  await exporter.flush(); await exporter.flush();
  assert.equal(f.results().mark.error?.code, 'Forbidden');
  assert.equal(f.kanbanger.calls.filter(([op]) => op === 'update').length, 0);
});

test('cancellation during revalidation cannot start a Cloudflare execution', async t => {
  const f = managed(t);
  const result = await f.dispatch('race', { runtime: 'cloudflare' });
  const c = f.coordinator;
  const item = () => c.item(result.operation.resourceId).snapshot;
  f.kanbanger.readIntent = async () => {
    c.call('CancelItem', { contractVersion: '1', commandId: 'stop', itemId: item().itemId,
      expectedVersion: item().resourceVersion }, { idempotencyKey: 'stop' });
    return intentText;
  };
  let submitted = 0;
  const port = { requireCapabilities: async () => {}, submit: async () => { submitted++; }, find: async () => null };
  const opts = { now: 1, verifyRun: { kanbanger: f.kanbanger, forge: f.forge } };
  await c.dispatchOne(port, opts);
  await c.dispatchOne(port, { ...opts, now: 70000 });
  assert.equal(submitted, 0);
  assert.equal(item().state, 'cancelled');
});

test('a revoked operator grant prevents dispatch without a worker restart', async t => {
  const f = managed(t);
  const result = await f.dispatch('run', { runtime: 't3' });
  let submissions = 0;
  const port = { requireCapabilities: async () => {}, submit: async () => { submissions++; } };
  const outcome = await f.coordinator.dispatchOne(port, { verifyRun: {
    kanbanger: f.kanbanger, forge: f.forge, readPolicy: () => ({ ...f.context, agentSdlc: [] }),
  } });
  assert.equal(submissions, 0);
  assert.equal(outcome.state, 'authorization-held');
  assert.equal(f.coordinator.item(result.operation.resourceId).snapshot.agentRun.checkpoint, 'authorization-held');
});

test('Cloudflare cancellation during checkout records no fictitious source, retries keep the original manifest', async t => {
  const f = managed(t);
  const c = f.coordinator;
  const result = await f.dispatch('run', { runtime: 'cloudflare' });
  const item = () => c.item(result.operation.resourceId).snapshot;
  const port = {
    requireCapabilities: async () => {},
    submit: async r => ({ contractVersion: '1', attemptId: r.attemptId, requestId: r.requestId, executionId: 'exec',
      target: r.target, thread: { environmentId: r.target.environmentId, projectId: 'bob', threadId: 'pi' } }),
    status: async (request, admission, manifest, cancelling) => {
      assert.equal(cancelling, true);
      return { attemptId: request.attemptId, executionId: admission.executionId, checkpoint: 'cancelled',
        inputTokens: 0, outputTokens: 0, failure: 'cancelled' };
    },
  };
  const sent = await c.dispatchOne(port, { verifyRun: { kanbanger: f.kanbanger, forge: f.forge } });
  const previousAttemptId = sent.attemptId;
  const cancel = c.call('CancelItem', { contractVersion: '1', commandId: 'stop', itemId: item().itemId,
    expectedVersion: item().resourceVersion }, { idempotencyKey: 'stop' });
  assert.equal(cancel.state, 'accepted');
  await c.syncCloudflare(port);
  assert.equal(item().state, 'cancelled');
  assert.deepEqual(item().evidenceRefs, []);
  c.call('RetryItem', { contractVersion: '1', commandId: 'retry', itemId: item().itemId,
    previousAttemptId, expectedVersion: item().resourceVersion, reason: 'retry' }, { idempotencyKey: 'retry' });
  assert.notEqual(item().currentAttemptId, previousAttemptId);
  assert.deepEqual(c.runManifest(item().currentAttemptId), c.runManifest(previousAttemptId));
  assert.equal(item().agentRun.checkpoint, 'reserved');
});

test('policy-only changes update the issue mirror while retaining the Kanbanger timestamp', async t => {
  const context = { ...policy, targets: [target, cloudTarget], agentSdlc: [grant] };
  const f = mirrorFixture(t, { nodes: [node(1)], context });
  await f.mirror.step();
  const first = f.posts[0].upserts[0];
  assert.deepEqual(first.runtimes, ['t3', 'cloudflare']);
  context.agentSdlc = [];
  f.mirror.refresh(uuid(1));
  await f.mirror.step();
  const revoked = f.posts.at(-1).upserts[0];
  assert.ok(revoked.version > first.version);
  assert.equal(revoked.updatedAt, first.updatedAt);
  assert.equal(revoked.dispatchable, false);
  assert.deepEqual(revoked.runtimes, []);
});

test('managed turns bind an ordered criterion map and runtime-specific proof instructions into the submitted work', async t => {
  const criteria = [{ id: 'offline', text: 'Filter offline' }, { id: 'motion', text: 'Show the drawer' }];
  const raw = JSON.stringify({instructions, criteria});
  for (const { runtime } of grant.routes) {
    const f = managed(t, {...grant, digest: sha256(raw)});
    f.kanbanger.readIntent = async () => raw;
    const result = await f.dispatch('intent-turn', {runtime});
    assert.ok(result?.ok);
    const { snapshot } = f.coordinator.item(result.operation.resourceId);
    const manifest = f.coordinator.runManifest(snapshot.currentAttemptId);
    let submitted;
    await f.coordinator.dispatchOne({ requireCapabilities: async () => {}, submit: async request => {
      submitted = request;
      return {contractVersion:'1', requestId:request.requestId,attemptId:request.attemptId,executionId:'proof',
        target:request.target,thread:{environmentId:request.target.environmentId,projectId:'bob',threadId:'session'}};
    } }, {verifyRun:{kanbanger:f.kanbanger,forge:f.forge}});
    assert.ok(submitted);
    const {work} = submitted;
    assert.deepEqual(work.acceptanceCriteria, criteria.map(c => c.text));
    assert.equal(manifest.workDigest,sha256(canonical(work)));
    const [header, ...body] = work.instructions.split('\n');
    assert.deepEqual(JSON.parse(header), {documentId:grant.documentId, revision, criterionIds:['offline','motion']});
    assert.ok(body.join('\n').endsWith(instructions+'\nOut of scope: Release to production'));
    assert.ok(body.join('\n').includes('$bob-intent-turn'));
    assert.equal(body.join('\n').includes('$bob-monitor-delivery'), runtime === 't3');
    assert.ok(!work.instructions.includes(grant.approvalRefs[0]));
    assert.match(work.instructions, /markIssueDone: false/);
  }
});

test('a near-limit intent retains every approved character and criterion', async t => {
  const original = 'a'.repeat(16000);
  const raw = JSON.stringify({instructions:original,criteria:[{id:'c1',text:'Preserve this'}]});
  const f = managed(t, {...grant, nonGoals: [], digest:sha256(raw)});
  f.kanbanger.readIntent = async () => raw;
  const result = await f.dispatch('long-turn', {runtime:'t3'});
  assert.equal(result.ok,true);
  const {snapshot} = f.coordinator.item(result.operation.resourceId);
  const {work} = JSON.parse(f.coordinator.attempt(snapshot.currentAttemptId).request);
  assert.equal(work.instructions,original);
  assert.deepEqual(work.acceptanceCriteria,['Preserve this']);
});

for (const version of [undefined, 1]) test(`queued guide ${version} revalidates unchanged and still rejects tampering`, async t => {
  const { verifyBeforeSubmit } = await import('../runtime/agent-sdlc.mjs');
  const f = managed(t);
  const result = await f.dispatch('queued', {runtime:'t3'});
  const { snapshot } = f.coordinator.item(result.operation.resourceId);
  const request = JSON.parse(f.coordinator.attempt(snapshot.currentAttemptId).request);
  const manifest = f.coordinator.runManifest(request.attemptId);
  delete manifest.intent.contextManifestDigest;

  if (version === 1) {
    manifest.turnGuideVersion = version;
    request.work.instructions = request.work.instructions.split('\n').filter(line => !line.includes('markIssueDone')).join('\n');
  } else {
    delete manifest.turnGuideVersion;
    request.work.instructions = instructions + '\nOut of scope: Release to production';
  }
  manifest.workDigest = sha256(canonical(request.work));
  request.issueSnapshotRef = manifest.intent.contextManifestDigest = sha256(canonical(manifest));
  const recheck = () => verifyBeforeSubmit(f.coordinator,request,manifest,{kanbanger:f.kanbanger,forge:f.forge});
  await recheck();
  request.work.instructions += ' extra';
  await assert.rejects(recheck(), {code:'VersionConflict'});
});
