import { readFileSync } from 'node:fs';
import { forgejoPort } from './forgejo-port.mjs';
import { deliveryPort } from './delivery.mjs';

export function loadReleaseConfig(path) {
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (config?.forgejo?.instanceUrl === 'https://git.forgegraf.com' &&
        typeof config.forgejo.token === 'string' && /^[!-~]+$/.test(config.forgejo.token) &&
        Object.keys(config.forgejo).every(k => ['instanceUrl', 'token', 'reviewToken'].includes(k)) &&
        Object.keys(config).every(key => ['forgejo','repositories','delivery'].includes(key))) return config;
  } catch { /* Do not forward a parser exception containing file contents. */ }
  throw new Error('Release configuration requires Forgejo and optional Atlas/Runway delivery settings');
}

export function releasePort(config, workspaceId) {
  return { ...forgejoPort({forgejo:config.forgejo}), ...deliveryPort({delivery:config.delivery, workspaceId}) };
}
