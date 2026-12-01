import { resolve } from 'node:path';
import { createChatService } from './chat.js';

export const appOrigin = `http://localhost:${process.env.PORT ?? 4317}`;

export const chat = createChatService({
  origin: appOrigin,
  registryPath: resolve('agents.registered.json'),
  clientId: process.env.ENTRA_CLIENT_ID,
  tenantId: process.env.ENTRA_TENANT_ID,
  clientSecret: process.env.ENTRA_CLIENT_SECRET,
});
