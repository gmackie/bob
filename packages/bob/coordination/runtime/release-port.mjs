import { readFileSync } from 'node:fs';
import { githubPort } from './github-port.mjs';
import { deliveryPort } from './delivery.mjs';

export function loadReleaseConfig(path) {
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (config?.github && Object.keys(config).every(key => ['github','repositories','delivery'].includes(key))) return config;
  } catch { /* Do not forward a parser exception containing file contents. */ }
  throw new Error('Release configuration requires GitHub and optional Atlas/Runway delivery settings');
}

export function releasePort(config, workspaceId) {
  return { ...githubPort({github:config.github}), ...deliveryPort({delivery:config.delivery, workspaceId}) };
}
