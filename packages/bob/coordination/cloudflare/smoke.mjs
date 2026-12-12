import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import assert from 'node:assert/strict';

const token = 't'.repeat(40);
const target = { environmentId: 'cf', projectId: 'bob', repository: { integrationId: 'forgegraph', repositoryId: 'example/bob' } };
let calls = 0;
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: [
    { type: 'ESModule', path: 'dist/smoke.js', contents: `
      import worker, { AgentRun } from './worker.js';
      export default worker;
      export class LocalRun extends AgentRun {
        environment() {
          return { sandbox: () => ({ destroy: async () => {} }), checkout: async () => {},
            verify: async () => ({ tree: 'f'.repeat(40), patch: 'candidate', stdout: 'pass', stderr: '', exitCode: 0 }) };
        }
      }
    ` },
    { type: 'ESModule', path: 'dist/worker.js' },
  ], compatibilityDate: '2026-11-16', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { RUNS: { className: 'LocalRun', useSQLite: true } },
  bindings: { BOB_TOKEN: token, PROFILE: 'pi', TARGET: target, WORKSPACE: 'ws', REPOSITORY: 'example/bob',
    PROFILE_REVISION: 'v1', MODEL: 'openai/gpt-4.1-mini', ACCOUNT_ID: 'test', GATEWAY_ID: 'test', GATEWAY_TOKEN: 'mock', VERIFY: 'test' },
  r2Buckets: ['EVIDENCE'],
  outboundService: async req => {
    assert.equal(req.url, 'https://gateway.ai.cloudflare.com/v1/test/test/compat/chat/completions');
    calls++;
    const data = { id: 'mock', model: 'openai/gpt-4.1-mini', choices: [{ index: 0,
      delta: { role: 'assistant', content: 'Ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } };
    return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  },
}));
try {
  const post = (path, body = {}) => mf.dispatchFetch('http://worker.test/api/v1/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'req', 'x-bob-workspace': 'ws',
      'x-bob-repository': 'example/bob', 'x-bob-profile-revision': 'v1', 'x-bob-expires': '2099-01-01T00:00:00Z' },
    body: JSON.stringify({ contractVersion: '1', requestId: 'req', environmentId: 'cf', ...body }),
  });
  assert.deepEqual((await (await post('coordination/capabilities/query')).json()).executionProfiles, ['pi']);
  const response = await post('execution/requests/query');
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, 'NotFound');
  const admission = await (await post('execution/requests', { target, attemptId: 'a', itemId: 'i', planId: 'p', planVersion: 2,
    issueSnapshotRef: 'sha256:' + 'a'.repeat(64), executionProfileId: 'pi', workspace: { baseRevision: 'b'.repeat(40), branch: 'task' },
    work: { title: 'test', instructions: 'test', acceptanceCriteria: ['test'] } })).json();
  assert.ok(admission.executionId, JSON.stringify(admission));
  let status;
  for (let i = 0; i < 80; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    status = await (await post('execution/status', admission)).json();
    if (status.receipt || status.failure) break;
  }
  assert.equal(status.receipt?.outcome, 'succeeded', JSON.stringify({ calls, status }));
  assert.equal(status.outputTokens, 2);
  assert.equal(calls, 1);
  console.log('workerd admission, alarm, SQLite Pi session and R2 evidence passed');
} finally { await mf.dispose(); }
