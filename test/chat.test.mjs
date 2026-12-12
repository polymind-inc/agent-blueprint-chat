import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatService } from '../app/.server/chat.js';
import { startDebugRun } from '../app/.server/debug.js';
import { invokeAgent, normalizeAgent } from '../app/.server/foundry.js';
import { requestApi } from '../app/client.js';
import { eventStreamType, readEventData } from '../app/event-stream.js';

const origin = 'http://localhost:4317';
const entra = {
  tenantId: '11111111-1111-1111-1111-111111111111',
  clientId: '22222222-2222-2222-2222-222222222222',
};
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const microsoft = 'https://login.microsoftonline.com';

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

function mockEntra(invoke, refresh) {
  const grants = new Map();
  const tokenCalls = [];
  const accessToken = value => ({ access_token: value, token_type: 'Bearer', expires_in: 3600 });
  async function fetcher(url, options) {
    if (url.endsWith('/discovery/v2.0/keys')) {
      const directory = new URL(url).pathname.split('/')[1];
      assert.ok(['organizations', entra.tenantId].includes(directory));
      const issuer = `${microsoft}/${directory === 'organizations' ? '{tenantid}' : directory}/v2.0`;
      return Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', issuer }] });
    }
    if (!url.startsWith(microsoft)) return invoke(url, options);
    const body = options.body;
    const scope = body.get('scope');
    tokenCalls.push({ url, body });
    if (body.get('grant_type') === 'refresh_token') {
      assert.equal(url, `${microsoft}/${entra.tenantId}/oauth2/v2.0/token`);
      assert.equal(body.get('refresh_token'), 'refresh');
      return refresh?.(scope) ?? Response.json(accessToken(`token-${scope}`));
    }
    const grant = grants.get(body.get('code'));
    assert.ok(grant);
    assert.equal(url, grant.url.href.split('?')[0].replace(/authorize$/, 'token'));
    assert.equal(scope, grant.url.searchParams.get('scope'));
    assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), grant.url.searchParams.get('code_challenge'));
    const now = Math.floor(Date.now() / 1000);
    const jwt = [{ alg: 'RS256', kid: 'test' }, {
      iss: `${microsoft}/${grant.tenantId}/v2.0`, tid: grant.tenantId, sub: grant.subject, name: 'Test User',
      aud: body.get('client_id'), nonce: grant.url.searchParams.get('nonce'), iat: now, exp: now + 3600,
    }].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    const signature = grant.forged ? 'bad-signature' : sign('RSA-SHA256', Buffer.from(jwt), keys.privateKey).toString('base64url');
    return Response.json({ ...accessToken(`consent-${scope.split(' ')[0]}`), refresh_token: 'refresh', id_token: `${jwt}.${signature}` });
  }
  function callback(authorizeUrl, subject = 'test-user', forged = false, tenantId = entra.tenantId) {
    const url = new URL(authorizeUrl);
    const code = randomUUID();
    grants.set(code, { url, subject, forged, tenantId });
    return `/auth/callback?code=${code}&state=${url.searchParams.get('state')}`;
  }
  return { fetcher, callback, tokenCalls };
}

async function signIn(request, mock, agentId) {
  const { data } = await request('/api/login', { agentId });
  const auth = new URL(data.authorizeUrl);
  assert.equal(auth.pathname, '/organizations/oauth2/v2.0/authorize');
  assert.equal(auth.searchParams.get('scope'), 'openid profile offline_access');
  const result = await request(mock.callback(auth));
  assert.equal(result.response.headers.get('location'), `/?agent=${agentId ?? ''}`);
}

function start(fetcher, registryPath, clientId, tenantId, clientSecret, logger, appOrigin = origin) {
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

test('Responses OAuth consent links survive streaming and allow a follow-up using the consent response ID', async () => {
  const link = 'https://consent.example.com/login?ticket=test%2Bconsent&source=tool';
  const secondLink = 'https://consent.example.com/another';
  const item = { type: 'oauth_consent_request', id: 'consent-1', consent_link: link, created_by: { raw: 'private-data' } };
  const mock = mockEntra((_url, options) => {
    const body = JSON.parse(options.body);
    if (body.previous_response_id) {
      assert.equal(body.previous_response_id, 'response-consent');
      assert.equal(body.agent_session_id, 'session-consent');
      assert.equal(body.input, 'Use the tool');
      return Response.json({ id: 'response-done', status: 'completed', output: [] });
    }
    const output = [
      { ...item, consent_link: 'javascript:alert(1)' },
      { ...item, consent_link: 'http://consent.example.com' },
      { ...item, consent_link: 'https://user:secret@consent.example.com' },
      { ...item, consent_link: `https://consent.example.com/${options.headers.authorization.slice(7)}` },
      { ...item, id: 'consent-2', consent_link: secondLink },
    ];
    const result = { id: 'response-consent', agent_session_id: 'session-consent', status: 'incomplete', output };
    if (body.input === 'Invalid consent') return Response.json({ ...result, output: output.slice(0, -1) });
    if (!body.stream) return Response.json({ ...result, output: [item, ...output] });
    const events = [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 1, item: output.at(-1) },
      { type: 'response.incomplete', response: result },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': eventStreamType },
    });
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('oauth-agent'));
  await signIn(request, mock, agent.id);
  await request('/api/debug', { agentId: agent.id, enabled: true });
  const message = { agentId: agent.id, message: 'Use the tool' };

  const { response } = await request('/api/chat', message, origin, eventStreamType);
  let streamed;
  for await (const event of readEventData(response.body)) streamed = JSON.parse(event);
  assert.equal(streamed.status, 200);
  const { messages, debugRuns } = streamed.result;
  const reply = messages.at(-1);
  assert.equal(reply.role, 'assistant');
  assert.deepEqual(reply.consentLinks, [secondLink, link]);
  assert.equal(debugRuns[0].outcome, 'awaiting-consent');
  assert.doesNotMatch(JSON.stringify(streamed), /private-data|javascript:|user:secret|token-api/);
  assert.doesNotMatch(JSON.stringify(debugRuns), /consent\.example\.com|Use the tool/);
  const state = (await request('/api/state')).data;
  assert.deepEqual(state.agents.find(item => item.id === agent.id).messages, messages);

  const continued = await request('/api/chat', message);
  assert.equal(continued.response.status, 200);
  assert.equal(continued.data.messages.at(-1).consentLinks, undefined);

  await request('/api/reset', { agentId: agent.id });
  const rejected = await request('/api/chat', { ...message, message: 'Invalid consent' });
  assert.equal(rejected.response.status, 502);
  assert.doesNotMatch(JSON.stringify(rejected.data), /consent\.example\.com|javascript:/);
  const json = await request('/api/chat', message);
  assert.deepEqual(json.data.messages.at(-1).consentLinks, [link, secondLink]);
});

test('Responses MCP approvals merge stream-only calls without reordering final calls', async () => {
  const requests = Object.fromEntries(['A', 'B', 'C', 'D', 'E'].map(id => [id, {
    type: 'mcp_approval_request', id, name: 'lookup', server_label: 'sample-mcp',
  }]));
  const cases = [
    { final: ['A', 'B'], streamed: [['A', 5]], expected: ['A', 'B'] },
    { final: ['B'], streamed: [['B', 6], ['A', 5]], expected: ['A', 'B'] },
    { final: ['A', 'B'], streamed: [['C', 5], ['B', 6]], expected: ['A', 'C', 'B'] },
    { final: ['B', 'D'], streamed: [['E', 9], ['C', 7], ['D', 8], ['A', 5], ['B', 6]],
      expected: ['A', 'B', 'C', 'D', 'E'] },
    { final: ['A', 'B'], streamed: [['D', 8], ['C', 7]], expected: ['A', 'B', 'C', 'D'] },
  ];
  for (const { final, streamed, expected } of cases) {
    const events = streamed.map(([id, output_index]) => ({
      type: 'response.output_item.done', output_index, item: requests[id],
    }));
    events.push({
      type: 'response.incomplete',
      response: { id: 'pending-response', status: 'incomplete', output: final.map(id => requests[id]) },
    });
    const fetcher = async () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': eventStreamType },
    });
    const result = await invokeAgent({ protocol: 'responses', endpointUrl: 'https://example.com/responses' },
      'sample-access-token', 'hello', {}, fetcher, { onText() {} });
    assert.deepEqual(result.approvals.map(approval => approval.requestId), expected);
  }
});

test('Responses MCP approvals resume the pending response with one decision per call', async () => {
  const firstPath = 'docs/ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-overview.md';
  const first = { type: 'mcp_approval_request', id: 'approval-1', name: 'lookup', server_label: 'sample-mcp',
    arguments: JSON.stringify({ path: firstPath }) };
  const second = { ...first, id: 'approval-2',
    arguments: { path: 'docs/second.md', authorization: 'raw-authorization', target: 'Bearer hidden-value' } };
  const continuation = Promise.withResolvers();
  const started = Promise.withResolvers();
  const finishDisconnected = Promise.withResolvers();
  const rejectingStarted = Promise.withResolvers();
  const finishRejecting = Promise.withResolvers();
  let submissions = 0;
  let singleSubmissions = 0;
  let continuationFailure;
  const stream = (events, headers) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': eventStreamType, ...headers },
  });
  const mock = mockEntra(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (typeof body.input === 'string') {
      const result = { id: 'pending-response', status: 'incomplete', output: [first] };
      const headers = { 'x-agent-session-id': 'approval-session' };
      return body.stream ? stream([
        { type: 'response.output_item.done', output_index: 1, item: second },
        { type: 'response.output_item.done', output_index: 0, item: first },
        { type: 'response.incomplete', response: { ...result, output: [second] } },
      ], headers) : Response.json(result, { headers });
    }
    if (body.input.length === 1) {
      singleSubmissions++;
      if (continuationFailure === 'rejected after disconnect') {
        rejectingStarted.resolve();
        await finishRejecting.promise;
        return Response.json({ error: { code: 'AgentEndpointNotFound' } }, {
          status: 404, headers: { 'x-ms-request-id': 'rejected-approval' },
        });
      }
      if (continuationFailure === 'network') throw new TypeError(`Failed to fetch (${options.headers.authorization})`);
      if (continuationFailure === 'invalid JSON') return new Response('sensitive-malformed-payload');
      if (continuationFailure === 'failed') return stream([
        { type: 'response.failed', response: { id: 'failed', status: 'failed' } },
      ]);
      const complete = { type: 'response.completed', response: { id: 'recovered', status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recovered' }] },
      ] } };
      if (continuationFailure === 'stalled browser') return stream([
        ...Array.from({ length: 24 }, () => ({ type: 'response.output_text.delta', delta: 'Partial' })), complete,
      ]);
      if (continuationFailure === 'disconnected browser') {
        const encoder = new TextEncoder();
        const frame = event => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(frame({ type: 'response.output_text.delta', delta: 'Partial' }));
            await finishDisconnected.promise;
            controller.enqueue(frame(complete));
            controller.close();
          },
        }), { headers: { 'content-type': eventStreamType } });
      }
      return stream([{ type: 'response.output_text.delta', delta: 'Partial' }]);
    }
    assert.deepEqual(body, {
      input: [
        { type: 'mcp_approval_response', approval_request_id: 'approval-1', approve: true },
        { type: 'mcp_approval_response', approval_request_id: 'approval-2', approve: false },
      ],
      previous_response_id: 'pending-response', agent_session_id: 'approval-session', stream: true, store: true,
    });
    if (++submissions === 1) {
      return Response.json({ error: { code: 'invalid_type' } }, { status: 400 });
    }
    started.resolve();
    await continuation.promise;
    return stream([
      { type: 'response.output_text.delta', delta: 'Resumed' },
      { type: 'response.completed', response: { id: 'resumed-response', status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Resumed' }] },
      ] } },
    ]);
  });
  const logger = recordingLogger();
  const browser = start(mock.fetcher, undefined, entra.clientId, undefined, undefined, logger);
  const request = browser();
  await request('/api/state');
  const agent = await addAgent(request, responsesRegistration('approval-agent'));
  const agentId = agent.id;
  await signIn(request, mock, agentId);
  await request('/api/debug', { agentId, enabled: true });
  const chatInput = { agentId, message: 'Use both tools' };
  const getApproval = async () => (await request('/api/state')).data.agents.find(item => item.id === agentId).approval;
  const readEvents = async response => {
    const events = [];
    for await (const data of readEventData(response.body)) events.push(JSON.parse(data));
    return events;
  };
  const initial = await request('/api/chat', chatInput, origin, eventStreamType);
  const [{ result }] = await readEvents(initial.response);
  assert.equal(result.debugRuns[0].outcome, 'awaiting-approval');
  const firstRequest = { name: 'lookup', serverLabel: 'sample-mcp' };
  assert.equal(result.approval.status, 'pending');
  assert.deepEqual(result.approval.requests, [firstRequest, firstRequest]);
  assert.doesNotMatch(JSON.stringify(result), /raw-authorization|hidden-value|docs\//);
  assert.deepEqual(await getApproval(), result.approval);

  const decision = { agentId, approvalId: result.approval.id, decisions: [true, false] };
  const other = browser();
  await other('/api/state');
  await signIn(other, mock, agentId);
  assert.equal((await other('/api/approval', decision)).response.status, 409);
  assert.equal((await request('/api/chat', chatInput)).response.status, 409);
  assert.equal((await request('/api/approval', { ...decision, decisions: [true] })).response.status, 400);
  assert.equal((await request('/api/approval', { ...decision, decisions: [true, 'false'] })).response.status, 400);
  assert.equal(submissions, 0);

  const failed = await request('/api/approval', decision, origin, eventStreamType);
  assert.equal((await readEvents(failed.response)).at(-1).status, 400);
  const pendingAfterRejection = await getApproval();
  assert.equal(pendingAfterRejection.id, result.approval.id);
  assert.equal(pendingAfterRejection.status, 'pending');
  assert.match(pendingAfterRejection.failure, /request parameters.*decisions were not applied/i);

  const resumed = await request('/api/approval', decision, origin, eventStreamType);
  await started.promise;
  try {
    const submitting = await getApproval();
    assert.equal(submitting.status, 'submitting');
    assert.equal(submitting.failure, undefined);
    assert.equal((await request('/api/approval', decision)).response.status, 409);
  } finally {
    continuation.resolve();
  }
  const [delta, final] = await readEvents(resumed.response);
  assert.equal(delta.delta, 'Resumed');
  assert.equal(final.status, 200);
  assert.equal(final.result.approval, null);
  assert.deepEqual(final.result.messages.map(message => message.role), ['user', 'assistant', 'assistant']);
  assert.equal(final.result.messages.at(-1).text, 'Resumed');
  assert.equal(await getApproval(), null);
  assert.equal((await request('/api/approval', decision)).response.status, 409);
  assert.equal(submissions, 2);

  for (const failure of ['interrupted', 'failed', 'network', 'invalid JSON']) {
    continuationFailure = failure;
    const pendingAgain = await request('/api/chat', chatInput);
    assert.deepEqual(pendingAgain.data.approval.requests, [firstRequest]);
    const nextDecision = { ...decision, approvalId: pendingAgain.data.approval.id, decisions: [true] };
    const attempt = await request('/api/approval', nextDecision, origin, eventStreamType);
    assert.equal((await readEvents(attempt.response)).at(-1).status, 502);
    assert.equal((await getApproval()).status, 'uncertain');
    assert.equal((await request('/api/approval', nextDecision)).response.status, 409);
    assert.equal((await request('/api/chat', chatInput)).response.status, 409);
    await request('/api/reset', { agentId });
    assert.equal(await getApproval(), null);
    assert.equal((await request('/api/approval', nextDecision)).response.status, 409);
  }
  assert.equal(logger.entries.error.length, 2);
  assert.match(logger.entries.error[0], /Caused by: TypeError: Failed to fetch \(Bearer \[redacted\]\)/);
  assert.match(logger.entries.error[1], /Caused by: SyntaxError: The response was not valid JSON/);
  assert.doesNotMatch(JSON.stringify(logger.entries), /token-api:|sensitive-malformed-payload|Use both tools|docs\//);

  continuationFailure = 'stalled browser';
  const stalled = (await request('/api/chat', chatInput)).data.approval;
  const stalledDecision = { ...decision, approvalId: stalled.id, decisions: [true] };
  const stalledAttempt = await request('/api/approval', stalledDecision, origin, eventStreamType);
  // Leave the downstream stream unread while Foundry sends more deltas than the preview queue holds.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await getApproval(), null);
  const buffered = await readEvents(stalledAttempt.response);
  assert.equal(buffered.length, 9);
  assert.equal(buffered.at(-1).result.messages.at(-1).text, 'Recovered');

  continuationFailure = 'disconnected browser';
  const disconnected = (await request('/api/chat', chatInput)).data.approval;
  const attempt = await request('/api/approval', {
    ...decision, approvalId: disconnected.id, decisions: [true],
  }, origin, eventStreamType);
  const reader = readEventData(attempt.response.body);
  assert.equal(JSON.parse((await reader.next()).value).delta, 'Partial');
  assert.equal((await getApproval()).status, 'submitting');
  await reader.return();
  finishDisconnected.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const recovered = (await request('/api/state')).data.agents.find(item => item.id === agentId);
  assert.equal(recovered.approval, null);
  assert.equal(recovered.messages.at(-1).text, 'Recovered');
  continuationFailure = 'rejected after disconnect';
  const retry = (await request('/api/chat', chatInput)).data.approval;
  const rejectedAttempt = await request('/api/approval', {
    ...decision, approvalId: retry.id, decisions: [true],
  }, origin, eventStreamType);
  await rejectingStarted.promise;
  assert.equal((await getApproval()).status, 'submitting');
  await rejectedAttempt.response.body.cancel();
  finishRejecting.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const restored = await getApproval();
  assert.equal(restored.id, retry.id);
  assert.equal(restored.status, 'pending');
  assert.match(restored.failure, /decisions were not applied.*again to retry.*rejected-approval/i);
  assert.equal(singleSubmissions, 7);
});

test('MCP decisions work for arbitrary tool arguments without exposing them', async () => {
  const syntheticValues = [
    'docs/glpat-' + 'A'.repeat(20) + '.txt',
    'docs/npm_' + 'B'.repeat(36) + '.txt',
    'private file content with an arbitrary secret',
  ];
  const output = syntheticValues.map((value, index) => ({
    type: 'mcp_approval_request', id: 'custom-' + index, name: 'custom_write', server_label: 'sample-mcp',
    arguments: JSON.stringify({ custom: { value, index } }),
  }));
  const submissions = [];
  const mock = mockEntra((_url, options) => {
    const { input } = JSON.parse(options.body);
    if (typeof input === 'string') return Response.json({ id: 'custom-request', status: 'completed', output });
    submissions.push(input);
    return Response.json({ id: 'custom-decision', status: 'completed', output: [] });
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const { id: agentId } = await addAgent(request, responsesRegistration('custom-agent'));
  await signIn(request, mock, agentId);
  await request('/api/debug', { agentId, enabled: true });

  const { data } = await request('/api/chat', { agentId, message: 'Use the custom tool' });
  const state = (await request('/api/state')).data;
  const restored = state.agents.find(agent => agent.id === agentId).approval;
  assert.deepEqual(restored, data.approval);
  assert.deepEqual(restored.requests, output.map(() => ({ name: 'custom_write', serverLabel: 'sample-mcp' })));
  for (const value of syntheticValues) assert.equal(JSON.stringify({ data, state }).includes(value), false);

  const decisions = [true, false, true];
  const result = await request('/api/approval', { agentId, approvalId: restored.id, decisions });
  assert.equal(result.response.status, 200);
  assert.deepEqual(submissions, [output.map(({ id }, index) => ({
    type: 'mcp_approval_response', approval_request_id: id, approve: decisions[index],
  }))]);
});

test('MCP approval preserves confirmed HTTP rejections and blocks replay after ambiguous failures', async () => {
  const scenarios = [
    { status: 400, code: 'missing_required_parameter', outcome: 'pending', message: /rejected.*parameters/ },
    { status: 400, code: 'agent_version_failed', outcome: 'pending', message: /deployment failed/ },
    { status: 404, code: 'AgentEndpointNotFound', outcome: 'pending', message: /could not find the agent endpoint/ },
    { status: 400, code: 'content_filter', outcome: 'uncertain', message: /may already have run.*HTTP 400/ },
    { status: 404, code: 'not_found', outcome: 'uncertain', message: /may already have run.*HTTP 404/ },
    { status: 401, code: 'unauthorized', outcome: 'uncertain', message: /may already have run/ },
    { status: 403, code: 'forbidden', outcome: 'uncertain', message: /may already have run/ },
    { status: 429, code: 'rate_limit_exceeded', outcome: 'uncertain', message: /may already have run/ },
  ];
  let scenario;
  let submissions = 0;
  const mock = mockEntra((_url, options) => {
    if (!Array.isArray(JSON.parse(options.body).input)) {
      return Response.json({ id: 'before-approval', status: 'completed', output: [
        { type: 'mcp_approval_request', id: 'awaiting-review', name: 'lookup', server_label: 'example' },
      ] });
    }
    submissions++;
    if (!scenario) return Response.json({ id: 'after-approval', status: 'completed', output: [] });
    return Response.json({ error: { code: scenario.code, message: 'private upstream body' } }, {
      status: scenario.status, headers: { 'x-ms-request-id': 'approval-http-request' },
    });
  });
  const request = start(mock.fetcher, undefined, entra.clientId)();
  await request('/api/state');
  const { id: agentId } = await addAgent(request, responsesRegistration('approval-errors'));
  await signIn(request, mock, agentId);
  const approvalState = async () => (await request('/api/state')).data.agents[0].approval;
  for (const example of scenarios) {
    scenario = example;
    const { data } = await request('/api/chat', { agentId, message: 'Request a tool' });
    const original = { agentId, approvalId: data.approval.id, decisions: [true] };
    const { response, data: failure } = await request('/api/approval', original);
    assert.equal(response.status, example.outcome === 'pending' ? example.status : 502);
    assert.equal(failure.requestId, 'approval-http-request');
    assert.match(failure.error, example.message);
    const approval = await approvalState();
    assert.equal(approval.id, original.approvalId);
    assert.equal(approval.status, example.outcome);
    assert.match(approval.failure, example.message);
    assert.doesNotMatch(JSON.stringify({ failure, approval }), /private upstream body/);

    if (example.outcome === 'pending') {
      scenario = null;
      assert.equal((await request('/api/approval', original)).response.status, 200);
      assert.equal(await approvalState(), null);
    } else {
      const before = submissions;
      assert.equal((await request('/api/approval', original)).response.status, 409);
      assert.equal(submissions, before);
      await request('/api/reset', { agentId });
    }
  }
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

function responsesRegistration(name) {
  return {
    name,
    endpointUrl: `https://example.services.ai.azure.com/api/projects/project/agents/${name}/endpoint/protocols/openai/responses?api-version=v1`,
    scope: `api://${name}/access_agent`,
  };
}

async function addAgent(request, registration) {
  const { response, data } = await request('/api/agents', registration);
  assert.equal(response.status, 201);
  return data.agent;
}

test('debug captures safe metadata only when enabled and retains the latest 20 runs per agent and session', async () => {
  const registration = responsesRegistration('debug-agent');
  const secret = 'not-for-diagnostics';
  const mock = mockEntra(async (_url, options) => {
    const { input } = JSON.parse(options.body);
    if (input === 'private-prompt-failure') {
      return Response.json({ error: { code: 'BadRequest', message: 'private-error-body' } }, {
        status: 400, headers: { 'x-ms-request-id': secret },
      });
    }
    return Response.json({ id: 'resp_debug', status: 'completed', usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'private-reply' }] }],
    }, { headers: { 'x-ms-request-id': 'foundry-debug-id' } });
  });
  const browser = start(mock.fetcher, undefined, entra.clientId, undefined, secret);
  const request = browser();
  await request('/api/state');
  const agent = await addAgent(request, registration);
  const otherAgent = await addAgent(request, responsesRegistration('other-debug-agent'));
  const toggle = enabled => request('/api/debug', { agentId: agent.id, enabled });
  const send = (message, agentId = agent.id) => request('/api/chat', { agentId, message });
  assert.equal((await toggle(true)).response.status, 401);
  await signIn(request, mock, agent.id);
  assert.equal((await send('before opt-in')).data.debugRuns, undefined);
  assert.equal((await toggle(true)).data.debugEnabled, true);
  assert.equal((await send('other agent', otherAgent.id)).data.debugRuns, undefined);
  const { data } = await send('private-prompt-success');
  const run = data.debugRuns[0];
  assert.equal(run.outcome, 'succeeded');
  assert.equal(run.protocol, 'responses');
  assert.ok(run.durationMs >= 0);
  assert.deepEqual(run.steps.map(({ stage }) => stage), ['token-cache', 'foundry-request', 'response']);
  assert.equal(run.steps[1].requestId, 'foundry-debug-id');
  assert.equal(run.steps[1].httpStatus, 200);
  assert.equal(run.steps[2].responseId, 'resp_debug');
  assert.equal(run.steps[2].totalTokens, 8);
  const failure = await send('private-prompt-failure');
  assert.equal(failure.response.status, 400);
  assert.equal(failure.data.debugRuns[0].outcome, 'failed');
  assert.equal(failure.data.debugRuns[0].steps.at(-1).code, 'BadRequest');
  assert.doesNotMatch(JSON.stringify(failure.data.debugRuns), /private-|not-for-diagnostics|token-api:\/\//);
  for (let index = 0; index < 20; index += 1) await send('retention check');
  const stored = (await request('/api/state')).data.agents.find(item => item.id === agent.id).debugRuns;
  assert.equal(stored.length, 20);
  assert.ok(stored.every(item => item.id !== run.id));
  assert.equal((await request('/api/reset', { agentId: agent.id })).response.status, 200);
  assert.equal((await toggle(false)).data.debugRuns.length, 20);
  assert.equal((await send('recording disabled')).data.debugRuns, undefined);
  const otherSession = browser();
  assert.ok((await otherSession('/api/state')).data.agents.every(item => !item.debugEnabled && !item.debugRuns.length));
  assert.ok((await request('/api/logout', {})).data.agents.every(item => !item.debugEnabled && !item.debugRuns.length));
});

test('Responses tool calls appear in chat and debug without exposing arguments, output, or credentials', async () => {
  const registration = responsesRegistration('tool-agent');
  const secret = 'private-client-secret';
  const mock = mockEntra((_url, options) => {
    const { input } = JSON.parse(options.body);
    const accessToken = options.headers.authorization.slice('Bearer '.length);
    const output = [
      { type: 'web_search_call', id: 'ws_1', status: 'completed', action: {
        type: 'search', query: 'private-search-query', sources: [{ url: 'https://example.com/private-source' }],
      } },
      { type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['private-file-query'], results: [] },
      { type: 'code_interpreter_call', id: 'code_1', status: 'completed', code: 'private-code',
        outputs: [{ type: 'logs', logs: 'private-log' }] },
      { type: 'function_call', name: 'lookup', id: 'fc_1', call_id: 'call_1', status: 'completed', arguments: 'private-args' },
      { type: 'function_call_output', id: 'out_1', call_id: 'call_1', output: 'private-result' },
      { type: 'function_call', name: 'review', call_id: 'call_2', status: 'completed' },
      { type: 'mcp_call', name: secret, id: accessToken, server_label: 'sample-mcp',
        error: { code: 'Unavailable', message: 'private-tool-error' } },
      { type: 'mcp_approval_request', id: 'approval_1', name: 'write_file', arguments: 'private-approval' },
      { type: 'reasoning', summary: ['private-reasoning'] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Public reply' }] },
    ];
    if (input === 'tool only') {
      output.splice(-3, 1);
      output.pop();
    }
    return Response.json({ id: 'responses_tool_test', status: input === 'failed response' ? 'failed' : 'completed', output });
  });
  const request = start(mock.fetcher, undefined, entra.clientId, undefined, secret)();
  await request('/api/state');
  const agent = await addAgent(request, registration);
  await signIn(request, mock, agent.id);
  const send = message => request('/api/chat', { agentId: agent.id, message });
  const first = (await send('tool request')).data;
  assert.equal(first.debugRuns, undefined);
  assert.deepEqual(first.messages.at(-1).tools, [
    { type: 'web_search_call', status: 'completed', itemId: 'ws_1', action: 'search', sourceCount: 1, resultIncluded: true },
    { type: 'file_search_call', status: 'completed', itemId: 'fs_1', resultCount: 0, resultIncluded: true },
    { type: 'code_interpreter_call', status: 'completed', itemId: 'code_1', outputCount: 1, resultIncluded: true },
    { type: 'function_call', name: 'lookup', status: 'result-returned', callId: 'call_1', itemId: 'fc_1',
      resultItemId: 'out_1', reportedStatus: 'completed', resultIncluded: true },
    { type: 'function_call', name: 'review', status: 'requested', callId: 'call_2', reportedStatus: 'completed', resultIncluded: false },
    { type: 'mcp_call', status: 'failed', serverLabel: 'sample-mcp', errorCode: 'Unavailable', resultIncluded: false },
    { type: 'mcp_approval_request', name: 'write_file', status: 'approval-required', itemId: 'approval_1', resultIncluded: false },
  ]);
  assert.doesNotMatch(JSON.stringify(first), /private-|token-api:\/\//);
  await request('/api/reset', { agentId: agent.id });
  await request('/api/debug', { agentId: agent.id, enabled: true });
  const second = await send('tool only');
  assert.match(second.data.messages.at(-1).text, /tool activity without a text reply/);
  const details = second.data.debugRuns[0].steps.at(-1).tools;
  assert.deepEqual(details, second.data.messages.at(-1).tools);
  assert.doesNotMatch(JSON.stringify(second.data), /private-|token-api:\/\//);
  const failed = await send('failed response');
  assert.equal(failed.response.status, 502);
  assert.equal(failed.data.debugRuns[0].steps.at(-1).tools.length, 7);
});

test('Copilot harness returns an unsupported error without attempting conversation creation', async () => {
  const agent = normalizeAgent(responsesRegistration('copilot-agent'), 'test');
  for (const harness of ['github_copilot_preview', 'microsoft_copilot_preview']) {
    const calls = [];
    await assert.rejects(invokeAgent(agent, 'test-token', 'Hello', {}, async url => {
      calls.push(url);
      return Response.json({ error: { code: 'bad_request', message:
        "The 'conversation' parameter is required for prompt agents using the '" + harness + "' harness." } }, {
        status: 400, headers: { 'x-ms-request-id': 'copilot-request' },
      });
    }), { status: 400, requestId: 'copilot-request', message: /Copilot harness agents are unsupported/ });
    assert.deepEqual(calls, [agent.endpointUrl]);
  }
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

  const send = (agentId, message) => request('/api/chat', { agentId, message });
  const firstPrompt = (await send(prompt, 'First message')).data;
  assert.equal(firstPrompt.messages.at(-1).text, 'Please provide more information');
  assert.deepEqual(firstPrompt.debugRuns[0].steps.at(-1), {
    stage: 'response', outcome: 'succeeded', taskId: 'task-1', contextId: 'ctx-1', taskState: 'TASK_STATE_INPUT_REQUIRED',
  });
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

function recordingLogger() {
  const entries = { error: [], warn: [] };
  return { entries, error: message => entries.error.push(message), warn: message => entries.warn.push(message) };
}

test('unexpected Entra and Foundry failures are logged without response bodies and keep distinct messages', async () => {
  const registration = responsesRegistration('logged-agent');
  let entraDown = true;
  const mock = mockEntra(async () => new Response('gateway-body-text', { status: 200, headers: { 'content-type': 'application/json' } }), () => {
    if (entraDown) throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND login.microsoftonline.com') });
  });
  const logger = recordingLogger();
  const request = start(mock.fetcher, undefined, entra.clientId, undefined, 'client-secret-value', logger)();
  await request('/api/state');
  const agent = await addAgent(request, registration);
  await signIn(request, mock, agent.id);

  const entraFailure = await request('/api/chat', { agentId: agent.id, message: 'Hello' });
  assert.equal(entraFailure.response.status, 502);
  assert.match(entraFailure.data.error, /^Could not reach Microsoft Entra ID\./);
  assert.equal(logger.entries.error.length, 1);
  assert.match(logger.entries.error[0], /fetch failed[\s\S]*Caused by: Error: getaddrinfo ENOTFOUND/);

  entraDown = false;
  const foundryFailure = await request('/api/chat', { agentId: agent.id, message: 'Hello again' });
  assert.equal(foundryFailure.response.status, 502);
  assert.match(foundryFailure.data.error, /^Could not reach Foundry\./);
  assert.equal(logger.entries.error.length, 2);
  assert.match(logger.entries.error[1], /SyntaxError: The response was not valid JSON\./);
  for (const entry of logger.entries.error) {
    assert.doesNotMatch(entry, /gateway-body-text|client-secret-value|token-api:/);
  }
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
