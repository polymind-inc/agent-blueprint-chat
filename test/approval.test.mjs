import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invokeAgent } from '../app/.server/foundry.js';
import { eventStreamType, readEventData } from '../app/event-stream.js';
import { addAgent, origin, recordingLogger, responsesRegistration, start } from './helpers/chat.mjs';
import { entra, mockEntra, signIn } from './helpers/entra.mjs';

test('Responses MCP approvals merge stream-only calls without reordering final calls', async () => {
  const requests = Object.fromEntries(['A', 'B', 'C', 'D', 'E'].map(id => [id, {
    type: 'mcp_approval_request', id, name: 'lookup', server_label: 'sample-mcp',
  }]));
  requests.search = { type: 'file_search_call', id: 'search' };
  const cases = [
    { final: ['search', 'B'], streamed: [['A', 1], ['B', 2]], expected: ['search', 'A', 'B'] },
    { final: ['A', 'B'], streamed: [['C', 0]], expected: ['C', 'A', 'B'] },
    { final: ['A', 'B'], streamed: [['D', 1], ['C', 0]], expected: ['C', 'D', 'A', 'B'] },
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
    assert.deepEqual(result.approvals.map(approval => approval.requestId), expected.filter(id => id !== 'search'));
    assert.deepEqual(result.tools.map(tool => tool.itemId), expected);
  }
});

test('approval decisions include calls beyond the tool activity display limit', async () => {
  const output = Array.from({ length: 41 }, (_, index) => ({
    type: 'mcp_approval_request', id: String(index), name: 'lookup', server_label: 'private-token',
  }));
  const result = await invokeAgent({ protocol: 'responses' }, 'private-token', 'hello', {},
    async () => Response.json({ id: 'pending', status: 'incomplete', output }));
  assert.equal(result.tools.length, 40);
  assert.equal(result.approvals.length, 41);
  assert.deepEqual(result.approvals.at(-1), { requestId: '40', name: 'lookup', serverLabel: undefined });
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
      return Response.json({ error: { code: 'agent_version_failed' } }, { status: 400 });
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
  assert.match(pendingAfterRejection.failure, /deployment failed.*decisions were not applied/i);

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
    ...['missing_required_parameter', 'unknown_parameter', 'unsupported_parameter', 'invalid_type'].map(code => ({
      status: 400, code, outcome: 'uncertain', message: /may already have run.*HTTP 400/,
    })),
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
