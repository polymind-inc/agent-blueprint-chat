import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invokeAgent, normalizeAgent } from '../app/.server/foundry.js';
import { addAgent, recordingLogger, responsesRegistration, start } from './helpers/chat.mjs';
import { entra, mockEntra, signIn } from './helpers/entra.mjs';

test('mock Entra handles discovery and token requests only on its own origin', async () => {
  const mock = mockEntra(() => new Response(null, { status: 404 }));
  for (const path of ['/organizations/discovery/v2.0/keys', '/organizations/oauth2/v2.0/token']) {
    const response = await mock.fetcher('https://login.microsoftonline.com.example.test' + path);
    assert.equal(response.status, 404);
  }
});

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
  assert.equal(failure.data.requestId, undefined);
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
