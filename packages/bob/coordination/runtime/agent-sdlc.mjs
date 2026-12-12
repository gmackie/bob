import { createHash } from 'node:crypto';
import { canonical, digest, fail } from './coordinator.mjs';

// Portable refs and ExecutionIntentManifest follow agent-sdlc/docs/buildout/01, 03 and 04.
// The grant comes only from the operator's policy. Neither an editorial stage nor a
// client-provided list of approval IDs authorizes an assignment.
const id = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const routes = new Set(['t3', 'cloudflare']);
export const sha = value => 'sha256:' + digest(value);
export const contentDigest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');

function authorization(policy, node) {
  if (!Array.isArray(policy.agentSdlc)) return null;
  const matches = policy.agentSdlc.filter(g => g?.issueId === node.id);
  const [grant] = matches;
  if (matches.length !== 1 || !policy.issueProjects.some(p => p.integrationId === 'kanbanger' &&
      p.workspaceId === policy.workspaceId && p.teamId === grant.teamId && p.projectId === grant.projectId) || grant.projectId !== node.project?.id ||
      ![node.team?.id, node.team?.key].includes(grant.teamId) || !id(grant.teamId) ||
      !id(grant.documentId) || !id(grant.revision) || !/^sha256:[a-f0-9]{64}$/.test(grant.digest) ||
      !/^[a-f0-9]{40}$/.test(grant.baseRevision) || !(Date.parse(grant.expiresAt) > Date.now()) ||
      !Array.isArray(grant.approvalRefs) || !grant.approvalRefs.length || !grant.approvalRefs.every(id) ||
      !Array.isArray(grant.nonGoals) || !grant.nonGoals.every(value => text(value, 2000)) ||
      !Array.isArray(grant.routes) || !grant.routes.length) return null;
  const seen = new Set(), targets = new Set();
  for (const route of grant.routes) {
    if (!routes.has(route?.runtime) || seen.has(route.runtime) || !id(route.executionProfileId) ||
        !id(route.profileRevision) || targets.has(canonical(route.target)) || route.target?.repository?.integrationId !== 'forgegraph' ||
        !policy.targets.some(target => canonical(target) === canonical(route.target))) return null;
    seen.add(route.runtime);
    targets.add(canonical(route.target));
  }
  return grant;
}

export function offeredRuntimes(policy, node) {
  const grant = authorization(policy, node);
  return grant && String(Date.parse(node.updatedAt)) === grant.expectedVersion
    ? grant.routes.map(route => route.runtime) : [];
}

export async function resolveRun({ policy, node, runtime, expectedVersion, actor, kanbanger, forge, repositories = {} }) {
  const grant = authorization(policy, node);
  const route = grant?.routes.find(route => route.runtime === runtime);
  if (!route || !text(actor, 200)) fail('Forbidden', 'No current grant for this issue and runtime', 403);
  if (node.archivedAt || ['completed', 'canceled'].includes(node.state?.type) ||
      Date.parse(node.updatedAt) !== expectedVersion || grant.expectedVersion !== String(expectedVersion)) {
    fail('VersionConflict', 'The Kanbanger issue changed since approval');
  }
  const { target, executionProfileId, profileRevision } = route;
  const workspaceId = policy.workspaceId;
  const repo = repositories[target.repository.repositoryId] ?? target.repository.repositoryId;
  if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo) || repo.split('/').some(x => /^\.{1,2}$/.test(x))) fail('TargetMismatch', 'No registered repository');
  const raw = await kanbanger.readIntent(workspaceId, grant);
  if (typeof raw !== 'string' || contentDigest(raw) !== grant.digest) fail('VersionConflict', 'Intent digest changed');
  let document;
  try { document = JSON.parse(raw); } catch { fail('InvalidRequest', 'Intent needs structured instructions and criteria', 400); }
  const criteria = document?.criteria;
  if (!text(document?.instructions, 16000) || !Array.isArray(criteria) || !criteria.length || criteria.length > 50 ||
      !criteria.every(c => id(c?.id) && text(c.text, 2000)) || new Set(criteria.map(c => c.id)).size !== criteria.length) {
    fail('InvalidRequest', 'Invalid intent instructions or acceptance criteria', 400);
  }
  const instructions = [document.instructions, ...grant.nonGoals.map(value => 'Out of scope: ' + value)].join('\n');
  if (instructions.length > 16000) fail('InvalidRequest', 'The approved instructions exceed the execution limit', 400);
  if (await forge.branchHead(repo, await forge.defaultBranch(repo)) !== grant.baseRevision) {
    fail('VersionConflict', 'The approved source baseline has moved');
  }
  const scope = { tenantId: workspaceId, workspaceId };
  const { revision, nonGoals, approvalRefs, expiresAt } = grant;
  const intent = {
    manifestVersion: 1, planningOwner: 'kanbanger', workspaceRef: workspaceId,
    taskRefs: [{ id: node.id, expectedVersion: grant.expectedVersion }],
    subjectPins: [{ kind: 'intent', id: grant.documentId, revision, digest: grant.digest }],
    acceptedCriteria: criteria.map(({ id }) => ({ id, revision, required: true })),
    nonGoals, permittedActions: ['source.read', 'sandbox.write', 'verify.preview'], approvalRefs,
  };
  const work = { title: (node.identifier + ': ' + node.title).slice(0, 240), instructions,
    acceptanceCriteria: criteria.map(c => c.text) };
  const manifest = {
    intent, runtime, target, executionProfileId, profileRevision, expiresAt,
    actor: { ...scope, provider: 'bob', kind: 'principal', id: actor },
    source: { subject: { ...scope, provider: 'forgegraph', kind: 'repository', id: target.repository.repositoryId },
      revision: grant.baseRevision },
    repository: repo, projectId: grant.projectId, teamId: grant.teamId, workDigest: sha(work),
  };
  intent.contextManifestDigest = sha(manifest);
  return { manifest, work };
}

// Reload the operator's grants for each admission. A missing, malformed or changed
// principal can never expand a process's original authority.
export function currentPolicy(coordinator, readPolicy) {
  const policy = readPolicy ? readPolicy() : coordinator.context;
  if (policy?.workspaceId !== coordinator.tenant || policy.actorId !== coordinator.owner ||
      !Array.isArray(policy.agentSdlc) || !Array.isArray(policy.issueProjects) || !Array.isArray(policy.targets)) {
    fail('Forbidden', 'Cannot confirm current assignment authority', 403);
  }
  return policy;
}

export async function verifyBeforeSubmit(coordinator, request, manifest, services) {
  if (!services?.kanbanger || !services.forge || !coordinator.context.agentSdlc) {
    fail('Forbidden', 'Managed dispatch requires the current policy, Kanbanger and source', 403);
  }
  const [task] = manifest.intent.taskRefs;
  const node = await services.kanbanger.mirrorIssue(task.id);
  if (!node || node.id !== task.id) fail('Forbidden', 'The approved issue is unavailable', 403);
  const policy = currentPolicy(coordinator, services.readPolicy);
  const current = await resolveRun({ ...services, policy, node, runtime: manifest.runtime,
    expectedVersion: Number(task.expectedVersion), actor: manifest.actor.id });
  if (Date.parse(manifest.expiresAt) <= Date.now() || sha(current.manifest) !== sha(manifest) || sha(request.work) !== manifest.workDigest ||
      request.issueSnapshotRef !== manifest.intent.contextManifestDigest || request.workspace.baseRevision !== manifest.source.revision ||
      canonical(request.target) !== canonical(manifest.target) || request.executionProfileId !== manifest.executionProfileId) {
    fail('VersionConflict', 'The approved assignment has changed');
  }
}
