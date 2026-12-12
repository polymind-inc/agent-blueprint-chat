import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventStreamType, readEventData } from '../app/event-stream.js';
import { addAgent, origin, responsesChat, responsesRegistration, start } from './helpers/chat.mjs';
import { entra, mockEntra, signIn } from './helpers/entra.mjs';
import { foundryResponse } from './helpers/foundry.mjs';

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

for (const stream of [false, true]) {
  test(`Consent preserves literal percent signs beside nested URLs over ${stream ? 'SSE' : 'JSON'}`, async () => {
    const link = 'https://consent.example.com/?ticket=100%25&redirect=https%253A%252F%252Ftool.example';
    const { send } = await responsesChat(stream, () => foundryResponse({
      id: 'consent', status: 'completed', output: [{ type: 'oauth_consent_request', consent_link: link }],
    }, { stream }));
    const { status, result } = await send('consent');
    assert.equal(status, 200);
    assert.deepEqual(result.messages.at(-1).consentLinks, [link]);
  });

  test(`Invalid consent cannot advance a conversation over ${stream ? 'SSE' : 'JSON'}`, async () => {
    const calls = [];
    const { send, state: getState, logger } = await responsesChat(stream, (body, options) => {
      calls.push(body);
      const secret = options.headers.authorization.slice(7);
      const links = {
        insecure: 'http://consent.example.com',
        encoded: 'https://consent.example.com/?value=' + encodeURIComponent(secret),
        nested: 'https://consent.example.com/' + encodeURIComponent(encodeURIComponent(secret)),
        malformed: 'https://consent.example.com/?ticket=%FF',
        bare: 'https://consent.example.com/?ticket=%',
        short: 'https://consent.example.com/?ticket=%2',
        nonhex: 'https://consent.example.com/?ticket=%GG',
        reasoning: 'http://consent.example.com',
        mcp_list_tools: 'http://consent.example.com',
        deep: 'https://consent.example.com/?ticket=%2525252B',
      };
      const link = links[body.input];
      const item = { type: 'oauth_consent_request', consent_link: link };
      const events = link && stream ? [{ type: 'response.output_item.done', output_index: 0, item }] : [];
      const output = link && !stream ? [item] : [];
      if (['reasoning', 'mcp_list_tools'].includes(body.input)) output.push({ type: body.input });
      return foundryResponse({ id: body.input, status: 'completed', output },
        { stream, events, sessionId: link ? 'discard' : 'keep' });
    });
    const first = await send('initial');
    assert.equal(first.status, 200);
    const rejected = ['encoded', 'nested', 'insecure', 'malformed', 'deep', 'bare', 'short', 'nonhex', 'reasoning', 'mcp_list_tools'];
    for (const message of rejected) {
      const failed = await send(message);
      assert.equal(failed.status, 502);
      const state = await getState();
      assert.deepEqual(state.messages, first.result.messages);
      assert.equal(state.debugRuns[0].outcome, 'failed');
      if (stream) assert.equal(state.draft, message);
      assert.doesNotMatch(JSON.stringify([failed, state, logger.entries]), /consent\.example\.com|token-api/);
    }
    assert.equal((await send('retry')).status, 200);
    assert.equal(calls.length, rejected.length + 2);
    for (const call of calls.slice(1)) {
      assert.equal(call.previous_response_id, 'initial');
      assert.equal(call.agent_session_id, 'keep');
    }
  });
}
