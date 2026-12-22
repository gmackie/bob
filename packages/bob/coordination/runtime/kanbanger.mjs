import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import Ajv from 'ajv/dist/2020.js';
import { CoordinationError } from './coordinator.mjs';

/** Kanbanger's Linear-compatible GraphQL API. Reads accept an identifier such as
 * BOB-37; mutations require the issue UUID. The API key is sent the way Bob's
 * LinearClient sends it (`Authorization: <key>`) and never enters logs, errors,
 * coordination payloads or the database. */
export const defaultKanbangerEndpoint = 'https://tasks.gmac.io/graphql';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validator = new Ajv();
const criterionTitle = validator.compile({ type: 'string', pattern: '\\S', maxLength: 200 });

const proof = validator.compile({
  type: 'object', additionalProperties: false,
  required: ['issueId', 'ruleId', 'verificationKey', 'result', 'reason', 'evidenceKind', 'evidenceUrl'],
  properties: {
    issueId: { type: 'string' }, ruleId: { type: 'string' }, result: { const: 'passed' },
    verificationKey: { type: 'string', minLength: 1, maxLength: 512 },
    reason: { type: 'string', pattern: '\\S', maxLength: 1000 },
    evidenceKind: { enum: ['device', 'journey', 'observation', 'other'] },
    evidenceUrl: { type: 'string', maxLength: 2048 },
  },
});
const issueFields = 'id identifier title url state { id name type } team { id key name } project { id name }';
export const issueQuery = `query BobCoordinationIssue($id: String!) { issue(id: $id) { ${issueFields} } }`;
// BOB-99 mirror: what a board needs, plus PR attachments. No description, comments or assignee.
const mirrorFields = 'id identifier title url updatedAt archivedAt state { name type } team { id key } project { id name } attachments { nodes { url } }';

export class KanbangerError extends CoordinationError {
  constructor(code, message, { status = 502, retryable = false } = {}) { super(code, message, status); this.retryable = retryable; }
}
const clip = value => String(value ?? '').replace(/\s+/g, ' ').slice(0, 300);

/** Loads an operator-owned kanbanger.json. `token` or `tokenEnv` (an environment
 * variable name) supplies the API key. */
export function loadKanbangerConfig(path, env = process.env) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new KanbangerError('InvalidRequest', 'Kanbanger config must be an object', { status: 400 });
  const token = config.token ?? (typeof config.tokenEnv === 'string' ? env[config.tokenEnv] : undefined);
  return { ...config, token };
}

export function kanbangerClient({ endpoint = defaultKanbangerEndpoint, token, integrationId, verifier, timeoutMs = 10000, fetch: transport = fetch } = {}) {
  let url;
  try { url = new URL(endpoint); } catch { throw new KanbangerError('InvalidRequest', 'Invalid Kanbanger endpoint', { status: 400 }); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) throw new KanbangerError('InvalidRequest', 'Kanbanger endpoint must be https (http only for loopback) without credentials', { status: 400 });
  if (typeof token !== 'string' || token.length < 8 || /\s/.test(token)) throw new KanbangerError('InvalidRequest', 'A Kanbanger API token is required', { status: 400 });
  if (typeof integrationId !== 'string' || !integrationId) throw new KanbangerError('InvalidRequest', 'Kanbanger integrationId is required', { status: 400 });
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new KanbangerError('InvalidRequest', 'Invalid Kanbanger timeout', { status: 400 });
  const stateCache = new Map();

  async function request(query, variables) {
    let response;
    try {
      response = await transport(url.toString(), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: token }, body: JSON.stringify({ query, variables }) });
    } catch (error) {
      throw new KanbangerError('KanbangerUnavailable', `Kanbanger request failed: ${clip(error?.name === 'TimeoutError' ? 'timeout' : error?.message)}`, { status: 503, retryable: true });
    }
    let body = null;
    try { body = await response.json(); } catch { /* reported below */ }
    if (response.status === 401 || response.status === 403) throw new KanbangerError('KanbangerUnauthorized', `Kanbanger refused the credential (HTTP ${response.status})`, { status: 502 });
    if (response.status === 429 || response.status >= 500) throw new KanbangerError('KanbangerUnavailable', `Kanbanger is unavailable (HTTP ${response.status})`, { status: 503, retryable: true });
    if (!response.ok || !body || typeof body !== 'object') throw new KanbangerError('KanbangerRejected', `Kanbanger rejected the request (HTTP ${response.status})`);
    if (Array.isArray(body.errors) && body.errors.length) {
      const message = clip(body.errors.map(error => error?.message).join('; '));
      const notFound = body.errors.some(error => /not.?found|entity not found/i.test(error?.message ?? '') || error?.extensions?.code === 'NOT_FOUND');
      throw new KanbangerError(notFound ? 'IssueNotFound' : 'KanbangerRejected', `Kanbanger GraphQL error: ${message}`, { status: notFound ? 404 : 502 });
    }
    if (!body.data || typeof body.data !== 'object') throw new KanbangerError('KanbangerRejected', 'Kanbanger returned no data');
    return body.data;
  }
  const snapshot = issue => {
    if (!issue || typeof issue.id !== 'string' || !uuid.test(issue.id) || typeof issue.identifier !== 'string' || !issue.team?.id) throw new KanbangerError('KanbangerRejected', 'Kanbanger returned an unexpected issue shape');
    return { id: issue.id, identifier: issue.identifier, title: issue.title ?? null, url: issue.url ?? null,
      state: issue.state ? { id: issue.state.id, name: issue.state.name, type: issue.state.type } : null,
      team: { id: issue.team.id, key: issue.team.key ?? null, name: issue.team.name ?? null },
      project: issue.project ? { id: issue.project.id, name: issue.project.name ?? null } : null };
  };
  const requireUuid = id => { if (typeof id !== 'string' || !uuid.test(id)) throw new KanbangerError('InvalidRequest', 'Kanbanger mutations require an issue UUID', { status: 400 }); };

  // A verifier config must never be used for a worker, dispatch or issue
  // mutation. Its sole operation resolves one previously pinned criterion.
  if (verifier !== undefined) {
    const { workspaceId, projectId, teamId, actorId } = verifier ?? {};

    for (const id of [workspaceId, projectId, teamId, actorId]) requireUuid(id);

    if (integrationId !== 'kanbanger') {
      throw new KanbangerError('InvalidRequest', 'A verifier requires an exact workspace, project, team and account');
    }

    return { async verifyAcceptance(record) {
      if (!proof(record))
        throw new KanbangerError('InvalidRequest', 'A passing observation, evidence link and verification key are required');
      const { issueId, ruleId, verificationKey, reason, evidenceKind, evidenceUrl } = record;

      requireUuid(issueId);
      requireUuid(ruleId);
      const url = URL.canParse(evidenceUrl) ? new URL(evidenceUrl) : null;

      if (!url || url.protocol !== 'https:' || url.username || url.password)
        throw new KanbangerError('InvalidRequest', 'A credential-free HTTPS evidence link is required');

      const current = await request(`query BobAcceptance($id: String!) {
        organization { id } viewer { id }
        issue(id: $id) { id project { id } team { id } }
        issueCompletionRules(id: $id)
      }`, { id: issueId });

      if (current.organization?.id !== workspaceId || current.viewer?.id !== actorId || current.issue?.id !== issueId ||
          current.issue.project?.id !== projectId || current.issue.team?.id !== teamId)
        throw new KanbangerError('Forbidden', 'Verifier or issue outside the configured scope', { status: 403 });

      const findRule = rows => Array.isArray(rows) && rows.find(row => row?.issueId === issueId &&
        row.id === ruleId && row.verificationKey === verificationKey && row.phase === 'closing' &&
        row.event === 'acceptance.verified' && row.source === 'manual' && !row.skippedAt && !row.skippable);

      const rule = findRule(current.issueCompletionRules);

      if (!rule || (rule.subject === 'operational-observation' && evidenceKind !== 'observation'))
        throw new KanbangerError('VersionConflict', 'Stale or incompatible acceptance requirement', { status: 409 });
      // Always replay the same proof. Kanbanger rechecks the verifier, policy,
      // version and evidence atomically and can resume interrupted reconciliation.
      const input = { resolution: 'passed', verificationKey, reason: reason.trim(), evidenceKind, evidenceUrl: url.href };

      const response = await request(`mutation BobVerifyAcceptance($id: String!, $rule: String!, $input: JSON!) {
        issueCompletionRuleResolve(id: $id, ruleId: $rule, input: $input)
      }`, { id: issueId, rule: ruleId, input });

      const recorded = findRule(response.issueCompletionRuleResolve);

      if (!recorded?.satisfiedAt || recorded.approvedBy !== actorId || recorded.approvalNote !== input.reason ||
          recorded.evidenceKind !== evidenceKind || recorded.evidenceUrl !== url.href)
        throw new KanbangerError('KanbangerReadBackMismatch', 'Kanbanger did not confirm the submitted evidence');

      return { issueId, ruleId, satisfiedAt: recorded.satisfiedAt };
    } };
  }

  const client = {
    integrationId,
    async readIntent(workspaceId, { documentId, revision, projectId, digest }) {
      const part = value => {
        if (typeof value !== 'string' || !value || /^\.{1,2}$/.test(value)) throw new KanbangerError('InvalidRequest', 'Invalid document pin');
        return encodeURIComponent(value);
      };
      const base = '/api/workspaces/' + part(workspaceId) + '/documents/' + part(documentId);
      const read = async path => {
        const response = await transport(new URL(path, url).href, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: 'application/json', Authorization: 'Bearer ' + token } });
        if (!response.ok) {
          const retryable = response.status === 429 || response.status >= 500;
          throw new KanbangerError(retryable ? 'KanbangerUnavailable' : 'KanbangerRejected', 'Cannot read pinned intent', { retryable });
        }
        return response.json();
      };
      const rev = await read(base + '/revisions/' + part(revision));
      const doc = await read(base);
      if (doc?.id !== documentId || doc.workspaceId !== workspaceId || doc.kind !== 'intent' || doc.archived !== false ||
          doc.headRevisionId !== revision || (doc.projectId ?? doc.location?.projectId) !== projectId ||
          (doc.location?.projectId && doc.location.projectId !== projectId) || rev?.workspaceId !== workspaceId ||
          rev.documentId !== documentId || rev.id !== revision || 'sha256:' + rev.digest !== digest ||
          typeof rev.content?.text !== 'string') throw new KanbangerError('VersionConflict', 'The approved Kanbanger revision is no longer current', { status: 409 });
      return rev.content.text;
    },
    /** Identifier (BOB-37) or UUID → issue snapshot. */
    async resolveIssue(reference) {
      if (typeof reference !== 'string' || !reference || reference.length > 128) throw new KanbangerError('InvalidRequest', 'Invalid issue reference', { status: 400 });
      const data = await request(issueQuery, { id: reference });
      if (!data.issue) throw new KanbangerError('IssueNotFound', 'Kanbanger issue not found', { status: 404 });
      return snapshot(data.issue);
    },
    /** Team workflow states, cached per client. IDs are always discovered. */
    async workflowStates(teamId) {
      if (stateCache.has(teamId)) return stateCache.get(teamId);
      const data = await request('query BobCoordinationStates($teamId: ID!) { workflowStates(filter: { team: { id: { eq: $teamId } } }, first: 100) { nodes { id name type position } } }', { teamId });
      const states = data.workflowStates?.nodes;
      if (!Array.isArray(states) || !states.every(state => typeof state?.id === 'string' && typeof state.name === 'string')) throw new KanbangerError('KanbangerRejected', 'Kanbanger returned unexpected workflow states');
      const value = states.map(({ id, name, type, position }) => ({ id, name, type: type ?? null, position: position ?? null }));
      stateCache.set(teamId, value);
      return value;
    },
    /** Moves an issue by UUID, then reads it back and verifies the state. */
    async updateIssueState(issueId, stateId) {
      requireUuid(issueId);
      const data = await request('mutation BobCoordinationState($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }', { id: issueId, stateId });
      if (data.issueUpdate?.success !== true) throw new KanbangerError('KanbangerRejected', 'Kanbanger did not apply the state update', { retryable: true });
      const after = await client.resolveIssue(issueId);
      if (after.state?.id !== stateId) throw new KanbangerError('KanbangerReadBackMismatch', 'Issue state differs from the requested state after update', { retryable: true });
      return after;
    },
    /** Comment text always travels as a GraphQL variable. */
    async createComment(issueId, body) {
      requireUuid(issueId);
      if (typeof body !== 'string' || !body.length || body.length > 60000) throw new KanbangerError('InvalidRequest', 'Invalid comment body', { status: 400 });
      const data = await request('mutation BobCoordinationComment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success comment { id } } }', { issueId, body });
      if (data.commentCreate?.success !== true || typeof data.commentCreate.comment?.id !== 'string') throw new KanbangerError('KanbangerRejected', 'Kanbanger did not create the comment', { retryable: true });
      return { id: data.commentCreate.comment.id };
    },
    /** BOB-99 mirror: one page of issues with the fields a board needs. `filter` is a
     * Kanbanger IssueFilter (built by issue-mirror.mjs, never from edge input). */
    async listIssues(filter, after = null, first = 100) {
      const data = await request(`query BobMirrorIssues($filter: IssueFilter, $after: String, $first: Int) { issues(filter: $filter, after: $after, first: $first) { pageInfo { hasNextPage endCursor } nodes { ${mirrorFields} } } }`, { filter, after, first });
      const page = data.issues;
      if (!page || !Array.isArray(page.nodes)) throw new KanbangerError('KanbangerRejected', 'Kanbanger returned unexpected issues');
      return { nodes: page.nodes, hasNextPage: page.pageInfo?.hasNextPage === true, endCursor: page.pageInfo?.endCursor ?? null };
    },
    /** BOB-99 mirror: one issue (UUID or identifier) with the mirror's fields, or null when it is gone. */
    async mirrorIssue(reference) {
      if (typeof reference !== 'string' || !reference || reference.length > 128) throw new KanbangerError('InvalidRequest', 'Invalid issue reference', { status: 400 });
      try {
        const data = await request(`query BobMirrorIssue($id: String!) { issue(id: $id) { ${mirrorFields} } }`, { id: reference });
        return data.issue ?? null;
      } catch (error) { if (error.code === 'IssueNotFound') return null; throw error; }
    },
    /** Never pass verification keys, previous evidence or reviewer identity to a runner. */
    async dispatchBrief(node) {
      requireUuid(node.id);

      const data = await request(`query BobDispatchIssue($id: String!) {
        issue(id: $id) { id description completionPolicy updatedAt team { id } project { id } }
        issueCompletionRules(id: $id)
      }`, { id: node.id });

      const issue = data.issue;

      if (!issue || issue.id !== node.id || issue.team?.id !== node.team?.id ||
          issue.project?.id !== node.project?.id || issue.updatedAt !== node.updatedAt)
        throw new KanbangerError('VersionConflict', 'The issue changed during dispatch', { status: 409 });

      if (!Array.isArray(data.issueCompletionRules) || !data.issueCompletionRules.every(rule => rule?.issueId === issue.id))
        throw new KanbangerError('KanbangerRejected', 'Invalid completion requirements');

      const acceptance = data.issueCompletionRules.filter(rule => rule.source === 'manual' &&
        rule.event === 'acceptance.verified' && rule.phase === 'closing' && !rule.skippedAt);

      if (acceptance.length > 50 || acceptance.some(rule => !uuid.test(rule.id) || !criterionTitle(rule.title)))
        throw new KanbangerError('KanbangerRejected', 'Acceptance requirements exceed the execution contract');
      // Retain every criterion even when a previous implementation passed.
      const acceptanceCriteria = acceptance.map(rule => `[${rule.id}] ${rule.title}`);

      if (!acceptanceCriteria.length) acceptanceCriteria.push(issue.completionPolicy === 'delivery-only'
        ? 'Report delivery evidence for the declared target. Kanbanger verifies delivery.'
        : 'Acceptance review outstanding. Identify measurable outcomes with the planner before claiming success.');

      return { description: issue.description?.trim() ?? '', acceptanceCriteria };
    },
    async issueComments(issueId) {
      requireUuid(issueId);
      const data = await request('query BobCoordinationComments($id: String!) { issue(id: $id) { id comments(first: 100) { nodes { id body } } } }', { id: issueId });
      if (!data.issue) throw new KanbangerError('IssueNotFound', 'Kanbanger issue not found', { status: 404 });
      const nodes = data.issue.comments?.nodes;
      if (!Array.isArray(nodes)) throw new KanbangerError('KanbangerRejected', 'Kanbanger returned unexpected comments');
      return nodes.map(node => ({ id: node.id, body: typeof node.body === 'string' ? node.body : '' }));
    },
  };
  return client;
}

const sameTeam = (snapshot, teamId) => snapshot.team.id === teamId || (snapshot.team.key != null && snapshot.team.key === teamId);
const sameProject = (snapshot, projectId) => snapshot.project != null && snapshot.project.id === projectId;

/** Admission resolver: the issue must resolve in Kanbanger and its team/project
 * must equal both the plan's IssueRef and a configured policy issueProject. */
export function kanbangerIssueResolver(client) {
  return async (issue, policy) => {
    if (issue.integrationId !== client.integrationId) throw new KanbangerError('IssueUnresolvable', 'Issue integration has no configured resolver', { status: 403 });
    let snapshot;
    try { snapshot = await client.resolveIssue(issue.identifier ?? issue.issueId); }
    catch (error) {
      if (error.code === 'IssueNotFound') throw new KanbangerError('IssueNotFound', 'Issue does not resolve in Kanbanger', { status: 404 });
      throw new KanbangerError('IssueResolutionUnavailable', `Issue resolution failed: ${error.message}`, { status: error.retryable ? 503 : 502, retryable: Boolean(error.retryable) });
    }
    if (![snapshot.id, snapshot.identifier].includes(issue.issueId) || (issue.identifier != null && issue.identifier !== snapshot.identifier)) throw new KanbangerError('IssueMismatch', 'Resolved issue identity differs from the plan issue', { status: 409 });
    const allowed = policy.issueProjects.some(project => project.integrationId === issue.integrationId && project.workspaceId === issue.workspaceId && project.teamId === issue.teamId && project.projectId === issue.projectId);
    if (!allowed || !sameTeam(snapshot, issue.teamId) || !sameProject(snapshot, issue.projectId)) throw new KanbangerError('IssueProjectMismatch', 'Resolved issue team/project is outside the trusted policy', { status: 403 });
    return snapshot;
  };
}
export { sameTeam, sameProject };

/** One signed read, supplied over the supervisor's stdin. Only the independent
 * project reporter verifies the assertion. No part of it enters a command or
 * a receipt. Repeated admission may read the same UUID during its lifetime. */
export function signedIssueResolver(config, proof, transport = fetch) {
  const invalid = () => new KanbangerError('IssueUnverified', 'Invalid signed issue read', { status: 403 });
  let endpoint, document;
  try {
    endpoint = new URL(config.endpoint);
    document = JSON.parse(proof.body);
  } catch { throw invalid(); }
  if (config.mode !== 'signed-issue-read' || config.integrationId !== 'kanbanger' ||
      endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.href !== config.endpoint || proof.url !== endpoint.href ||
      typeof proof.body !== 'string' || proof.body.length > 8192 ||
      typeof proof.authorization !== 'string' || proof.authorization.length > 8192 ||
      !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(proof.authorization)) throw invalid();

  return async (issue, policy) => {
    const path = `/api/workspaces/${encodeURIComponent(issue.workspaceId)}/projects/${encodeURIComponent(issue.projectId)}/reporter/v1/graphql`;
    if (issue.integrationId !== config.integrationId || policy.workspaceId !== issue.workspaceId ||
        !uuid.test(issue.issueId) || endpoint.pathname !== path ||
        !policy.issueProjects.some(p => ['integrationId', 'workspaceId', 'teamId', 'projectId'].every(key => p[key] === issue[key])) ||
        !isDeepStrictEqual(document, { query: issueQuery, variables: { id: issue.issueId } })) throw invalid();
    let response;
    try {
      response = await transport(endpoint.href, { method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json',
          Accept: 'application/json', Authorization: proof.authorization }, body: proof.body });
    } catch {
      throw new KanbangerError('IssueResolutionUnavailable', 'Signed issue read could not reach Kanbanger', { status: 503, retryable: true });
    }
    if (response.status === 429 || response.status >= 500)
      throw new KanbangerError('IssueResolutionUnavailable', 'Kanbanger issue read unavailable', { status: 503, retryable: true });
    if (!response.ok) throw invalid();
    let result;
    try { result = await response.json(); } catch { throw invalid(); }
    const row = result?.data?.issue;
    if (result?.errors?.length || !row || row.id !== issue.issueId || row.identifier !== issue.identifier ||
        row.team?.id !== issue.teamId || row.project?.id !== issue.projectId || row.url !== issue.url) throw invalid();
    return row;
  };
}
