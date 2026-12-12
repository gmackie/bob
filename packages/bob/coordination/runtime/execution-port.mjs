import { createClient } from '../generated/client.mjs';
import { canonical, fail, outputValidators } from './coordinator.mjs';

/** The one environment binding ({ target, baseUrl, authToken }) matching a full execution
 * target. The tail relay (tail.mjs) uses the same binding for the t3 websocket. */
export function bindingFor(bindings, target) {
  const matches = bindings.filter(binding => canonical(binding.target) === canonical(target));
  if (matches.length !== 1) fail('TargetMismatch', 'Exactly one local binding must match the full execution target');
  const base = new URL(matches[0].baseUrl);
  if (base.username || base.password || !['https:', 'http:'].includes(base.protocol)) fail('InvalidRequest', 'Invalid environment base URL', 400);
  return matches[0];
}

/** Each binding and credential is environment-local configuration. Credentials
 * never enter the persisted execution request. No legacy T3 dispatch fallback. */
export function executionPort({ bindings, fetch: transport = fetch, timeoutMs = 15000 }) {
  if (!Array.isArray(bindings) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) fail('InvalidRequest', 'Invalid environment bindings/timeout', 400);
  const checkBinding = (request, manifest) => {
    const binding = bindingFor(bindings, request.target);
    if ((binding.runtime ?? 't3') !== (manifest?.runtime ?? 't3') ||
        (manifest && (binding.profiles?.[request.executionProfileId] !== manifest.profileRevision ||
          binding.workspaceId !== manifest.intent.workspaceRef))) {
      fail('TargetMismatch', 'Runtime, workspace or profile differs from the reviewed binding');
    }
    if (binding.runtime === 'cloudflare' && (!binding.authToken || new URL(binding.baseUrl).protocol !== 'https:')) {
      fail('Forbidden', 'Cloudflare needs an authenticated HTTPS binding', 403);
    }
    return binding;
  };
  const client = (request, headers = {}) => {
    const binding = bindingFor(bindings, request.target), base = new URL(binding.baseUrl);
    return createClient({ baseUrl: base.toString(), headers: binding.authToken ? { ...headers, Authorization: `Bearer ${binding.authToken}` } : {},
      fetch: (url, options) => transport(url, { ...options, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }) });
  };
  return {
    checkBinding,
    async status(request, admission, manifest, cancelling) {
      const binding = checkBinding(request, manifest);
      if (binding.runtime !== 'cloudflare') fail('TargetMismatch', 'Expected a Cloudflare binding');
      const { requestId, attemptId } = request;
      const { executionId, thread } = admission;
      if (cancelling) {
        const commandId = 'cancel-' + executionId;
        await client(request).functions.cancelExecution({ contractVersion: '1', commandId, requestId, attemptId, executionId, thread }, { idempotencyKey: commandId });
      }
      const response = await transport(binding.baseUrl.replace(/\/$/, '') + '/api/v1/execution/status', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: 'Bearer ' + binding.authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contractVersion: '1', requestId, attemptId, executionId }),
      });
      if (!response.ok) fail('EnvironmentUnavailable', 'Cloudflare status unavailable', 503);
      return response.json();
    },
    async requireCapabilities(request) {
      const capabilities = await client(request).functions.getCapabilities({ contractVersion: '1' });
      if (!outputValidators.get('GetCapabilities')(capabilities) || !capabilities.durableExecutionAdmission || !['SubmitExecution', 'FindExecution'].every(name => capabilities.operations.includes(name)) || !capabilities.executionProfiles.includes(request.executionProfileId)) {
        fail('CapabilityUnavailable', 'Environment lacks durable admission/lookup or the selected execution profile', 501);
      }
    },
    async submit(request, manifest) {
      checkBinding(request, manifest);
      const headers = manifest?.runtime === 'cloudflare' ? {
        'x-bob-workspace': manifest.intent.workspaceRef, 'x-bob-profile-revision': manifest.profileRevision,
        'x-bob-repository': manifest.repository, 'x-bob-expires': manifest.expiresAt,
      } : {};
      return client(request, headers).functions.submitExecution(request, { idempotencyKey: request.requestId });
    },
    async find(request) {
      try { return await client(request).functions.findExecution({ contractVersion: '1', requestId: request.requestId, environmentId: request.target.environmentId }); }
      catch (error) { if (error.code === 'NotFound' && error.status === 404) return null; throw error; }
    },
  };
}
