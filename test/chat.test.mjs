import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatService } from '../app/.server/chat.js';
import { startDebugRun } from '../app/.server/debug.js';
import { invokeAgent, normalizeAgent } from '../app/.server/foundry.js';
import { authError, requestApi } from '../app/client.js';
import { eventStreamType, readEventData } from '../app/event-stream.js';
import { addAgent, origin, recordingLogger, responsesChat, responsesRegistration, start } from './helpers/chat.mjs';
import { entra, mockEntra, signIn } from './helpers/entra.mjs';
import { foundryResponse } from './helpers/foundry.mjs';

test('Foundry HTTP 400 preserves the protocol, service error detail and original request ID', async () => {
  const base = 'https://example.services.ai.azure.com/api/projects/project/agents/test/endpoint/protocols';
  const headers = { 'x-ms-request-id': 'bad-request-id' };
  const examples = [
    ['responses', 'openai/responses', Response.json({ error: { code: 'InvalidRequest',
      message: 'An active agent version is required.\nToken: sample-access-token' } }, { status: 400, headers }),
    /^Responses API returned HTTP 400\. \(InvalidRequest\) An active agent version is required\. Token: \[redacted\]$/],
    ['a2a', 'a2a', Response.json({ title: 'Bad Request', detail: 'A2A is missing a required setting.' },
      { status: 400, headers: { ...headers, 'content-type': 'application/problem+json' } }),
    /^A2A SendMessage returned HTTP 400\. A2A is missing a required setting\.$/],
    ['responses', 'openai/responses', new Response('<h1>Internal gateway page</h1>',
      { status: 400, headers: { ...headers, 'content-type': 'text/html' } }),
    /^Responses API returned HTTP 400\. Check the agent endpoint settings and request parameters\.$/],
  ];
  for (const [protocol, path, response, message] of examples) {
    const agent = normalizeAgent({ protocol, endpointUrl: base + '/' + path, scope: entra.tenantId }, 'test');
    await assert.rejects(invokeAgent(agent, 'sample-access-token', 'hello', {}, async () => response),
      { status: 400, requestId: 'bad-request-id', message });
  }
});

test('A2A HTTP 403 checks the v1.0 Agent Card with the same token and preserves the SendMessage request ID', async () => {
  const base = 'https://example.services.ai.azure.com/api/projects/project/agents/test/endpoint/protocols/a2a';
  const agent = normalizeAgent({ protocol: 'a2a', endpointUrl: base, scope: entra.tenantId }, 'test');
  for (const [cardStatus, message] of [
    [200, /same token can read/], [403, /denied access.*HTTP 403/], [404, /Agent Card returned HTTP 404/],
    [undefined, /inconclusive/],
  ]) {
    const requests = [];
    const thread = { debugEnabled: true };
    const debug = startDebugRun(thread, 'a2a', []);
    await assert.rejects(invokeAgent(agent, 'test-token', 'hello', thread, async (url, options) => {
      requests.push([options.method, url, options.headers.authorization]);
      if (options.method === 'POST') {
        return new Response(null, { status: 403, headers: { 'x-ms-request-id': 'send-message-id' } });
      }
      assert.equal(options.redirect, 'error');
      if (!cardStatus) throw new Error('Card request timed out');
      return new Response(null, { status: cardStatus, headers: { 'x-ms-request-id': 'card-id' } });
    }, { debug }), { status: 403, requestId: 'send-message-id', message });
    assert.deepEqual(requests, [
      ['POST', base, 'Bearer test-token'],
      ['GET', base + '/agentCard/v1.0', 'Bearer test-token'],
    ]);
    assert.deepEqual(thread.debugRuns[0].steps.map(({ stage, httpStatus, requestId }) => [stage, httpStatus, requestId]), [
      ['foundry-request', 403, 'send-message-id'], ['agent-card', cardStatus, cardStatus ? 'card-id' : undefined],
    ]);
  }
});

test('Responses chat displays deltas before completion and commits only completed turns', { timeout: 5000 }, async t => {
  const encoder = new TextEncoder();
  const frame = event => encoder.encode(`data: ${JSON.stringify(event)}\r\n\r\n`);
  const published = Promise.withResolvers();
  const followUp = Promise.withResolvers();
  let upstream;
  let cancelled;
  const mock = mockEntra((_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(options.headers.accept, eventStreamType);
    assert.equal(body.stream, true);
    const firstTurn = body.input === 'First turn';
    assert.equal(body.previous_response_id, firstTurn ? undefined : 'response-1');
    assert.equal(body.agent_session_id, firstTurn ? undefined : 'session-1');
    return new Response(new ReadableStream({
      start(controller) {
        upstream = controller;
        if (body.input === 'Cancel this turn') {
          cancelled = options.signal;
          cancelled.addEventListener('abort', () => controller.error(cancelled.reason), { once: true });
        }
        controller.enqueue(frame({ type: 'response.function_call_arguments.delta', delta: 'private-arguments' }));
        const delta = frame({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'こんにちは' });
        const split = delta.indexOf(0xe3) + 1;
        controller.enqueue(delta.slice(0, split));
        controller.enqueue(delta.slice(split, -3));
        controller.enqueue(delta.slice(-3));
      },
    }), { headers: { 'content-type': eventStreamType, 'x-ms-request-id': 'stream-request',
      'x-agent-session-id': firstTurn ? 'session-1' : 'uncommitted-session' } });
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('stream-agent'));
  await signIn(request, mock, agent.id);
  await request('/api/debug', { agentId: agent.id, enabled: true });
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const { response } = await request(path, JSON.parse(options.body), origin, options.headers.Accept);
    return response;
  });
  const send = (message, onText) => requestApi('chat', { agentId: agent.id, message }, onText);
  const state = async () => (await request('/api/state')).data.agents.find(item => item.id === agent.id);
  const first = send('First turn', text => published.resolve(text));
  assert.equal(await published.promise, 'こんにちは');
  assert.deepEqual((await state()).messages, []);
  assert.equal((await state()).draft, 'First turn');
  assert.equal((await request('/api/reset', { agentId: agent.id })).response.status, 409);
  upstream.enqueue(frame({ type: 'response.completed', response: {
    id: 'response-1', status: 'completed', output: [
      { type: 'function_call', name: 'lookup', arguments: 'private-arguments' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'こんにちは、世界' }] },
    ],
  } }));
  upstream.close();
  const completed = await first;
  assert.equal((await state()).draft, undefined);
  assert.equal(completed.messages.at(-1).text, 'こんにちは、世界');
  assert.equal(completed.messages.at(-1).tools[0].name, 'lookup');
  assert.doesNotMatch(JSON.stringify(completed), /private-arguments/);
  assert.doesNotMatch(JSON.stringify(completed.debugRuns), /こんにちは|First turn/);

  const interrupted = send('Interrupted turn', text => followUp.resolve(text));
  const failed = assert.rejects(interrupted, { status: 502, message: /did not complete.*stream-request/ });
  await followUp.promise;
  upstream.close();
  await failed;
  assert.deepEqual((await state()).messages, completed.messages);
  assert.equal((await state()).draft, 'Interrupted turn');

  const { response } = await request('/api/chat', { agentId: agent.id, message: 'Cancel this turn' }, origin, eventStreamType);
  const events = readEventData(response.body);
  assert.deepEqual(JSON.parse((await events.next()).value), { type: 'text', delta: 'こんにちは', output: 1, content: 0 });
  await events.return();
  assert.equal(cancelled.aborted, true);
  assert.deepEqual((await state()).messages, completed.messages);
  assert.equal((await state()).draft, 'Cancel this turn');
  assert.equal((await request('/api/reset', { agentId: agent.id })).response.status, 200);
  assert.equal((await state()).draft, undefined);
});

test('a delayed SSE result keeps the history and approval state of its own turn', async () => {
  const mock = mockEntra((_url, options) => JSON.parse(options.body).stream
    ? foundryResponse({ id: 'first', status: 'completed', output: [] }, { stream: true })
    : foundryResponse({ id: 'second', status: 'incomplete', output: [
      { type: 'mcp_approval_request', id: 'lookup', name: 'lookup' },
    ] }));
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const { id: agentId } = await addAgent(request, responsesRegistration('delayed'));
  await signIn(request, mock, agentId);

  const { response } = await request('/api/chat', { agentId, message: 'First' }, origin, eventStreamType);
  await new Promise(resolve => setImmediate(resolve));
  const first = (await request('/api/state')).data.agents[0];
  assert.equal(first.messages.length, 2);
  const { data: second } = await request('/api/chat', { agentId, message: 'Second' });
  assert.equal(second.messages.length, 4);
  assert.equal(second.approval.status, 'pending');

  const events = readEventData(response.body);
  const { result } = JSON.parse((await events.next()).value);
  assert.deepEqual(result.messages, first.messages);
  assert.equal(result.approval, null);
  assert.equal((await events.next()).done, true);
});

test('Responses chat waits for downstream reads and surfaces sanitized upstream stream errors', { timeout: 5000 }, async () => {
  const upstreamRead = Promise.withResolvers();
  const encoder = new TextEncoder();
  const mock = mockEntra((_url, options) => {
    const token = options.headers.authorization.slice('Bearer '.length);
    const events = [
      { type: 'response.output_text.delta', delta: 'partial reply' },
      { type: 'error', code: 'InvalidRequest', message: `Missing configuration.\nToken: ${token}` },
    ];
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')));
        controller.close();
        upstreamRead.resolve();
      },
    }), { headers: { 'content-type': eventStreamType, 'x-ms-request-id': 'stream-error-id' } });
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('stream-error'));
  await signIn(request, mock, agent.id);
  await request('/api/debug', { agentId: agent.id, enabled: true });
  const { response } = await request('/api/chat', { agentId: agent.id, message: 'Keep this draft' }, origin, eventStreamType);
  await upstreamRead.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await request('/api/state')).data.agents[0].debugRuns[0].outcome, 'running');

  const events = readEventData(response.body);
  assert.equal(JSON.parse((await events.next()).value).delta, 'partial reply');
  const { status, result } = JSON.parse((await events.next()).value);
  assert.equal(status, 502);
  assert.equal(result.requestId, 'stream-error-id');
  assert.equal(result.error, 'Responses API returned a stream error. (InvalidRequest) Missing configuration. Token: [redacted]');
  assert.equal(result.debugRuns[0].steps.at(-1).code, 'InvalidRequest');
  assert.doesNotMatch(JSON.stringify(result.debugRuns), /Keep this draft|partial reply|Missing configuration|token-api/);
  assert.equal((await events.next()).done, true);
});

test('a committed turn can be replayed while a later turn is busy', async () => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const invocations = [];
  const mock = mockEntra(async (_url, options) => {
    const { input } = JSON.parse(options.body);
    invocations.push(input);
    if (input === 'Second turn') {
      entered.resolve();
      await finish.promise;
    }
    return Response.json({ id: `response-${invocations.length}`, status: 'completed', output: [] });
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('agent'));
  await signIn(request, mock, agent.id);
  const send = (message, turnId) => request('/api/chat', { agentId: agent.id, message, turnId });
  const firstId = randomUUID();
  const secondId = randomUUID();
  assert.equal((await send('First turn', firstId)).response.status, 200);
  const second = send('Second turn', secondId);
  try {
    await entered.promise;
    const replay = await send('First turn', firstId);
    assert.equal(replay.response.status, 200);
    assert.equal(replay.data.messages.length, 2);
    assert.equal(replay.data.pendingTurnId, secondId);
    assert.equal((await send('Different message', firstId)).response.status, 409);
    assert.equal((await send('Third turn', randomUUID())).response.status, 409);
  } finally {
    finish.resolve();
  }
  assert.equal((await second).response.status, 200);
  assert.deepEqual(invocations, ['First turn', 'Second turn']);
});

test('Cancelling during an Entra refresh releases the thread and lets a retry reuse the result', { timeout: 5000 }, async () => {
  const refreshStarted = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  const mock = mockEntra((_url, options) => {
    assert.equal(options.headers.authorization, 'Bearer refreshed-token');
    assert.equal(JSON.parse(options.body).input, 'Retry');
    return Response.json({ status: 'completed', id: 'retried-response', output: [] });
  }, () => {
    refreshStarted.resolve();
    return refreshed.promise;
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('slow-refresh'));
  await signIn(request, mock, agent.id);
  const { response } = await request('/api/chat', { agentId: agent.id, message: 'Cancelled draft' }, origin, eventStreamType);
  await refreshStarted.promise;
  await response.body.cancel();
  assert.equal((await request('/api/state')).data.agents[0].draft, 'Cancelled draft');
  assert.equal((await request('/api/reset', { agentId: agent.id })).response.status, 200);

  const retry = request('/api/chat', { agentId: agent.id, message: 'Retry' });
  refreshed.resolve(Response.json({ access_token: 'refreshed-token', token_type: 'Bearer', expires_in: 3600,
    refresh_token: 'rotated-refresh' }));
  const completed = await retry;
  assert.equal(completed.response.status, 200);
  assert.equal(completed.data.messages[0].text, 'Retry');
  assert.equal(mock.tokenCalls.filter(({ body }) => body.get('grant_type') === 'refresh_token').length, 1);
});

test('HTTPS hosting keeps shared agent registrations behind tenant sign-in', async () => {
  const appOrigin = 'https://chat.example.azurewebsites.net';
  const clientSecret = 'test-client-secret';
  assert.throws(() => createChatService({ origin: appOrigin, clientId: entra.clientId, clientSecret }), /ENTRA_TENANT_ID/);
  const mock = mockEntra(() => assert.fail('Agent registration must not contact Foundry'));
  const browser = start(mock.fetcher, undefined, entra.clientId, entra.tenantId, clientSecret, undefined, appOrigin);
  const request = browser();
  const initial = await request('/api/state');
  assert.equal(initial.data.registrationLocked, true);
  assert.match(initial.response.headers.get('set-cookie'), /; Secure(?:;|$)/);
  assert.equal((await request('/api/login', {}, origin)).response.status, 403);
  const registration = {
    protocol: 'responses', scope: entra.clientId,
    endpointUrl: 'https://example.services.ai.azure.com/api/projects/demo/agents/chat/endpoint/protocols/openai/responses',
  };
  assert.equal((await request('/api/agents', registration)).response.status, 401);

  const { data: { authorizeUrl } } = await request('/api/login', {});
  const redirectUri = `${appOrigin}/auth/callback`;
  assert.equal(new URL(authorizeUrl).searchParams.get('redirect_uri'), redirectUri);
  const callback = await request(mock.callback(authorizeUrl));
  assert.match(callback.response.headers.get('set-cookie'), /; Secure(?:;|$)/);
  assert.equal(mock.tokenCalls[0].body.get('redirect_uri'), redirectUri);
  assert.equal(mock.tokenCalls[0].body.get('client_secret'), clientSecret);
  const created = await request('/api/agents', registration);
  assert.equal(created.response.status, 201);
  assert.equal((await request('/api/state')).data.agents[0].id, created.data.agent.id);

  const anonymous = browser();
  assert.deepEqual((await anonymous('/api/state')).data.agents, []);
  assert.equal((await anonymous('/api/agents/delete', { agentId: created.data.agent.id })).response.status, 401);
  const { data: signedOut } = await request('/api/logout', {});
  assert.equal(signedOut.registrationLocked, true);
  assert.deepEqual(signedOut.agents, []);
});

test('a configured Entra tenant is used for sign-in and rejects another tenant', async () => {
  assert.throws(() => createChatService({ clientId: entra.clientId, tenantId: 'organizations' }), /ENTRA_TENANT_ID/);
  const mock = mockEntra(() => assert.fail('Sign-in must not contact Foundry'));
  const request = start(mock.fetcher, undefined, entra.clientId, entra.tenantId)();
  await request('/api/state');

  const first = await request('/api/login', {});
  assert.equal(first.response.status, 200);
  const authorize = new URL(first.data.authorizeUrl);
  assert.equal(authorize.pathname, `/${entra.tenantId}/oauth2/v2.0/authorize`);
  assert.equal(authorize.searchParams.get('client_id'), entra.clientId);
  assert.equal(authorize.searchParams.get('redirect_uri'), `${origin}/auth/callback`);
  const otherTenant = await request(mock.callback(authorize, 'test-user', false, randomUUID()));
  assert.equal(otherTenant.response.headers.get('location'), '/?agent=&auth=token');
  assert.equal((await request('/api/state')).data.account, null);

  const second = await request('/api/login', {});
  const accepted = await request(mock.callback(second.data.authorizeUrl));
  assert.equal(accepted.response.headers.get('location'), '/?agent=');
  assert.equal((await request('/api/state')).data.account.name, 'Test User');
  assert.ok(mock.tokenCalls.every(({ body }) => !body.has('client_secret')));
});

test('Azure RBAC registrations are hidden and retained on disk, and new registrations require Blueprint scopes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'foundry-scope-registry-'));
  const registryPath = join(directory, 'agents.registered.json');
  t.after(() => {
    unlinkSync(registryPath);
    rmdirSync(directory);
  });
  const legacy = { ...responsesRegistration('legacy'), id: `local-${randomUUID()}`, scope: 'https://ai.azure.com/.default' };
  writeFileSync(registryPath, JSON.stringify({ agents: [legacy] }));
  const request = start(() => assert.fail('Registration must not make upstream requests'), registryPath)();
  assert.deepEqual((await request('/api/state')).data.agents, []);
  for (const scope of [legacy.scope, 'https://ai.azure.com/user_impersonation', 'https://AI.AZURE.COM:443/user_impersonation']) {
    const result = await request('/api/agents', { ...responsesRegistration('rbac'), scope });
    assert.equal(result.response.status, 400);
    assert.match(result.data.error, /Agent Blueprint delegated scope/);
  }
  const active = await addAgent(request, responsesRegistration('blueprint'));
  assert.deepEqual((await request('/api/state')).data.agents.map(agent => agent.id), [active.id]);
  assert.deepEqual(JSON.parse(readFileSync(registryPath, 'utf8')).agents.find(agent => agent.id === legacy.id), legacy);
});

test('registration, edit and deletion survive restart without a tenant setting', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'foundry-agent-registry-'));
  const registryPath = join(directory, 'agents.registered.json');
  t.after(() => {
    try { unlinkSync(registryPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(directory);
  });
  const browser = start(() => assert.fail('Registration must not make upstream requests'), registryPath);
  const request = browser();
  assert.deepEqual((await request('/api/state')).data.agents, []);
  const registration = {
    responsesUrl: 'https://example.services.ai.azure.com/api/projects/project/agents/my-agent/endpoint/protocols/openai/responses',
    scope: '33333333-3333-3333-3333-333333333333',
  };
  const rejected = await request('/api/agents', { ...registration, responsesUrl: 'https://example.com/responses' });
  assert.equal(rejected.response.status, 400);
  assert.deepEqual((await request('/api/state')).data.agents, []);

  const added = await request('/api/agents', registration);
  assert.equal(added.response.status, 201);
  const { id, name, connected } = added.data.agent;
  assert.equal(name, 'my-agent');
  assert.equal(connected, false);
  assert.equal((await request('/api/login', { agentId: id })).response.status, 412);
  assert.equal((await request('/api/agents', { ...registration, name: 'Duplicate' })).response.status, 409);
  const custom = { ...registration, name: 'Custom permission', scope: 'api://custom-blueprint/use_agent' };
  const extra = await request('/api/agents', custom);
  assert.equal(extra.response.status, 201);
  assert.equal((await request('/api/agents/delete', { agentId: 'prompt' })).response.status, 404);
  assert.equal((await request('/api/agents/delete', { agentId: extra.data.agent.id }, 'http://other.example')).response.status, 403);
  assert.equal((await request('/api/agents/delete', { agentId: extra.data.agent.id })).response.status, 200);
  const renamed = await request('/api/agents/update', { ...registration, agentId: id, name: 'Renamed' });
  assert.equal(renamed.data.agent.name, 'Renamed');

  const scope = `api://${registration.scope}/access_agent`;
  const mock = mockEntra(async (url, options) => {
    assert.equal(url, `${registration.responsesUrl}?api-version=v1`);
    const { input } = JSON.parse(options.body);
    assert.equal(options.headers.authorization, `Bearer token-${input === 'After the change' ? 'api://replacement/access_agent' : scope}`);
    return Response.json({ status: 'completed', id: 'resp_registered', output: [] });
  });
  const restarted = start(mock.fetcher, registryPath, entra.clientId);
  const fresh = restarted();
  const saved = await fresh('/api/state');
  assert.deepEqual(saved.data.agents.map(agent => [agent.name, agent.connected]), [['Renamed', false]]);
  assert.equal(saved.data.signInAvailable, true);
  assert.equal(saved.data.account, null);
  await signIn(fresh, mock, id);
  const chat = await fresh('/api/chat', { agentId: id, message: 'Hello \u{1F44B}' });
  assert.equal(chat.response.status, 200);
  assert.deepEqual(mock.tokenCalls.map(call => call.body.get('scope')), ['openid profile offline_access', scope]);
  const nameOnly = await fresh('/api/agents/update', { ...registration, agentId: id, name: 'Updated' });
  assert.equal(nameOnly.data.agent.connected, true);
  assert.equal(nameOnly.data.agent.messages.length, 2);
  const changed = await fresh('/api/agents/update', { ...registration, agentId: id, scope: 'api://replacement/access_agent' });
  assert.equal(changed.data.agent.connected, true);
  assert.deepEqual(changed.data.agent.messages, []);
  assert.equal((await fresh('/api/chat', { agentId: id, message: 'After the change' })).response.status, 200);
  assert.equal((await fresh('/api/logout', {})).data.account, null);
  assert.equal((await fresh('/api/chat', { agentId: id, message: 'Old connection' })).response.status, 401);
  assert.deepEqual((await fresh('/api/agents/delete', { agentId: id })).data.agents, []);
  const emptyRestart = start(mock.fetcher, registryPath, entra.clientId);
  assert.deepEqual((await emptyRestart()('/api/state')).data.agents, []);
});

test('the registry restores only explicit additions and sign-in uses the startup client ID', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'foundry-legacy-registry-'));
  const registryPath = join(directory, 'agents.registered.json');
  t.after(() => { unlinkSync(registryPath); rmdirSync(directory); });
  const id = 'local-11111111-1111-4111-8111-111111111111';
  const old = {
    ...entra, id, name: 'Legacy registration', kind: 'hosted',
    responsesUrl: 'https://example.services.ai.azure.com/api/projects/project/agents/legacy/endpoint/protocols/openai/responses',
    scope: 'api://legacy/access_agent',
  };
  writeFileSync(registryPath, JSON.stringify([old, { id: 'file-configured' }]));
  const browser = start(() => assert.fail('No upstream call is necessary'), registryPath);
  const request = browser();
  const saved = await request('/api/state');
  assert.equal(saved.data.signInAvailable, false);
  assert.deepEqual(saved.data.agents.map(agent => agent.id), [id]);
  assert.equal((await request('/api/login', { agentId: id })).response.status, 412);
});

test('delegated Blueprint tokens and continuations stay bound to their agent', async () => {
  const promptRegistration = responsesRegistration('prompt');
  const hostedRegistration = responsesRegistration('hosted');
  const invocations = [];
  const mock = mockEntra(async (url, options) => {
    const body = JSON.parse(options.body);
    invocations.push({ url, auth: options.headers.authorization, body });
    if (body.input === 'Denied test') {
      return Response.json({}, { status: 403, headers: { 'x-ms-request-id': 'denied-request' } });
    }
    const hosted = url === hostedRegistration.endpointUrl;
    return Response.json({
      status: 'completed', id: `resp_${invocations.length}`,
      agent_session_id: hosted ? body.agent_session_id ?? `session_${invocations.length}` : undefined,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply' }] }],
    });
  });
  const clientSecret = 'test-secret+&=#';
  const browser = start(mock.fetcher, undefined, entra.clientId, undefined, clientSecret);
  const request = browser();
  const other = browser();
  await request('/api/state');
  await other('/api/state');
  const prompt = await addAgent(request, promptRegistration);
  const hosted = await addAgent(request, hostedRegistration);
  const agents = [prompt, hosted];

  assert.equal((await request('/api/chat', { agentId: prompt.id, message: 'Hello \u{1F44B}' })).response.status, 401);
  const login = (await request('/api/login', { agentId: prompt.id })).data.authorizeUrl;
  assert.equal(new URL(login).searchParams.has('client_secret'), false);
  const callback = mock.callback(login);
  assert.equal((await other(callback)).response.headers.get('location'), '/?auth=state');
  assert.equal((await request(callback)).response.headers.get('location'), `/?agent=${prompt.id}`);
  assert.equal((await request(callback)).response.headers.get('location'), '/?auth=state');
  assert.deepEqual((await request('/api/state')).data.account, { name: 'Test User' });
  for (const agent of agents) {
    await request('/api/chat', { agentId: agent.id, message: 'Hello \u{1F44B}' });
    const followUp = await request('/api/chat', { agentId: agent.id, message: 'Follow-up question' });
    assert.equal(followUp.data.messages.at(-1).text, 'Reply');
  }

  assert.deepEqual(invocations.map(call => call.auth), agents.flatMap(agent => Array(2).fill(`Bearer token-${agent.scope}`)));
  assert.equal(invocations[0].url, prompt.endpointUrl);
  assert.equal(invocations[2].url, hosted.endpointUrl);
  assert.deepEqual(invocations.map(call => call.body.previous_response_id), [undefined, 'resp_1', undefined, 'resp_3']);
  assert.deepEqual(invocations.map(call => call.body.agent_session_id), [undefined, undefined, undefined, 'session_3']);
  const denied = await request('/api/chat', { agentId: hosted.id, message: 'Denied test' });
  assert.equal(denied.response.status, 403);
  assert.equal(denied.data.requestId, 'denied-request');
  assert.equal(invocations.length, 5);
  assert.equal((await request('/api/state')).data.agents[1].messages.length, 4);
  assert.deepEqual((await other('/api/state')).data.agents.map(agent => agent.messages.length), [0, 0]);
  await request('/api/reset', { agentId: hosted.id });
  assert.deepEqual((await request('/api/state')).data.agents.map(agent => agent.messages.length), [4, 0]);
  await request('/api/chat', { agentId: hosted.id, message: 'New question' });
  assert.deepEqual(invocations.at(-1).body, { input: 'New question', stream: false, store: true });
  const followUp = await request('/api/chat', { agentId: hosted.id, message: 'New chat follow-up' });
  assert.equal(followUp.response.status, 200);
  assert.equal(invocations.at(-1).body.previous_response_id, 'resp_6');
  assert.equal(invocations.at(-1).body.agent_session_id, 'session_6');
  assert.deepEqual(mock.tokenCalls.map(call => call.body.get('scope')), ['openid profile offline_access', ...agents.map(agent => agent.scope)]);
  assert.ok(mock.tokenCalls.every(({ body }) => new URLSearchParams(body.toString()).get('client_secret') === clientSecret));
});

test('incremental consent keeps the draft and rejects a forged token and a different account', async () => {
  const registration = responsesRegistration('consent-agent');
  let invocations = 0;
  const mock = mockEntra(async (_url, options) => {
    invocations += 1;
    assert.equal(options.headers.authorization, `Bearer consent-${registration.scope}`);
    return Response.json({ status: 'completed', id: 'resp_consented', output: [] });
  }, () => Response.json({ error: 'consent_required' }, { status: 400 }));
  const browser = start(mock.fetcher, undefined, entra.clientId);
  const request = browser();
  await request('/api/state');
  const agent = await addAgent(request, registration);
  const login = (await request('/api/login', {})).data.authorizeUrl;
  const forged = await request(mock.callback(login, 'test-user', true));
  assert.match(forged.response.headers.get('location'), /auth=token/);
  assert.equal((await request('/api/state')).data.account, null);
  await signIn(request, mock, agent.id);
  await request('/api/debug', { agentId: agent.id, enabled: true });

  const send = () => request('/api/chat', { agentId: agent.id, message: 'Message to send after consent' });
  const first = await send();
  assert.equal(first.data.debugRuns[0].outcome, 'awaiting-consent');
  const consent = new URL(first.data.authorizeUrl);
  assert.equal(consent.pathname, `/${entra.tenantId}/oauth2/v2.0/authorize`);
  assert.equal(consent.searchParams.get('scope'), `${agent.scope} openid profile offline_access`);
  assert.equal(invocations, 0);
  assert.match((await request(mock.callback(consent, 'different-user'))).response.headers.get('location'), /auth=account/);
  const next = await send();
  assert.equal((await request(mock.callback(next.data.authorizeUrl))).response.headers.get('location'), `/?agent=${agent.id}`);
  const afterConsent = (await request('/api/state')).data.agents[0];
  assert.equal(afterConsent.draft, 'Message to send after consent');
  assert.deepEqual(afterConsent.debugRuns.map(run => run.outcome), ['consent-completed', 'failed']);
  assert.deepEqual(afterConsent.debugRuns[0].steps.map(step => step.stage), ['token-refresh', 'consent', 'consent']);
  assert.equal((await send()).data.messages.length, 2);
  assert.equal(invocations, 1);
  assert.equal((await request('/api/state')).data.agents[0].draft, undefined);
});

test('parallel incremental consents keep each agent’s draft and callback', async () => {
  const grants = [];
  const mock = mockEntra((_url, options) => {
    grants.push(options.headers.authorization);
    return Response.json({ status: 'completed', id: 'completed', output: [] });
  }, () => Response.json({ error: 'consent_required' }, { status: 400 }));
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const alpha = await addAgent(request, responsesRegistration('alpha'));
  const beta = await addAgent(request, responsesRegistration('beta'));
  await signIn(request, mock, alpha.id);
  const send = (agent, message) => request('/api/chat', { agentId: agent.id, message });
  const first = await send(alpha, 'Restore alpha');
  const second = await send(beta, 'Restore beta');
  const firstCallback = mock.callback(first.data.authorizeUrl);
  const secondCallback = mock.callback(second.data.authorizeUrl);

  assert.equal((await request(firstCallback)).response.headers.get('location'), `/?agent=${alpha.id}`);
  assert.equal((await request(firstCallback)).response.headers.get('location'), '/?auth=state');
  assert.equal((await request(secondCallback)).response.headers.get('location'), `/?agent=${beta.id}`);
  const { data } = await request('/api/state');
  assert.deepEqual(data.agents.map(agent => agent.draft), ['Restore alpha', 'Restore beta']);
  assert.equal((await send(alpha, 'Restore alpha')).data.messages.length, 2);
  assert.equal((await send(beta, 'Restore beta')).data.messages.length, 2);
  assert.deepEqual(grants, [`Bearer consent-${alpha.scope}`, `Bearer consent-${beta.scope}`]);
});

test('completing an initial sign-in invalidates another tab’s sign-in', async () => {
  const mock = mockEntra(() => assert.fail('Unexpected Foundry request'));
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const first = await request('/api/login', {});
  const second = await request('/api/login', {});
  const firstCallback = mock.callback(first.data.authorizeUrl);
  const secondCallback = mock.callback(second.data.authorizeUrl, 'another-account');

  assert.equal((await request(firstCallback)).response.headers.get('location'), '/?agent=');
  assert.equal((await request(secondCallback)).response.headers.get('location'), '/?auth=state');
  assert.equal(mock.tokenCalls.length, 1);
  assert.ok((await request('/api/state')).data.account);
});

for (const redemptionFails of [false, true]) {
  test(`a late overlapping sign-in cannot overwrite the rotated cookie (redemption fails: ${redemptionFails})`, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const mock = mockEntra(() => assert.fail('Unexpected Foundry request'));
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let slowCode;
    const fetcher = async (url, options) => {
      if (slowCode && options.body?.get('code') === slowCode) {
        entered.resolve();
        await finish.promise;
        if (redemptionFails) throw new Error('Mock Entra connection failed');
      }
      return mock.fetcher(url, options);
    };
    const request = start(fetcher, undefined, entra.clientId, undefined, undefined, recordingLogger())();
    await request('/api/state');
    now += 4 * 60 * 60_000 - 1_000;
    const slow = await request('/api/login', {});
    const fast = await request('/api/login', {});
    const slowCallback = mock.callback(slow.data.authorizeUrl, 'slow-account');
    slowCode = new URL(slowCallback, origin).searchParams.get('code');
    now += 2_000;
    const late = request(slowCallback);
    try {
      await entered.promise;
      const winner = await request(mock.callback(fast.data.authorizeUrl));
      assert.equal(winner.response.headers.get('location'), '/?agent=');
      assert.ok(winner.response.headers.has('set-cookie'));
    } finally {
      finish.resolve();
    }
    const { response } = await late;
    assert.match(response.headers.get('location'), /auth=token/);
    assert.ok(!response.headers.has('set-cookie'), 'Late callback must not issue a session cookie');
    assert.ok((await request('/api/state')).data.account);
  });
}

test('expired incremental consent preserves the agent and tells the signed-in user to retry', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const mock = mockEntra(() => assert.fail('Unexpected Foundry request'),
    () => Response.json({ error: 'consent_required' }, { status: 400 }));
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('alpha'));
  await signIn(request, mock, agent.id);
  await request('/api/debug', { agentId: agent.id, enabled: true });
  const send = () => request('/api/chat', { agentId: agent.id, message: 'Keep this draft' });
  const first = await send();
  now += 600_001;
  const callback = await request(mock.callback(first.data.authorizeUrl));
  const location = new URL(callback.response.headers.get('location'), origin);
  const { data } = await request('/api/state');

  assert.equal(location.searchParams.get('agent'), agent.id);
  assert.ok(data.account);
  assert.equal(data.agents[0].draft, 'Keep this draft');
  assert.equal(data.agents[0].debugRuns[0].outcome, 'failed');
  assert.match(authError(location.searchParams, Boolean(data.account)), /retry/i);
  assert.match(authError(location.searchParams, false), /sign in again/i);
  assert.ok((await send()).data.authorizeUrl);
});

test('A2A v1 uses Prompt task and context IDs while Hosted calls stay single-turn', async () => {
  const base = 'https://example.services.ai.azure.com/api/projects/project/agents/test-agent/endpoint/protocols/a2a';
  const blueprintId = '33333333-3333-3333-3333-333333333333';
  const blueprintScope = `api://${blueprintId}/access_agent`;
  const hostedBlueprintScope = 'api://44444444-4444-4444-4444-444444444444/access_agent';
  const messages = [];
  const mock = mockEntra(async (url, options) => {
    assert.equal(url, base);
    assert.equal(options.headers['A2A-Version'], '1.0');
    const body = JSON.parse(options.body);
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.method, 'SendMessage');
    assert.equal(body.params.configuration, undefined);
    const message = body.params.message;
    assert.equal(message.role, 'ROLE_USER');
    assert.ok(message.messageId);
    assert.deepEqual(Object.keys(message.parts[0]), ['text']);
    messages.push(message);
    const input = message.parts[0].text;
    assert.equal(options.headers.authorization, `Bearer token-${input.startsWith('Hosted') ? hostedBlueprintScope : blueprintScope}`);
    if (input.startsWith('Hosted') && message.contextId) {
      return Response.json({ jsonrpc: '2.0', id: body.id,
        error: { code: -32099, data: [{ reason: 'HOSTED_AGENT_NOT_SUPPORTED' }] } }, { status: 400 });
    }
    const result = input === 'First message' ? {
      task: { id: 'task-1', contextId: 'ctx-1', status: {
        state: 'TASK_STATE_INPUT_REQUIRED', message: { parts: [{ text: 'Please provide more information' }] },
      } },
    } : input === 'More information' ? {
      task: { id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ parts: [{ text: 'Artifact' }, { data: { value: 1 } }] }] },
    } : { message: { role: 'ROLE_AGENT', contextId: 'ctx-message', parts: [{ text: 'Direct reply' }] } };
    if (input === 'Failure') return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32099 } });
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  });
  const browser = start(mock.fetcher, undefined, entra.clientId);
  const request = browser();
  await request('/api/state');
  const common = { protocol: 'a2a' };
  await signIn(request, mock);
  assert.equal((await request('/api/agents', { ...common, scope: blueprintId,
    endpointUrl: `${base}?a2a-version=0.3` })).response.status, 400);

  async function add(details) {
    const registered = await request('/api/agents', { ...common, ...details });
    assert.equal(registered.response.status, 201);
    assert.equal(registered.data.agent.protocol, 'a2a');
    return registered.data.agent.id;
  }

  const prompt = await add({ endpointUrl: `${base}/agentCard/v1.0`, scope: blueprintId });
  const hosted = await add({ endpointUrl: base, scope: hostedBlueprintScope });
  await request('/api/debug', { agentId: prompt, enabled: true });
  await request('/api/debug', { agentId: hosted, enabled: true });

  const send = (agentId, message, turnId) => request('/api/chat', { agentId, message, turnId });
  const turnId = '55555555-5555-4555-8555-555555555555';
  const firstPrompt = (await send(prompt, 'First message', turnId)).data;
  assert.equal(firstPrompt.messages.at(-1).text, 'Please provide more information');
  assert.deepEqual(firstPrompt.debugRuns[0].steps.at(-1), {
    stage: 'response', outcome: 'succeeded', taskId: 'task-1', contextId: 'ctx-1', taskState: 'TASK_STATE_INPUT_REQUIRED',
  });
  assert.deepEqual((await send(prompt, 'First message', turnId)).data, firstPrompt);
  assert.equal((await send(prompt, 'Other message', turnId)).response.status, 409);
  assert.equal(messages.length, 1);
  assert.equal((await send(prompt, 'More information')).data.messages.at(-1).text, 'Artifact');
  const failed = await send(prompt, 'Failure');
  assert.equal(failed.response.status, 502);
  assert.match(failed.data.error, /-32099/);
  assert.equal((await send(prompt, 'Follow-up question')).data.messages.at(-1).text, 'Direct reply');
  await request('/api/reset', { agentId: prompt });
  await send(prompt, 'After reset');
  await send(hosted, 'Hosted first message');
  const retried = (await send(hosted, 'Hosted follow-up')).data;
  assert.equal(retried.singleTurn, true);
  assert.deepEqual(retried.debugRuns[0].steps.map(step => [step.stage, step.httpStatus, step.rpcCode]), [
    ['token-cache', undefined, undefined], ['foundry-request', 400, undefined], ['response', undefined, -32099],
    ['a2a-retry', 200, undefined], ['response', undefined, undefined],
  ]);
  assert.equal((await send(hosted, 'Hosted final message')).data.singleTurn, true);
  assert.deepEqual(mock.tokenCalls.map(call => call.body.get('scope')), ['openid profile offline_access', blueprintScope, hostedBlueprintScope]);
  assert.deepEqual(messages.map(({ contextId, taskId }) => [contextId, taskId]), [
    [undefined, undefined], ['ctx-1', 'task-1'], ['ctx-1', undefined], ['ctx-1', undefined],
    [undefined, undefined], [undefined, undefined], ['ctx-message', undefined], [undefined, undefined], [undefined, undefined],
  ]);
});

test('the registry keeps unusable entries on disk and reports files it cannot read', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'foundry-invalid-registry-'));
  const registryPath = join(directory, 'agents.registered.json');
  t.after(() => { unlinkSync(registryPath); rmdirSync(directory); });
  const valid = { ...responsesRegistration('valid'), id: `local-${randomUUID()}` };
  const broken = { ...responsesRegistration('broken'), id: `local-${randomUUID()}`, endpointUrl: 'https://example.com/responses' };
  const foreign = { id: 'file-configured' };
  writeFileSync(registryPath, JSON.stringify({ agents: [valid, broken, foreign] }));

  const logger = recordingLogger();
  const request = start(() => assert.fail('No upstream call is necessary'), registryPath, undefined, undefined, undefined, logger)();
  assert.deepEqual((await request('/api/state')).data.agents.map(agent => agent.id), [valid.id]);
  assert.equal(logger.entries.warn.length, 1);
  assert.match(logger.entries.warn[0], /Skipped 1 invalid agent registration/);
  const added = await addAgent(request, responsesRegistration('added'));
  const stored = JSON.parse(readFileSync(registryPath, 'utf8')).agents;
  assert.deepEqual(stored.map(agent => agent.id), [valid.id, added.id, broken.id, foreign.id]);
  assert.deepEqual(stored.find(agent => agent.id === broken.id), broken);

  for (const [content, message] of [
    ['{ "agents": [', /not valid JSON/], ['{}', /must contain an "agents" array/], ['null', /must contain an "agents" array/],
    [JSON.stringify([valid, valid]), /duplicate agent IDs/],
  ]) {
    writeFileSync(registryPath, content);
    assert.throws(() => createChatService({ registryPath, logger }), { message });
    assert.equal(readFileSync(registryPath, 'utf8'), content);
  }
});

test('sessions slide while in use and the oldest anonymous session is evicted at the limit', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const mock = mockEntra(() => assert.fail('No agent call is necessary'));
  const chat = createChatService({ fetcher: mock.fetcher, clientId: entra.clientId, maxSessions: 3 });
  const hour = 60 * 60_000;
  const browser = () => {
    let cookie;
    const request = async (path, payload) => {
      const headers = cookie ? { cookie } : {};
      if (payload) Object.assign(headers, { origin, 'content-type': 'application/json' });
      const operation = path.startsWith('/auth/callback') ? 'callback' : path.slice('/api/'.length);
      const response = await chat(new Request(`${origin}${path}`, {
        method: payload ? 'POST' : 'GET', headers, body: payload && JSON.stringify(payload),
      }), operation);
      const setCookie = response.headers.get('set-cookie');
      cookie = setCookie?.split(';')[0] ?? cookie;
      return { response, setCookie, data: response.headers.get('content-type')?.includes('json') ? await response.json() : undefined };
    };
    return request;
  };

  const user = browser();
  assert.ok((await user('/api/state')).setCookie);
  await signIn(user, mock);
  t.mock.timers.tick(3 * hour);
  assert.equal((await user('/api/state')).setCookie, null, 'A recently issued cookie is not reissued.');
  t.mock.timers.tick(2 * hour);
  assert.match((await user('/api/state')).setCookie, /Max-Age=28800/);
  t.mock.timers.tick(7 * hour);
  assert.equal((await user('/api/state')).data.account.name, 'Test User', 'Activity extends the 8-hour lifetime.');

  const anonymous = browser();
  await anonymous('/api/state');
  await browser()('/api/state');
  await browser()('/api/state');
  assert.equal((await anonymous('/api/logout', {})).response.status, 401, 'The oldest anonymous session was evicted.');
  assert.equal((await user('/api/state')).data.account.name, 'Test User', 'Signed-in sessions are evicted last.');

  t.mock.timers.tick(9 * hour);
  const expired = await user('/api/state');
  assert.equal(expired.data.account, null);
  assert.ok(expired.setCookie);
});

for (const stream of [false, true]) {
  test(`Responses keeps only confirmed session IDs over ${stream ? 'SSE' : 'JSON'}`, async () => {
    const calls = [];
    const { send, state, reset } = await responsesChat(stream, body => {
      calls.push(body);
      const status = ['failed', 'incomplete'].includes(body.input) ? body.input : 'completed';
      const result = { id: body.input, status, output: [] };
      if (body.input === 'both' || body.input === 'body') result.agent_session_id = 'from-body';
      const sessionId = body.input === 'both' ? 'from-header' : status === 'completed' ? undefined : 'discard';
      return foundryResponse(result, { stream, sessionId });
    });
    for (const message of ['both', 'failed', 'incomplete', 'missing', 'body', 'last']) {
      const expected = ['failed', 'incomplete'].includes(message) ? 502 : 200;
      assert.equal((await send(message)).status, expected);
    }
    assert.equal((await state()).messages.length, 8);
    assert.equal((await reset()).response.status, 200);
    assert.equal((await send('fresh')).status, 200);
    assert.deepEqual(calls.map(call => [call.previous_response_id, call.agent_session_id]), [
      [undefined, undefined], ['both', 'from-header'], ['both', 'from-header'], ['both', 'from-header'],
      ['missing', 'from-header'], ['body', 'from-body'], [undefined, undefined],
    ]);
  });
}
