import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliveryPort, readFlight } from '../runtime/delivery.mjs';
import { loadReleaseConfig } from '../runtime/release-port.mjs';
import { step } from '../runtime/release.mjs';

// Generated offline using flight() from gmackie/flightdeck@7ec0854
// apps/delivery/test/runway-promotion.test.ts and its actual reducer.
// Only the unrelated event stream is omitted. All identities are synthetic.
const run = JSON.parse(readFileSync(new URL('fixtures/runway-release.json',import.meta.url)));
const { workspaceId } = run;
const mergeSha = run.inputs.candidate.headRevision;
const now = run.updatedAt + 100;
const target = {repositoryId:run.inputs.candidate.repositoryId, planId:run.plan.id, planRevision:run.plan.revision,
  stagingEnvironmentId:'registered-stage',productionEnvironmentId:'registered-prod'};
const repo = 'gmackie/flightdeck';
const workerVersion = '00000000-0000-4000-8000-000000000004';
const api = '/api/v1/workspaces/' + workspaceId;
const atlas = 'https://atlas.gmac.io', runway = 'https://runway.gmac.io';
const policyAudience = 'https://example.invalid/policy';
const token = (aud, scope, extra={}) => 'header.' + Buffer.from(JSON.stringify({
  sub:'agent',iss:'https://id.gmac.io/api/auth',aud,scope,exp:Math.floor(now/1000)+90,...extra,
})).toString('base64url') + '.signature';

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(),'atlas-release-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  const delivery = { workspaceId,policyAudience,targets:{runway:target},grantsFile:join(path,'grants') };
  const tokens = {atlas:token(atlas+'/mcp','atlas:read'),runway:token(runway+'/mcp','flightdeck:read'),
    policy:token(policyAudience,'authzen:evaluate'),
    flights:{runway:{[mergeSha]:{runId:run.id,subjectDigest:run.legs[1].current.clearance.subjectDigest}}}};
  const save = () => writeFileSync(delivery.grantsFile,JSON.stringify(tokens),{mode:0o600});
  save();
  const entity = {apiVersion:'backstage.io/v1alpha1',kind:'System',metadata:{name:'runway',namespace:'gmacko',
    annotations:{'atlas.gmac.io/upstream-repository':repo,'source.gmac.io/repository-ref':'gmackie/mono','source.gmac.io/path':'products/runway'}}};
  const calls=[];
  const health = {service:'runway-delivery',status:'available',configured:true};
  const f = {delivery, tokens, save, calls, entity, health, versions:[],run:structuredClone(run)};
  const send = async (url,init) => {
    calls.push([url,init]);
    if(url === atlas+api+'/catalog/entities/by-name/system/gmacko/runway') return Response.json(entity);
    if(url === runway+api+'/flights/'+run.id) return Response.json(f.run);
    if(url === runway+'/health') return Response.json(health,{headers:{'x-runway-version':f.versions.shift() ?? workerVersion}});
    throw Error('Unexpected request');
  };
  f.port=deliveryPort({delivery,workspaceId,fetch:send,now:()=>now});
  f.observe=()=>f.port.deployments('runway','production',repo,mergeSha);
  return f;
}

test('the release driver binds an Atlas System to a cleared Runway deployment and the serving version',async t=>{
  const f=fixture(t);
  const base={now,timings:{pollMs:10,deployTimeoutMs:10000}};
  const {data}=await step({stage:'merged',completionTarget:'production',repository:{integrationId:'forgejo',repositoryId:repo},mergeSha},f.port,base);
  assert.equal(data.stage,'deploying');
  const verdict=await step(data,f.port,base);
  assert.equal(verdict.effect,'production-verified');
  assert.equal(verdict.data.deploymentId,'receipt-promote');
  assert.equal(verdict.data.artifactRef,run.inputs.artifact.digest);
  assert.equal(f.calls.filter(([url])=>url.endsWith('/health')).length,3);
  for(const [url,init] of f.calls) {
    assert.equal(init.redirect,'error');
    assert.equal(init.cache,'no-store');
    assert.equal(init.method,'GET');
    if(url.endsWith('/health')) assert.deepEqual(init.headers,{accept:'application/json'});
    else {
      assert.equal(init.headers.authorization,'Bearer '+(url.startsWith(atlas)?f.tokens.atlas:f.tokens.runway));
      assert.equal(init.headers['x-gatekeeper-authorization'],'Bearer '+f.tokens.policy);
    }
  }
});

test('wrong stage, subject, expiry, audience and scope never reach either service',async t=>{
  const f=fixture(t);
  for (const extras of [{iss:'https://nathan-stg.gmac.io/api/auth'},{aud:atlas+'/mcp'},{sub:'different'},{exp:1},{scope:'atlas:read'}]) {
    f.tokens.runway=token(runway+'/mcp','flightdeck:read',extras);
    f.save();
    await assert.rejects(f.observe(),{code:'DeliveryUnavailable'});
  }
  assert.equal(f.calls.length,0);
  assert.throws(()=>deliveryPort({delivery:f.delivery,workspaceId:'other'}));
  await assert.rejects(f.port.rollback('receipt-promote'),{code:'NotSupported'});
  assert.equal(f.calls.length,0);
});

test('no release on a crossed catalog mapping, changed flight pin, rollback or unconfigured health', async t=>{
  const f=fixture(t);
  f.entity.metadata.namespace='other';
  await assert.rejects(f.observe());
  assert.equal(f.calls.length,1);
  f.entity.metadata.namespace='gmacko';
  f.health.configured=false;
  assert.deepEqual(await f.observe(),[]);
  f.health.configured=true;
  f.versions=[workerVersion,workerVersion,'00000000-0000-4000-8000-000000000009'];
  const result=await step({stage:'deploying',stageSince:new Date(now).toISOString(),appSlug:'runway',mergeSha,
    repository:{integrationId:'forgejo',repositoryId:repo}},f.port,{now});
  assert.equal(result.data.stage,'deploying');
  f.tokens.flights.runway[mergeSha].subjectDigest='sha256:'+'c'.repeat(64);
  f.save();
  await assert.rejects(f.observe());
  f.tokens.flights={};
  f.save();
  assert.deepEqual(await f.observe(),[]);
});

test('Runway must bind exact plan, clearance, source, approval, environment, artifact and receipt',()=>{
  for (const alter of [
    r=>delete r.legs[0].current.clearance.openApproval,
    r=>delete r.legs[1].current.clearance.openApproval.requester,
    r=>delete r.legs[1].current.clearance.openApproval.decisionId,
    r=>delete r.legs[1].current.clearance.openApproval.requestId,
    r=>r.legs[0].current.clearance.approvalIds=['unexpected'],
    r=>r.legs[0].current.clearance.openApproval.mode='manual',
    r=>r.workspaceId='other', r=>r.status='failed', r=>r.plan.legs[1].dependsOn=[],
    r=>r.inputs.artifact.digest='sha256:'+'4'.repeat(64), r=>r.inputs.candidate.repositoryId='other',
    r=>r.legs[0].current.receipt.effects='unknown', r=>r.legs[1].current.receipt.environmentEpoch++,
    r=>r.legs[1].current.clearance.subject.environment.id='registered-stage',
    r=>r.legs[1].current.clearance.authorizationExpiresAt=1,
    r=>r.legs[1].current.clearance.openApproval.approvals[0].actor=r.initiatedBy,
    r=>r.legs[1].current.clearance.openApproval.verification.verdictId='other',
    r=>r.legs[1].current.receipt.observedAt=now+60000, r=>r.legs[1].current.receipt.operationId='other',
  ]) {
    const changed=structuredClone(run);
    alter(changed);
    assert.throws(()=>readFlight(changed,target,workspaceId,now));
  }
});

test('obsolete configuration and malformed credential files cannot leak secrets or trigger requests',async t=>{
  const f=fixture(t);
  for(const value of ['{"github":{"token":"fake-private-value"}}','{"forgejo":{"instanceUrl":"https://github.com","token":"fake-private-value"}}','{"token":"fake-private-value",','{"forgegraph":{"token":"fake-private-value"},"forgejo":{}}']) {
    writeFileSync(f.delivery.grantsFile,value);
    assert.throws(()=>loadReleaseConfig(f.delivery.grantsFile),{message:/^Release configuration requires/});
    await assert.rejects(f.observe(),{message:'Atlas or Runway evidence unavailable or invalid'});
  }
  assert.equal(f.calls.length,0);
});

test('Atlas uses the System by-name route and the uncredentialed serving version at healthz', async t => {
  const f = fixture(t);
  const repo = 'gmackie/atlas';
  const delivery = { ...f.delivery, targets: { atlas: { ...target, repositoryId: repo, planId: 'atlas-launch' } } };
  const calls = [];
  const port = deliveryPort({ delivery, workspaceId, now: () => now, fetch: async (url,init) => {
    calls.push([url,init]);
    if (url === atlas + '/healthz') return Response.json({ status: 'ok', product: 'atlas', check: 'liveness' },
      { headers: { 'x-runway-version': workerVersion } });
    return Response.json({ ...f.entity, metadata: { name: 'atlas', namespace: 'gmacko', annotations: {
      'atlas.gmac.io/upstream-repository': repo, 'source.gmac.io/repository-ref': 'gmackie/mono',
      'source.gmac.io/path': 'products/atlas' } } });
  } });
  assert.equal(await port.catalogApp(repo), 'atlas');
  assert.equal(calls[0][0], atlas + api + '/catalog/entities/by-name/system/gmacko/atlas');
  assert.equal(await port.health('atlas','production',{versionId:workerVersion}), 'healthy');
  assert.deepEqual(calls[1][1].headers, {accept: 'application/json'});
  assert.equal(await port.catalogApp('gmackie/mono'), null);
  assert.equal(calls.length, 2);
});
