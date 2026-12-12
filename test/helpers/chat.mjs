import assert from 'node:assert/strict';
import { createChatService } from '../../app/.server/chat.js';
import { eventStreamType, readEventData } from '../../app/event-stream.js';
import { entra, mockEntra, signIn } from './entra.mjs';

export const origin = 'http://localhost:4317';

export function start(fetcher, registryPath, clientId, tenantId, clientSecret, logger, appOrigin = origin) {
  const chat = createChatService({ fetcher, registryPath, clientId, tenantId, clientSecret, logger, origin: appOrigin });
  return () => {
    let cookie;
    return async (path, payload, requestOrigin = appOrigin, accept) => {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (payload) Object.assign(headers, { origin: requestOrigin, 'content-type': 'application/json' });
      if (accept) headers.accept = accept;
      const operation = path.startsWith('/auth/callback') ? 'callback' : path.slice('/api/'.length);
      const request = new Request(`${appOrigin}${path}`, { method: payload ? 'POST' : 'GET', headers, body: JSON.stringify(payload) });
      const response = await chat(request, operation);
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      if (response.headers.get('content-type')?.startsWith(eventStreamType)) return { response };
      const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text();
      return { response, data };
    };
  };
}

export function responsesRegistration(name) {
  return {
    name,
    endpointUrl: `https://example.services.ai.azure.com/api/projects/project/agents/${name}/endpoint/protocols/openai/responses?api-version=v1`,
    scope: `api://${name}/access_agent`,
  };
}

export async function addAgent(request, registration) {
  const { response, data } = await request('/api/agents', registration);
  assert.equal(response.status, 201);
  return data.agent;
}

export function recordingLogger() {
  const entries = { error: [], warn: [] };
  return { entries, error: message => entries.error.push(message), warn: message => entries.warn.push(message) };
}

export async function responsesChat(stream, respond) {
  const logger = recordingLogger();
  const mock = mockEntra((_url, options) => respond(JSON.parse(options.body), options));
  const request = start(mock.fetcher, undefined, entra.clientId, undefined, undefined, logger)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('test-agent'));
  await signIn(request, mock, agent.id);
  const agentId = agent.id;
  await request('/api/debug', { agentId, enabled: true });

  async function send(message) {
    const { response, data } = await request('/api/chat', { agentId, message }, origin, stream ? eventStreamType : undefined);
    if (!stream) return { status: response.status, result: data };
    assert.ok(response.headers.get('content-type').startsWith(eventStreamType));
    for await (const event of readEventData(response.body)) {
      const parsed = JSON.parse(event);
      if (parsed.type === 'result') return parsed;
    }
    assert.fail('Missing stream result');
  }

  return {
    send, logger,
    state: async () => (await request('/api/state')).data.agents.find(item => item.id === agentId),
    reset: () => request('/api/reset', { agentId }),
  };
}
