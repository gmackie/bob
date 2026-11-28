import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ExecutionCoordinator } from './execution.mjs';
import { fail, validators } from './coordinator.mjs';
import { handleMcp } from './mcp.mjs';

const api = JSON.parse(readFileSync(new URL('../generated/openapi.json', import.meta.url)));
const routes = new Map(Object.entries(api.paths).flatMap(([path, methods]) => Object.entries(methods)
  .filter(([, operation]) => operation.operationId).map(([method, operation]) => [`${method.toUpperCase()} ${path}`, operation.operationId.split('/').at(-1)])));
const hash = value => createHash('sha256').update(value).digest();
const operationNames = new Set(routes.values());

// The environment signs in before any route is considered. An attempt ID only
// identifies durable reservations. It cannot select an actor, database or policy.
function terminalCoordinator(service, input) {
  if (!service.receiptRoutes.length || !validators.get('RecordExecutionReceipt')(input)) return service.coordinator;
  if (input.environmentId !== service.coordinator.context.receiptEnvironmentId) fail('Forbidden', 'Receipt environment is outside principal policy', 403);
  const candidates = [{ coordinator: service.coordinator }, ...service.receiptRoutes].filter(({ coordinator, executionProfileId }) => {
    let attempt;
    try { attempt = coordinator.attempt(input.attemptId); }
    catch (error) { if (error.code === 'NotFound') return false; throw error; }
    return !executionProfileId || JSON.parse(attempt.request).executionProfileId === executionProfileId;
  });
  if (candidates.length > 1) fail('ReceiptConflict', 'Ambiguous stored execution attempt');
  if (!candidates.length) fail('NotFound', 'Attempt not found', 404);
  return candidates[0].coordinator;
}

/** Principals and their policies are operator-owned. Request headers/body cannot
 * select an actor, workspace, receipt identity or a wider target policy. */
export function coordinationServer({ database, principals, maxBodyBytes = 1024 * 1024, issueResolver, allowedOrigins = [] }) {
  if (!Array.isArray(principals) || !principals.length || !Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 4 * 1024 * 1024) fail('InvalidRequest', 'Invalid server configuration', 400);
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some(origin => {
    try { const url = new URL(origin); return !['http:', 'https:'].includes(url.protocol) || url.origin !== origin; } catch { return true; }
  })) fail('InvalidRequest', 'Allowed origins must be exact HTTP(S) origins', 400);
  const digests = new Set();
  const services = [];
  const coordinators = [];
  const open = options => {
    const coordinator = new ExecutionCoordinator(options);
    coordinators.push(coordinator);
    return coordinator;
  };
  try {
    for (const principal of principals) {
      if (typeof principal.token !== 'string' || principal.token.length < 32 || !Array.isArray(principal.operations) || principal.operations.some(name => !operationNames.has(name))) fail('InvalidRequest', 'A principal needs a unique token of at least 32 characters and declared operations', 400);
      const tokenHash = hash(principal.token), fingerprint = tokenHash.toString('hex');
      if (digests.has(fingerprint)) fail('InvalidRequest', 'Duplicate principal credential', 400);
      digests.add(fingerprint);
      const coordinator = open({ database, context: principal.context, issueResolver });
      const receiptRoutes = [];
      if (principal.receiptRoutes !== undefined) {
        const { receiptEnvironmentId, receiptSubject, workspaceId } = principal.context;
        if (!Array.isArray(principal.receiptRoutes) || !receiptEnvironmentId || !receiptSubject ||
            principal.operations.length !== 1 || principal.operations[0] !== 'RecordExecutionReceipt')
          fail('InvalidRequest', 'Receipt routes require an environment-bound receipt-only principal', 400);
        for (const route of principal.receiptRoutes) {
          if (!route?.actorId || route.actorId === principal.context.actorId || !route.executionProfileId ||
              route.target?.environmentId !== receiptEnvironmentId || route.issueProject?.workspaceId !== workspaceId ||
              !route.issueProject?.integrationId || !route.issueProject?.teamId || !route.issueProject?.projectId ||
              !route.target?.repository?.repositoryId || !route.target?.repository?.integrationId || !route.target?.projectId ||
              typeof route.database !== 'string' || !isAbsolute(route.database) || !statSync(route.database).isFile())
            fail('InvalidRequest', 'Invalid workload receipt route', 400);
          const context = { actorId: route.actorId, workspaceId, receiptEnvironmentId, receiptSubject,
            targets: [route.target], issueProjects: [route.issueProject] };
          receiptRoutes.push({ coordinator: open({ database: route.database, context }), executionProfileId: route.executionProfileId });
        }
      }
      services.push({ tokenHash, operations: new Set(principal.operations), coordinator, receiptRoutes });
    }
  } catch (error) { for (const coordinator of coordinators) coordinator.close(); throw error; }
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    try {
      const credential = typeof request.headers.authorization === 'string' && request.headers.authorization.startsWith('Bearer ') ? request.headers.authorization.slice(7) : '';
      const presented = hash(credential);
      const service = services.find(candidate => timingSafeEqual(candidate.tokenHash, presented));
      if (!service) fail('Unauthorized', 'Authentication required', 401);
      const path = new URL(request.url, 'http://localhost').pathname;
      const mcp = path === '/mcp';
      if (mcp && request.headers.origin && !allowedOrigins.includes(request.headers.origin)) fail('Forbidden', 'Origin is outside the server policy', 403);
      if (mcp && request.method !== 'POST') { await handleMcp(request, response, undefined, service); return; }
      const name = routes.get(`${request.method} ${path}`);
      if (!mcp && !name) fail('NotFound', 'Coordination route not found', 404);
      if (!mcp && !service.operations.has(name)) fail('Forbidden', 'Operation is outside the principal policy', 403);
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') fail('InvalidRequest', 'Expected application/json', 415);
      const chunks = []; let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBodyBytes) fail('InvalidRequest', 'Request body exceeds the configured limit', 413);
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        if (mcp) { response.writeHead(400); response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); return; }
        fail('InvalidRequest', 'Expected a JSON request', 400);
      }
      if (mcp) { await handleMcp(request, response, input, service); return; }
      const coordinator = name === 'RecordExecutionReceipt' ? terminalCoordinator(service, input) : service.coordinator;
      const value = await coordinator.admit(name, input, { idempotencyKey: request.headers['idempotency-key'] });
      // Capabilities reflect both implementation and this principal's authority.
      if (name === 'GetCapabilities') value.operations = value.operations.filter(operation => service.operations.has(operation));
      response.writeHead(200); response.end(JSON.stringify(value));
    } catch (error) {
      if (response.headersSent) { response.end(); return; }
      const status = Number.isInteger(error.status) ? error.status : 500;
      response.writeHead(status);
      response.end(JSON.stringify({ type: 'about:blank', title: status === 500 ? 'Internal error' : error.message, status, code: error.code ?? 'InternalError', retryable: status >= 500 }));
      if (status === 413) request.resume();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.on('close', () => { for (const coordinator of coordinators) coordinator.close(); });
  return server;
}
