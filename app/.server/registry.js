import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isFoundryResourceScope, normalizeAgent } from './foundry.js';
import { RequestError } from './http.js';

function readOptionalFile(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function saveRegistry(path, registry) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { flag: 'wx' });
    renameSync(temporary, path);
  } catch {
    try { unlinkSync(temporary); } catch { /* The temporary file may not exist. */ }
    throw new RequestError(500, 'Could not save agent settings. Check write permissions for the local folder.');
  }
}

export function loadAgentRegistry(registryPath) {
  const stored = registryPath ? readOptionalFile(registryPath) : undefined;
  const saved = stored === undefined ? [] : JSON.parse(stored);
  const entries = Array.isArray(saved) ? saved : saved.agents;
  const agents = new Map();
  const legacyRegistrations = [];
  for (const entry of entries) {
    const { id } = entry;
    if (typeof id !== 'string' || !/^local-[0-9a-f-]{36}$/.test(id)) continue;
    if (isFoundryResourceScope(entry.scope)) {
      legacyRegistrations.push(entry);
      continue;
    }
    if (agents.has(id)) throw new Error('agents.registered.json contains duplicate agent IDs.');
    agents.set(id, normalizeAgent(entry, id));
  }
  const save = next => {
    if (registryPath) saveRegistry(registryPath, { agents: [...next.values(), ...legacyRegistrations] });
  };
  return { agents, save };
}
