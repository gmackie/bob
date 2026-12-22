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

/** Only opaque IDs may be mapped. A qualified target already pins its repository. */
export function githubRepository(repository, repositories = {}) {
  const key = repository?.repositoryId;
  if (repository?.integrationId !== 'github' || !id(key) || !repositories) return null;
  const repo = Object.hasOwn(repositories, key) ? repositories[key] : key;
  if (key.includes('/') && repo !== key) return null;
  return typeof repo === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) &&
    !/^\.{1,2}$/.test(repo.split('/')[1]) ? repo : null;
}

function authorization(policy, node, repositories) {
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
        !id(route.profileRevision) || targets.has(canonical(route.target)) || !githubRepository(route.target?.repository, repositories) ||
        !policy.targets.some(target => canonical(target) === canonical(route.target))) return null;
    seen.add(route.runtime);
    targets.add(canonical(route.target));
  }
  return grant;
}

export function offeredRuntimes(policy, node, repositories = policy?.release?.repositories) {
  const grant = authorization(policy, node, repositories);
  return grant && String(Date.parse(node.updatedAt)) === grant.expectedVersion
    ? grant.routes.map(route => route.runtime) : [];
}

// A managed turn may run in a different repository without Bob's installed skills.
// Bind the portable instructions to workDigest before admission, never at transport time.
export const implementationHandoff = 'Finish the implementation run with markIssueDone: false. Report the tested revision, evidence and gaps per criterion. Leave acceptance and issue closure to independent verification in Kanbanger.';

function turnInstructions(runtime, grant, criteria, original, version) {
  const header = JSON.stringify({ documentId: grant.documentId, revision: grant.revision,
    criterionIds: criteria.map(c => c.id) });
  const common = 'Use $bob-intent-turn if installed. Match criterionIds to acceptanceCriteria in order. ' +
    'Stay within the reviewed scope. Check each behavior, add durable tests for regressions and use isolated ephemeral probes for one-off risks. ' +
    'For UI changes inspect screenshots and record and review video for motion or interactions. ' +
    'Report observed evidence or gaps by criterion ID and tested revision. Never infer a pass from missing evidence.';
  const execution = runtime === 'cloudflare'
    ? 'File-only sandbox. Write relevant tests for host verification. Leave execution, capture and delivery checks to the host. Identify outstanding checks.'
    : 'Use $bob-monitor-delivery if installed. Once a candidate is published, follow its Runway flight, build attempts and Verify output read-only. ' +
      'Match repository, SHA, scope and run ID. Confirm terminal receipts separately. If publication follows this turn, hand off monitoring without waiting on yourself.';

  // Keep space for the complete approved text even for legacy documents near the wire limit.
  const handoff = version === 2 ? [implementationHandoff] : [];

  for (const prefix of [[header, common, execution, ...handoff], [header, 'Use $bob-intent-turn for the ordered acceptance criteria.', ...handoff]]) {
    const combined = [...prefix, original].join('\n');
    if (combined.length <= 16000) return combined;
  }
  return original;
}

export function resolveRun(options) {
  return buildRun(options, 2);
}

async function buildRun({ policy, node, runtime, expectedVersion, actor, kanbanger, forge, repositories = {} }, guideVersion) {
  const grant = authorization(policy, node, repositories);
  const route = grant?.routes.find(route => route.runtime === runtime);
  if (!route || !text(actor, 200)) fail('Forbidden', 'No current grant for this issue and runtime', 403);
  if (node.archivedAt || ['completed', 'canceled'].includes(node.state?.type) ||
      Date.parse(node.updatedAt) !== expectedVersion || grant.expectedVersion !== String(expectedVersion)) {
    fail('VersionConflict', 'The Kanbanger issue changed since approval');
  }
  const { target, executionProfileId, profileRevision } = route;
  const workspaceId = policy.workspaceId;
  const repo = githubRepository(target.repository, repositories);
  if (!repo) fail('TargetMismatch', 'No registered repository');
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
  const work = { title: (node.identifier + ': ' + node.title).slice(0, 240),
    instructions: guideVersion ? turnInstructions(runtime, grant, criteria, instructions, guideVersion) : instructions,
    acceptanceCriteria: criteria.map(c => c.text) };
  const manifest = {
    intent, runtime, target, executionProfileId, profileRevision, expiresAt,
    actor: { ...scope, provider: 'bob', kind: 'principal', id: actor },
    source: { subject: { ...scope, provider: 'github', kind: 'repository', id: target.repository.repositoryId },
      revision: grant.baseRevision },
    repository: repo, projectId: grant.projectId, teamId: grant.teamId, workDigest: sha(work),
  };

  if (guideVersion) manifest.turnGuideVersion = guideVersion;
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

  // Queued requests still revalidate against their original instructions.
  if (![undefined, 1, 2].includes(manifest.turnGuideVersion)) fail('VersionConflict', 'Unknown turn guide');
  const current = await buildRun({ ...services, policy, node, runtime: manifest.runtime,
    expectedVersion: Number(task.expectedVersion), actor: manifest.actor.id }, manifest.turnGuideVersion);
  if (Date.parse(manifest.expiresAt) <= Date.now() || sha(current.manifest) !== sha(manifest) || sha(request.work) !== manifest.workDigest ||
      request.issueSnapshotRef !== manifest.intent.contextManifestDigest || request.workspace.baseRevision !== manifest.source.revision ||
      canonical(request.target) !== canonical(manifest.target) || request.executionProfileId !== manifest.executionProfileId) {
    fail('VersionConflict', 'The approved assignment has changed');
  }
}
