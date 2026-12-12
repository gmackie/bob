import test from 'node:test';
import assert from 'node:assert/strict';
import { executionPort } from '../../runtime/execution-port.mjs';
import { outputValidators, validators } from '../../runtime/coordinator.mjs';
import { serve, handle, execute } from '../executor.mjs';

const target = { environmentId: 'cf', projectId: 'bob', repository: { integrationId: 'forgegraph', repositoryId: 'repo' } };
const authToken = 'token'.repeat(8);
const request = { contractVersion: '1', requestId: 'r', attemptId: 'a', itemId: 'i', planId: 'p', planVersion: 2,
  issueSnapshotRef: 'sha256:' + 'a'.repeat(64), target, executionProfileId: 'pi',
  work: { title: 'Task', instructions: 'Change', acceptanceCriteria: ['Verify'] },
  workspace: { baseRevision: 'a'.repeat(40), branch: 'bob/task' } };
const manifest = { runtime: 'cloudflare', profileRevision: 'v1', repository: 'owner/repo', intent: { workspaceRef: 'ws' }, expiresAt: '2099-01-01T00:00:00Z' };

function fixture() {
  const stored = new Map();
  const storage = { get: async key => structuredClone(stored.get(key)), put: async (key, value) => stored.set(key, structuredClone(value)),
    setAlarm: async time => stored.set('alarm', time), deleteAlarm: async () => stored.delete('alarm') };
  const env = { TARGET: target, WORKSPACE: 'ws', PROFILE: 'pi', PROFILE_REVISION: 'v1', REPOSITORY: 'owner/repo',
    BOB_TOKEN: authToken, RUNS: { idFromName: name => name, get: () => ({ fetch: req => handle(req, env, storage) }) } };
  const binding = { baseUrl: 'https://executor.test', target, authToken, runtime: 'cloudflare', workspaceId: 'ws', profiles: { pi: 'v1' } };
  const port = executionPort({ bindings: [binding], fetch: (url, init) => serve(new Request(url, init), env) });
  return { port, storage, env, binding, stored };
}

test('ForgeC client admits once, recovers, refuses conflicts and durably cancels', async () => {
  const { port, storage, stored, env, binding } = fixture();
  assert.equal((await serve(new Request('https://executor.test'), env)).status, 401);
  await port.requireCapabilities(request);
  assert.equal(await port.find(request), null);
  const admission = await port.submit(request, manifest);
  assert.ok(stored.has('alarm'));
  assert.ok(outputValidators.get('SubmitExecution')(admission));
  assert.deepEqual(await port.submit(request, manifest), admission);
  assert.deepEqual(await port.find(request), admission);
  await assert.rejects(port.submit({ ...request, attemptId: 'other' }, manifest), { code: 'IdempotencyConflict' });
  assert.throws(() => port.checkBinding(request, null), { code: 'TargetMismatch' });
  assert.throws(() => port.checkBinding(request, { ...manifest, profileRevision: 'v2' }), { code: 'TargetMismatch' });
  await port.status(request, admission, manifest, true);
  let started = false;
  await execute(storage, env, { sandbox: () => ({ destroy: async () => {} }), pi: () => { started = true; } });
  assert.equal(started, false);
  assert.equal((await port.status(request, admission, manifest, false)).failure, 'cancelled');
  assert.ok(!stored.has('alarm'));
  binding.authToken = 'wrong';
  await assert.rejects(port.find(request), { code: 'Forbidden' });
});

test('verification and patch evidence are required for success, infrastructure failure has no fictional tree', async () => {
  for (const scenario of ['pass', 'fail', 'empty', 'outage']) {
    const { port, storage, env, stored } = fixture();
    const admission = await port.submit(request, manifest);
    const objects = new Map();
    env.EVIDENCE = { put: async (key, value) => objects.set(key, value) };
    env.MODEL = 'model'; env.VERIFY = 'npm test';
    let destroyed = 0;
    await execute(storage, env, {
      sandbox: () => ({ destroy: async () => { destroyed++; } }),
      checkout: async () => { if (scenario === 'outage') throw new Error('down'); },
      pi: async () => ({ inputTokens: 12, outputTokens: 10 }),
      verify: async () => ({ exitCode: scenario === 'fail' ? 1 : 0, stdout: 'tests', stderr: '', patch: scenario === 'empty' ? '' : 'changed', tree: 'b'.repeat(40) }),
    });
    assert.equal(destroyed, 1);
    assert.ok(!stored.has('alarm'));
    const status = await port.status(request, admission, manifest, false);
    if (scenario === 'outage') {
      assert.equal(status.failure, 'failed');
      assert.ok(!status.receipt);
    } else {
      assert.ok(validators.get('RecordExecutionReceipt')(status.receipt), JSON.stringify(status));
      assert.equal(status.receipt.outcome, scenario === 'pass' ? 'succeeded' : 'failed');
      assert.equal(status.inputTokens, 12);
      for (const ref of status.receipt.evidenceRefs) assert.ok(objects.has(ref));
    }
  }
});
