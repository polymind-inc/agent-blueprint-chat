import { resolve } from 'node:path';
import { createChatService } from './chat.js';
import { containerAppHostname, port } from './config.js';

export const appOrigin = containerAppHostname
  ? new URL(`https://${containerAppHostname}`).origin
  : `http://localhost:${port}`;
const registryDir = process.env.AGENT_REGISTRY_DIR || (containerAppHostname ? '/data' : '.');

export const chat = createChatService({
  origin: appOrigin,
  registryPath: resolve(registryDir, 'agents.registered.json'),
  clientId: process.env.ENTRA_CLIENT_ID,
  tenantId: process.env.ENTRA_TENANT_ID,
  clientSecret: process.env.ENTRA_CLIENT_SECRET,
});
