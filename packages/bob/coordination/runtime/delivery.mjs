import { readFileSync } from 'node:fs';
import { canonical, digest } from './coordinator.mjs';

// These are the only reviewed hosted health contracts. Never take an outbound
// URL from a catalog annotation, a work item or an executor receipt.
const services = {
  atlas: { repo: 'gmackie/atlas', origin: 'https://atlas.gmac.io', scope: 'atlas:read', health: '/healthz',
    healthy: h => h?.status === 'ok' && h.product === 'atlas' && h.check === 'liveness' },
  runway: { repo: 'gmackie/flightdeck', origin: 'https://runway.gmac.io', scope: 'flightdeck:read', health: '/health',
    healthy: h => h?.service === 'runway-delivery' && h.status === 'available' && h.configured === true },
};
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/.test(value);
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const version = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const fingerprint = value => 'sha256:' + digest(value);
const same = (a,b) => canonical(a) === canonical(b);
const time = n => Number.isSafeInteger(n) && n > 0;
function requireEvidence(ok) {
  if (!ok) throw new Error('Invalid Atlas or Runway evidence');
}

export function validateDelivery(config, workspaceId) {
  requireEvidence(id(workspaceId) && config?.workspaceId === workspaceId &&
    typeof config.grantsFile === 'string' && config.grantsFile.startsWith('/') &&
    /^https:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/.test(config.policyAudience) &&
    !Object.values(services).some(s => s.origin + '/mcp' === config.policyAudience) &&
    config.targets && Object.keys(config.targets).length > 0);
  const repositories = new Set(), environments = new Set();
  for (const [app, target] of Object.entries(config.targets)) {
    requireEvidence(Object.hasOwn(services, app) && id(target.repositoryId) &&
      !repositories.has(target.repositoryId) && id(target.planId) && hash(target.planRevision));
    repositories.add(target.repositoryId);
    for (const key of ['stagingEnvironmentId', 'productionEnvironmentId']) {
      requireEvidence(id(target[key]) && !environments.has(target[key]));
      environments.add(target[key]);
    }
  }
}

// A local routing guard, not an authorization decision. Each service verifies
// signatures, current Nathan grants, tenant membership and Gatekeeper policy.
function grants(config, now) {
  const tokens = JSON.parse(readFileSync(config.grantsFile, 'utf8'));
  const audiences = { atlas: services.atlas.origin + '/mcp', runway: services.runway.origin + '/mcp', policy: config.policyAudience };
  let subject;
  for (const [name, audience] of Object.entries(audiences)) {
    const token = tokens[name];
    requireEvidence(typeof token === 'string' && token.length < 16384 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token));
    const c = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
    requireEvidence(c.iss === 'https://id.gmac.io/api/auth' && c.aud === audience &&
      id(c.sub) && (!subject || subject === c.sub) && time(c.exp) && c.exp * 1000 > now &&
      typeof c.scope === 'string' && c.scope.split(' ').includes(name === 'policy' ? 'authzen:evaluate' : services[name].scope));
    subject = c.sub;
  }
  return tokens;
}

function one(values, match) {
  const found = values.filter(match);
  requireEvidence(found.length === 1);
  return found[0];
}

function checkDecision(run, leg, clearance) {
  const approval = clearance.openApproval;
  const admitted = clearance.consumedAt;
  const fresh = when => time(when) && when <= admitted && admitted - when <= leg.clearance.maxAgeSeconds * 1000;
  const principal = p => id(p?.subject) && id(p.issuer) && Object.keys(p).length === 2;
  requireEvidence(Array.isArray(clearance.approvalIds) && clearance.approvalIds.length === 0 &&
    approval.schema === 'runway.openapproval-decision/v1' && approval.action === 'flightdeck.leg.dispatch' &&
    /^rwc_[a-f0-9]{64}$/.test(approval.requestId) && id(approval.decisionId) && id(approval.authorityEpoch) &&
    id(approval.policy.id) && hash(approval.policy.revision) && hash(approval.policy.digest) &&
    hash(approval.evidenceDigest) && approval.evidenceDigest !== fingerprint(null) &&
    approval.evidenceDigest === approval.verification.verdictDigest && approval.verification.verdictId === clearance.verdictId &&
    approval.workspaceId === run.workspaceId && approval.subjectDigest === clearance.subjectDigest &&
    principal(approval.initiator) && principal(approval.requester) && same(approval.initiator,run.initiatedBy) &&
    fresh(approval.issuedAt) && time(approval.expiresAt) && approval.expiresAt > admitted &&
    Array.isArray(approval.approvals) && approval.approvals.length <= 32);
  const votes = approval.approvals;
  if (approval.mode === 'auto') {
    requireEvidence(leg.clearance.mode === 'auto' && approval.requiredApprovals === 0 && votes.length === 0);
    return;
  }
  requireEvidence(approval.mode === 'manual' && Number.isSafeInteger(approval.requiredApprovals) &&
    approval.requiredApprovals >= Math.max(1, leg.clearance.requiredApprovals) && votes.length >= approval.requiredApprovals &&
    new Set(votes.map(v => v.id)).size === votes.length && new Set(votes.map(v => v.personId)).size === votes.length &&
    new Set(votes.map(v => canonical(v.actor))).size === votes.length &&
    votes.every(v => id(v.id) && id(v.personId) && principal(v.actor) && id(v.authorityRevision) &&
      id(v.assuranceProfile) && !same(v.actor,approval.initiator) && !same(v.actor,approval.requester) && fresh(v.decidedAt)));
}

// Rebuild the dispatched subject as in Runway clearanceSubject. A succeeded
// flight, version string or receipt on its own is insufficient.
function deployment(run, environmentId, now) {
  const leg = one(run.plan.legs, x => x.kind === 'deploy' && x.environmentId === environmentId);
  const current = key => one(run.legs, x => x.id === key).current;
  const a = current(leg.id), c = a.clearance, environment = c.subject.environment;
  const operationId = 'operation:' + run.id + ':' + leg.id + ':' + a.attempt;
  requireEvidence(a.status === 'succeeded' && time(a.attempt) && c.status === 'consumed' &&
    c.operationId === operationId && a.operationId === operationId && id(c.verdictId) && id(c.authorizationId) &&
    time(c.consumedAt) && a.startedAt === c.consumedAt && time(c.createdAt) && c.createdAt <= c.consumedAt &&
    time(c.expiresAt) && time(c.authorizationExpiresAt) && c.consumedAt < Math.min(c.expiresAt,c.authorizationExpiresAt) &&
    environment.id === environmentId && Number.isSafeInteger(environment.epoch) && environment.epoch >= 0);
  checkDecision(run, leg, c);
  const predecessors = [...leg.dependsOn].sort().map(legId => {
    const previous = current(legId);
    requireEvidence(previous.status === 'succeeded' && previous.receipt.status === 'succeeded' &&
      hash(previous.receipt.digest) && previous.finishedAt <= c.consumedAt);
    return { legId, attempt: previous.attempt, receiptDigest: previous.receipt.digest };
  });
  const subject = { schemaVersion: 1, workspaceId: run.workspaceId, runId: run.id,
    plan: { id: run.plan.id, revision: run.plan.revision },
    leg: { id: leg.id, attempt: a.attempt, kind: leg.kind, adapter: leg.adapter },
    ...run.inputs, environment, predecessors, policy: leg.clearance, requiredChecks: [...leg.requiredChecks].sort() };
  requireEvidence(same(c.subject,subject) && c.subjectDigest === fingerprint(subject));
  const { digest: receiptDigest, ...r } = a.receipt;
  requireEvidence(id(r.id) && !r.id.startsWith('bridge-observation:') && r.status === 'succeeded' &&
    r.effects === 'applied' && r.operationId === operationId && r.runId === run.id && r.workspaceId === run.workspaceId &&
    r.legId === leg.id && r.attempt === a.attempt && r.environmentEpoch === environment.epoch &&
    same(r.adapter,leg.adapter) && r.subjectDigest === c.subjectDigest && same(r.artifact,run.inputs.artifact) &&
    typeof r.externalReference === 'string' && r.externalReference.trim() && !r.externalReference.startsWith('executor-operation:') &&
    time(r.observedAt) && time(a.finishedAt) && c.consumedAt <= r.observedAt && r.observedAt <= a.finishedAt &&
    a.finishedAt <= now && fingerprint(r) === receiptDigest && typeof r.details === 'string' && r.details.length <= 4000);
  const details = JSON.parse(r.details);
  requireEvidence(details.phase === 'verified' && version(details.cloudflareVersionId));
  return { leg, clearance: c, receipt: a.receipt, version: details.cloudflareVersionId };
}

export function readFlight(run, target, workspaceId, now) {
  const {revision,...definition} = run.plan;
  const {candidate, artifact, specification} = run.inputs;
  requireEvidence(run.workspaceId === workspaceId && run.plan.workspaceId === workspaceId && id(run.id) &&
    run.status === 'succeeded' && target.planId === definition.id && revision === target.planRevision &&
    fingerprint(definition) === revision && candidate.repositoryId === target.repositoryId &&
    /^[0-9a-f]{40}$/.test(candidate.headRevision) && hash(candidate.treeDigest) &&
    specification.workspaceId === workspaceId && specification.authority === 'kanbanger' &&
    specification.kind === 'specification' && id(specification.id) && /^[1-9][0-9]*$/.test(specification.revision) &&
    hash(run.inputs.configurationDigest) && hash(artifact.digest) && hash(artifact.buildRecipeDigest) &&
    artifact.sourceTreeDigest === candidate.treeDigest && artifact.manifestRef.workspaceId === workspaceId);
  const staging = deployment(run, target.stagingEnvironmentId, now);
  const live = deployment(run, target.productionEnvironmentId, now);
  requireEvidence(live.leg.dependsOn.includes(staging.leg.id) && live.version !== staging.version &&
    live.leg.clearance.mode === 'manual' && live.clearance.openApproval.mode === 'manual');
  return { id: live.receipt.id, subjectDigest: live.clearance.subjectDigest, commitSha: candidate.headRevision, versionId: live.version,
    artifactDigest: artifact.digest, receiptDigest: live.receipt.digest, createdAt: new Date(live.receipt.observedAt).toISOString() };
}

// Read-only. The operator supplies an independently approved flight per merge
// through the same rotating private file as the short-lived resource tokens.
export function deliveryPort({delivery, workspaceId, fetch: send = fetch, now = Date.now}) {
  if (delivery) validateDelivery(delivery,workspaceId);
  const prefix = '/api/v1/workspaces/' + encodeURIComponent(workspaceId);
  async function read(name,path,tokens) {
    const headers = {accept:'application/json'};
    if (tokens) {
      headers.authorization = 'Bearer ' + tokens[name];
      headers['x-gatekeeper-authorization'] = 'Bearer ' + tokens.policy;
    }
    const res = await send(services[name].origin + path, {
      method:'GET', headers, redirect:'error', cache:'no-store', signal:AbortSignal.timeout(10000),
    });
    requireEvidence(res.status === 200 && !res.redirected);
    return {body: await res.json(), version: res.headers.get('x-runway-version')};
  }
  async function guarded(fn) {
    try { return await fn(); }
    catch { throw Object.assign(new Error('Atlas or Runway evidence unavailable or invalid'),{code:'DeliveryUnavailable'}); }
  }
  async function catalog(repo,tokens) {
    const name = Object.keys(delivery.targets).find(k => services[k].repo === repo);
    if (!name) return null;
    const {body} = await read('atlas',prefix + '/catalog/entities/by-name/system/gmacko/' + name,tokens);
    const m = body.metadata;
    requireEvidence(body.apiVersion === 'backstage.io/v1alpha1' && body.kind === 'System' &&
      m.namespace === 'gmacko' && m.name === name && m.annotations['atlas.gmac.io/upstream-repository'] === repo &&
      m.annotations['source.gmac.io/repository-ref'] === 'gmackie/mono' &&
      m.annotations['source.gmac.io/path'] === 'products/' + name);
    return name;
  }
  return {
    catalogApp(repo) {
      if (!delivery) return null;
      return guarded(() => catalog(repo,grants(delivery,now())));
    },
    deployments(app, stage, repo, mergeSha) {
      return guarded(async () => {
        requireEvidence(stage === 'production' && /^[a-f0-9]{40}$/.test(mergeSha));
        const tokens = grants(delivery,now());
        requireEvidence(app && await catalog(repo,tokens) === app);
        const pin = tokens.flights?.[app]?.[mergeSha];
        if (!pin) return [];
        requireEvidence(id(pin.runId) && hash(pin.subjectDigest));
        const {body} = await read('runway',prefix + '/flights/' + encodeURIComponent(pin.runId),tokens);
        requireEvidence(body.id === pin.runId && body.workspaceId === workspaceId &&
          body.inputs.candidate.headRevision === mergeSha);
        if (['running','held','cancelling','failed','cancelled'].includes(body.status)) return [];
        const evidence = readFlight(body, delivery.targets[app], workspaceId, now());
        requireEvidence(evidence.subjectDigest === pin.subjectDigest);
        const {version: current,body: health} = await read(app,services[app].health);
        return current === evidence.versionId && services[app].healthy(health) ? [{...evidence,status:'active'}] : [];
      });
    },
    health(app, stage, live) {
      return guarded(async () => {
        requireEvidence(stage === 'production' && Object.hasOwn(services,app) && version(live.versionId));
        const {body,version: current} = await read(app,services[app].health);
        return current === live.versionId && services[app].healthy(body) ? 'healthy' : 'unknown';
      });
    },
    async rollback() {
      throw Object.assign(new Error('Rollback requires a separately cleared Runway recovery flight'),{code:'NotSupported'});
    },
  };
}
