import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ExecutionCoordinator } from '../runtime/execution.mjs';
import { coordinationServer } from '../runtime/http.mjs';
import { createClient } from '../generated/client.mjs';
import { issueQuery, signedIssueResolver } from '../runtime/kanbanger.mjs';

const project = { integrationId: 'kanbanger', workspaceId: 'workspace', teamId: 'team', projectId: 'project' };
const target = { environmentId: 'runtime', projectId: 'checkout', repository: { integrationId: 'forgegraph', repositoryId: 'example/service' } };
const policy = { workspaceId: project.workspaceId, actorId: 'workload', targets: [target], issueProjects: [project] };
const issue = { ...project, issueId: '00000000-0000-4000-8000-000000000001', identifier: 'EX-1', url: 'https://tracker.example/issue/EX-1' };
const endpoint = 'https://tracker.example/api/workspaces/workspace/projects/project/reporter/v1/graphql';
const config = { integrationId: 'kanbanger', mode: 'signed-issue-read', endpoint };
const proof = { url: endpoint, authorization: 'Bearer test.assertion.only',
  body: JSON.stringify({ query: issueQuery, variables: { id: issue.issueId } }) };
const row = { id: issue.issueId, identifier: issue.identifier, url: issue.url, team: { id: project.teamId }, project: { id: project.projectId } };
const denied = error => error.code === 'IssueUnverified';

test('the signed read preserves the signed bytes and admits only the returned project and issue identity', async () => {
  let sent = 0;
  const resolve = signedIssueResolver(config, proof, async (url, request) => {
    assert.equal(url, endpoint); assert.equal(request.body, proof.body); assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, proof.authorization); sent++;
    return Response.json({ data: { issue: row } });
  });
  assert.deepEqual(await resolve(issue, policy), row);
  await assert.rejects(resolve({ ...issue, issueId: '00000000-0000-4000-8000-000000000002' }, policy), denied);
  await assert.rejects(resolve({ ...issue, teamId: 'other' }, policy), denied);
  await assert.rejects(resolve(issue, { ...policy, workspaceId: 'other' }), denied);
  assert.equal(sent, 1);
  for (const returned of [{ ...row, id: 'other' }, { ...row, team: { id: 'other' } }, { ...row, project: { id: 'other' } }, { ...row, url: 'https://elsewhere.example' }])
    await assert.rejects(signedIssueResolver(config, proof, async () => Response.json({ data: { issue: returned } }))(issue, policy), denied);
  assert.throws(() => signedIssueResolver(config, { ...proof, url: 'https://elsewhere.example' }), denied);
  assert.throws(() => signedIssueResolver(config, { ...proof, authorization: 'Bearer permanent-token' }), denied);
  await assert.rejects(signedIssueResolver(config, { ...proof, body: JSON.stringify({ query: 'mutation { x }', variables: { id: issue.issueId } }) }, () => assert.fail('unexpected network access'))(issue, policy), denied);
});

const plan = (id, actorIssue) => ({ contractVersion: '1', commandId: 'create-' + id,
  plan: { items: [{ itemId: id, issue: actorIssue, target, issueSnapshotRef: 'snapshot', completionTarget: 'execution' }],
    dependencies: [], concurrencyLimit: 1, autoMerge: false } });

test('CLI requires the stdin envelope and canonical signed read for a configured workload', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bob-signed-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'context.json'), JSON.stringify(policy)); writeFileSync(join(dir, 'tracker.json'), JSON.stringify(config));
  const mock = join(dir, 'fetch.mjs');
  writeFileSync(mock, 'globalThis.fetch = async () => Response.json(' + JSON.stringify({ data: { issue: row } }) + ');');
  const args = ['--import', mock, fileURLToPath(new URL('../runtime/cli.mjs', import.meta.url)), 'CreatePlan',
    '--database', join(dir, 'work.sqlite'), '--context', join(dir, 'context.json'), '--kanbanger', join(dir, 'tracker.json'),
    '--input', '-', '--idempotency-key', 'create-cli'];
  const command = plan('cli', issue);
  const run = (flags, input) => spawnSync(process.execPath, [...args, ...flags], { input: JSON.stringify(input), encoding: 'utf8' });
  const bare = run([], command); assert.notEqual(bare.status, 0); assert.match(bare.stderr, /issue-read-stdin/);
  const invalid = run(['--issue-read-stdin'], { command, issueRead: { ...proof, url: 'https://elsewhere.example' } });
  assert.notEqual(invalid.status, 0); assert.ok(!invalid.stderr.includes(proof.authorization));
  const admitted = run(['--issue-read-stdin'], { command, issueRead: proof });
  assert.equal(admitted.status, 0, admitted.stderr); assert.equal(JSON.parse(admitted.stdout).state, 'succeeded');
});

async function reserve(store, id, executionProfileId) {
  const call = (name, body) => store.call(name, { contractVersion: '1', ...body }, { idempotencyKey: body.commandId ?? body.requestId });
  const created = call('CreatePlan', plan(id, issue));
  call('ControlPlan', { commandId: 'start-' + id, planId: created.resourceId, expectedVersion: 1, action: 'start' });
  call('RequestExecution', { requestId: 'request-' + id, attemptId: id, itemId: id,
    planId: created.resourceId, planVersion: 2, issueSnapshotRef: 'snapshot', target, executionProfileId,
    work: { title: 'Fixture', instructions: 'Verify receipt', acceptanceCriteria: ['Verified'] }, workspace: { baseRevision: 'a'.repeat(40), branch: 'fixture' } });
  const thread = { environmentId: target.environmentId, projectId: target.projectId, threadId: 'thread-' + id };
  const admission = { contractVersion: '1', requestId: 'request-' + id, executionId: 'execution-' + id, attemptId: id, thread, target };
  assert.equal((await store.dispatchOne({ requireCapabilities: async () => {}, submit: async () => admission })).dispatched, true);
  return { contractVersion: '1', eventId: 'event-' + id, environmentId: target.environmentId, executionId: admission.executionId,
    attemptId: id, sequence: 1, occurredAt: '2026-11-01T12:00:00Z', outcome: 'succeeded', thread,
    sourceSnapshot: { repository: target.repository, commitSha: 'a'.repeat(40), treeDigest: 'b'.repeat(64), dirty: false }, evidenceRefs: [] };
}

test('environment receipts route by durable attempt, policy and profile while preserving owner receipts and replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bob-workload-receipt-'));
  const database = join(dir, 'owner.sqlite'), workloadDatabase = join(dir, 'workload.sqlite');
  const context = { ...policy, actorId: 'owner', receiptEnvironmentId: target.environmentId, receiptSubject: 't3-terminal' };
  const owner = new ExecutionCoordinator({ database, context });
  const workload = new ExecutionCoordinator({ database: workloadDatabase, context: policy });
  t.after(() => { owner.close(); workload.close(); rmSync(dir, { recursive: true, force: true }); });
  const principal = { token: 'test-environment-receipt-only-credential', context, operations: ['RecordExecutionReceipt'],
    receiptRoutes: [{ database: workloadDatabase, actorId: policy.actorId, executionProfileId: 'repair', target, issueProject: project }] };
  assert.throws(() => coordinationServer({ database, principals: [{ ...principal, operations: ['CreatePlan', 'RecordExecutionReceipt'] }] }), /receipt-only/);
  const server = coordinationServer({ database, principals: [principal] });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeIdleConnections(); });
  const api = createClient({ baseUrl: 'http://127.0.0.1:' + server.address().port, headers: { Authorization: 'Bearer ' + principal.token } }).functions;
  const receipt = await reserve(workload, 'service-attempt', 'repair');
  await assert.rejects(api.recordExecutionReceipt({ ...receipt, thread: { ...receipt.thread, threadId: 'different' } }), e => e.code === 'ReceiptConflict');
  await assert.rejects(api.recordExecutionReceipt({ ...receipt, environmentId: 'different' }), e => e.code === 'Forbidden');
  const ack = await api.recordExecutionReceipt(receipt);
  assert.deepEqual(await api.recordExecutionReceipt(receipt), ack); assert.equal(ack.acceptedSequence, 1);
  const stored = workload.db.prepare("SELECT response FROM forge_receipt WHERE operation=? AND key=?").get('receipt:workload', receipt.eventId);
  assert.equal(JSON.parse(stored.response).receivedFrom, 't3-terminal');
  const old = await reserve(owner, 'legacy-attempt', 'default');
  assert.equal((await api.recordExecutionReceipt(old)).eventId, old.eventId);
  const wrong = await reserve(workload, 'wrong-profile', 'default');
  await assert.rejects(api.recordExecutionReceipt(wrong), e => e.code === 'NotFound');
  await reserve(owner, 'service-attempt', 'default');
  await assert.rejects(api.recordExecutionReceipt(receipt), e => e.code === 'ReceiptConflict');
});
