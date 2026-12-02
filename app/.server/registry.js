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
    throw new RequestError(500, 'Could not save agent settings. Check write permissions for the agent registry directory.');
  }
}

function parseRegistry(registryPath, stored) {
  // Refuse to start rather than overwrite a file that cannot be read back.
  const fix = `Fix or remove ${registryPath}, then restart the app.`;
  let saved;
  try {
    saved = JSON.parse(stored);
  } catch {
    throw new Error(`The agent registry is not valid JSON. ${fix}`);
  }
  const entries = Array.isArray(saved) ? saved : saved?.agents;
  if (!Array.isArray(entries)) throw new Error(`The agent registry must contain an "agents" array. ${fix}`);
  return entries;
}

export function loadAgentRegistry(registryPath, logger = console) {
  const stored = registryPath ? readOptionalFile(registryPath) : undefined;
  const entries = stored === undefined ? [] : parseRegistry(registryPath, stored);
  const agents = new Map();
  // Entries the app cannot use are kept on disk unchanged so that saving never discards them.
  const retained = [];
  let invalid = 0;
  for (const entry of entries) {
    const id = entry?.id;
    if (typeof id !== 'string' || !/^local-[0-9a-f-]{36}$/.test(id) || isFoundryResourceScope(entry.scope)) {
      retained.push(entry);
      continue;
    }
    if (agents.has(id) || retained.some(other => other?.id === id)) {
      throw new Error(`The agent registry contains duplicate agent IDs. Fix or remove ${registryPath}, then restart the app.`);
    }
    try {
      agents.set(id, normalizeAgent(entry, id));
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      invalid++;
      retained.push(entry);
    }
  }
  if (invalid) {
    logger.warn(`Skipped ${invalid} invalid agent registration(s) in ${registryPath}. They remain in the file unchanged.`);
  }
  const save = next => {
    if (registryPath) saveRegistry(registryPath, { agents: [...next.values(), ...retained] });
  };
  return { agents, save };
}
