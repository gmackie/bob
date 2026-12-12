import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

const sha = data => createHash('sha256').update(data).digest('hex');
const id = (x, n = 128) => typeof x === 'string' && x.length > 0 && x.length <= n;
const canonical = value => JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
const problem = (code, status) => Response.json({ status, code, title: code, retryable: status >= 500 }, { status });
const submit = '/api/v1/execution/requests';
const lookup = submit + '/query';
const cancel = '/api/v1/execution/cancel';
const statusPath = '/api/v1/execution/status';
const capabilities = '/api/v1/coordination/capabilities/query';

export async function serve(req, env) {
  const supplied = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from('Bearer ' + env.BOB_TOKEN);
  if (!env.BOB_TOKEN || env.BOB_TOKEN.length < 32 || expected.length !== supplied.length ||
      !timingSafeEqual(expected, supplied)) return problem('Forbidden', 401);
  const path = new URL(req.url).pathname;
  if (req.method !== 'POST' || ![submit, lookup, cancel, statusPath, capabilities].includes(path)) return problem('NotFound', 404);
  if (Number(req.headers.get('content-length')) > 512000) return problem('InvalidRequest', 413);
  const body = await req.json().catch(() => null);
  if (body?.contractVersion !== '1') return problem('InvalidRequest', 400);
  if (path === capabilities) return Response.json({ contractVersion: '1',
    operations: ['SubmitExecution', 'FindExecution', 'CancelExecution'], executionProfiles: [env.PROFILE],
    validationProfiles: [], eventResume: false, durableExecutionAdmission: true });
  if (!id(body.requestId)) return problem('InvalidRequest', 400);
  const key = sha(canonical([env.WORKSPACE, env.TARGET, body.requestId]));
  const headers = new Headers(req.headers);
  headers.delete('authorization');
  headers.delete('content-length');
  return env.RUNS.get(env.RUNS.idFromName(key)).fetch(new Request(req.url, { method: 'POST', headers, body: JSON.stringify(body) }));
}

function validRequest(body) {
  return [body.attemptId, body.itemId, body.planId].every(x => id(x)) && Number.isSafeInteger(body.planVersion) &&
    body.planVersion > 0 && /^sha256:[a-f0-9]{64}$/.test(body.issueSnapshotRef) &&
    /^[a-f0-9]{40}$/.test(body.workspace?.baseRevision) && id(body.workspace.branch, 240) &&
    id(body.work?.title, 240) && id(body.work.instructions, 16000) && Array.isArray(body.work.acceptanceCriteria) &&
    body.work.acceptanceCriteria.length > 0 && body.work.acceptanceCriteria.length <= 50 &&
    body.work.acceptanceCriteria.every(c => id(c, 2000));
}

// Called under blockConcurrencyWhile. Admission and alarm precede any external side effects.
export async function handle(req, env, storage, abort) {
  const path = new URL(req.url).pathname;
  const body = await req.json();
  const state = await storage.get('run');
  if (path === submit) {
    if (!validRequest(body) || req.headers.get('idempotency-key') !== body.requestId) return problem('InvalidRequest', 400);
    if (canonical(body.target) !== canonical(env.TARGET) || body.executionProfileId !== env.PROFILE ||
        req.headers.get('x-bob-workspace') !== env.WORKSPACE || req.headers.get('x-bob-profile-revision') !== env.PROFILE_REVISION ||
        req.headers.get('x-bob-repository') !== env.REPOSITORY) return problem('TargetMismatch', 409);
    if (state) return canonical(body) === canonical(state.request)
      ? Response.json(state.admission) : problem('IdempotencyConflict', 409);
    const expires = Date.parse(req.headers.get('x-bob-expires'));
    if (!(expires > Date.now())) return problem('Forbidden', 403);
    const { requestId, attemptId, target } = body;
    const executionId = crypto.randomUUID();
    const admission = { contractVersion: '1', requestId, attemptId, target, executionId,
      thread: { environmentId: target.environmentId, projectId: target.projectId, threadId: executionId } };
    await storage.setAlarm(Date.now() + 1);
    await storage.put('run', { request: body, admission, profile: env.PROFILE_REVISION, deadline: Math.min(expires, Date.now() + 900000),
      status: { attemptId, executionId, checkpoint: 'admitted', inputTokens: 0, outputTokens: 0 } });
    return Response.json(admission);
  }
  if (!state) return problem('NotFound', 404);
  const { admission, status } = state;
  if (path === lookup) return body.environmentId === admission.target.environmentId
    ? Response.json(admission) : problem('TargetMismatch', 409);
  if (body.attemptId !== admission.attemptId || body.executionId !== admission.executionId) return problem('TargetMismatch', 409);
  if (path === cancel) {
    if (canonical(admission.thread) !== canonical(body.thread) || !id(body.commandId) ||
        body.commandId !== req.headers.get('idempotency-key')) return problem('InvalidRequest', 400);
    if (!status.receipt && !status.failure) {
      await storage.put('cancel', true);
      abort?.();
    }
    return Response.json({ contractVersion: '1', commandId: body.commandId, operationId: admission.executionId,
      resourceId: state.request.itemId, state: 'accepted', resourceVersion: 1, error: null });
  }
  return Response.json(status);
}

async function evidence(env, state, result) {
  const { request, admission, status } = state;
  const { tree, patch, exitCode, stdout, stderr } = result;
  if (!/^[a-f0-9]{40}$/.test(tree) || typeof patch !== 'string' || !Number.isInteger(exitCode)) throw new Error('Invalid evidence');
  const put = async (kind, content) => {
    const key = kind + ':' + sha(content);
    await env.EVIDENCE.put(key, content);
    return key;
  };
  const patchArtifactRef = patch ? await put('patch', patch) : undefined;
  const check = await put('verification', canonical({ attemptId: request.attemptId, snapshot: request.issueSnapshotRef,
    profile: state.profile, model: env.MODEL, check: sha(env.VERIFY), tree, patchArtifactRef, exitCode, stdout, stderr,
    inputTokens: status.inputTokens, outputTokens: status.outputTokens }));
  return { contractVersion: '1', eventId: admission.executionId, attemptId: request.attemptId,
    environmentId: request.target.environmentId, executionId: admission.executionId, thread: admission.thread,
    sequence: 1, occurredAt: new Date().toISOString(), outcome: patch && exitCode === 0 ? 'succeeded' : 'failed',
    sourceSnapshot: { repository: request.target.repository, commitSha: request.workspace.baseRevision,
      treeDigest: sha('git-tree:' + tree), dirty: Boolean(patch), patchArtifactRef, checkProfileDigest: sha(env.VERIFY) },
    evidenceRefs: patch ? [check, patchArtifactRef] : [check] };
}

// A lost isolate resumes the same Pi submission against the same sandbox. A lost
// workspace fails closed. Terminal data is durable before cleanup is attempted.
export async function execute(storage, env, services, signal) {
  const state = await storage.get('run');
  if (!state) return;
  await storage.setAlarm(Date.now() + 60000);
  const { status, request, admission } = state;
  const sandbox = services.sandbox(admission.executionId);
  async function checkpoint(name) {
    if (await storage.get('cancel') || signal?.aborted || Date.now() >= state.deadline ||
        env.PROFILE_REVISION !== state.profile) throw new Error('Run stopped');
    status.checkpoint = name;
    await storage.put('run', state);
  }
  if (!status.receipt && !status.failure) {
    try {
      // An interrupted verifier may have changed the workspace. Do not replay it
      // against a different tree or claim a passing check after a lost result.
      if (status.checkpoint === 'verifying') throw new Error('Unknown check result');
      if (['admitted', 'checkout'].includes(status.checkpoint)) {
        await checkpoint('checkout');
        await services.checkout(sandbox, env, request);
      }
      await checkpoint('working');
      const usage = await services.pi({ sandbox, request, env, signal });
      Object.assign(status, usage);
      await checkpoint('verifying');
      const receipt = await evidence(env, state, await services.verify(sandbox, env));
      if (await storage.get('cancel') || signal?.aborted || Date.now() >= state.deadline) throw new Error('Run stopped');
      status.receipt = receipt;
      status.checkpoint = receipt.outcome;
    } catch {
      status.failure = status.checkpoint = await storage.get('cancel') ? 'cancelled' : 'failed';
    }
    await storage.put('run', state);
  }
  await sandbox.destroy();
  await storage.deleteAlarm();
}
