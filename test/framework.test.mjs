import assert from 'node:assert/strict';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createServer } from 'vite';

test('framework development serves server-rendered HTML, session cookies and resource routes', async t => {
  const registry = await mkdtemp(join(tmpdir(), 'chat-framework-'));
  t.after(() => rmdir(registry));
  Object.assign(process.env, {
    AGENT_REGISTRY_DIR: registry, CONTAINER_APP_NAME: '', PORT: '4317',
    ENTRA_CLIENT_ID: '', ENTRA_TENANT_ID: '', ENTRA_CLIENT_SECRET: '',
  });
  const vite = await createServer({ server: { host: '127.0.0.1', port: 0 } });
  t.after(() => vite.close());
  await vite.listen();
  const headers = { Host: `localhost:${process.env.PORT ?? 4317}` };

  function request(path, body, host = headers.Host) {
    return new Promise((resolve, reject) => {
      const payload = body && JSON.stringify(body);
      const options = { hostname: '127.0.0.1', port: vite.httpServer.address().port, path, headers: { ...headers, Host: host } };
      if (payload) {
        options.method = 'POST';
        Object.assign(options.headers, { Origin: `http://${host}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      }
      const request = httpRequest(options, async response => {
        const chunks = [];
        try {
          for await (const chunk of response) chunks.push(chunk);
          resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') });
        } catch (error) { reject(error); }
      });
      request.on('error', reject);
      request.setTimeout(5_000, () => request.destroy(new Error(`Request timed out: ${path}`)));
      request.end(payload);
    });
  }

  const page = await request('/');
  assert.equal(page.status, 200, page.body);
  assert.match(page.body, /<title>Agent Blueprint Chat<\/title>/);
  assert.match(page.body, /class="brand"[^>]*>[^\n]*<span>Agent Blueprint Chat<\/span>/);
  assert.match(page.body, /<h2>[^<]+<\/h2>/);
  assert.match(page.headers['set-cookie'][0], /HttpOnly; SameSite=Lax/);
  const nonce = /'nonce-([^']+)'/.exec(page.headers['content-security-policy'])[1];
  const inlineScripts = [...page.body.matchAll(/<script\b([^>]*)>([^<]+)<\/script>/g)];
  assert.ok(inlineScripts.length > 0);
  assert.ok(inlineScripts.every(match => match[1].includes(`nonce="${nonce}"`)));
  const stylesheet = page.body.match(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"\s]*\/styles\.css[^"\s]*)"/);
  assert.ok(stylesheet, 'The document must link directly to the application stylesheet.');
  headers.Accept = 'text/css,*/*;q=0.1';
  const css = await request(stylesheet[1].replaceAll('&amp;', '&'));
  delete headers.Accept;
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css\b/);
  assert.match(css.body, /\.sidebar\s*\{/);
  const canonical = await request('/?agent=example', undefined, headers.Host.replace('localhost', '127.0.0.1'));
  assert.equal(canonical.status, 302);
  assert.equal(canonical.headers.location, `http://${headers.Host}/?agent=example`);
  headers.Cookie = page.headers['set-cookie'][0].split(';')[0];

  const state = await request('/api/state');
  assert.equal(state.status, 200);
  assert.deepEqual(JSON.parse(state.body).agents, []);
  assert.equal(state.headers['set-cookie'], undefined);
  const callback = await request('/auth/callback?state=invalid');
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.location, '/?auth=state');
  const secretError = await request('/?auth=token&code=AADSTS7000218');
  assert.match(secretError.body, /Microsoft Entra expects a client secret/);
  const invalidAgent = await request('/api/agents', { endpointUrl: 'not a URL' });
  assert.equal(invalidAgent.status, 400);
  assert.match(JSON.parse(invalidAgent.body).error, /Responses API endpoint URL/);
  const missingAgent = await request('/api/agents/update', { agentId: 'missing' });
  assert.equal(missingAgent.status, 404);
  assert.equal(JSON.parse(missingAgent.body).error, 'Agent not found.');
  assert.equal((await request('/app/.server/runtime.js')).status, 403);
  assert.equal((await request('/.env.example')).status, 403);
  assert.ok([403, 404].includes((await request('/agents.registered.json')).status));
});

test('server-rendered Markdown tables keep column alignment without inline styles', async t => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  t.after(() => vite.close());
  const [{ AgentReply }, { createElement }, { renderToString }] = await Promise.all([
    vite.ssrLoadModule('/app/components/AgentReply.jsx'), import('react'), import('react-dom/server'),
  ]);
  const text = ['| L | C | R | N |', '| :- | :-: | -: | - |', '| 1 | 2 | 3 | 4 |'].join('\n');
  const html = renderToString(createElement(AgentReply, { text }));
  assert.doesNotMatch(html, /style=/);
  for (const align of ['left', 'center', 'right']) {
    assert.equal(html.match(new RegExp(`class="align-${align}"`, 'g'))?.length, 2, html);
  }
  assert.match(html, /<td>4<\/td>/);
});

test('server-rendered chat displays OAuth consent links with separate-tab navigation', async t => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  t.after(() => vite.close());
  const [{ Conversation }, { createElement }, { renderToString }] = await Promise.all([
    vite.ssrLoadModule('/app/components/Conversation.jsx'), import('react'), import('react-dom/server'),
  ]);
  const html = renderToString(createElement(Conversation, {
    messages: [{
      role: 'assistant', text: '', consentLinks: ['https://consent.example.com/login?ticket=test&source=tool'],
    }],
  }));
  assert.match(html, /href="https:\/\/consent\.example\.com\/login\?ticket=test&amp;source=tool" target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /Authorize access/);
  assert.match(html, /resend your message/);
});

test('server-rendered chat displays one undecided choice per pending approval', async t => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  t.after(() => vite.close());
  const [{ Conversation }, { createElement }, { renderToString }] = await Promise.all([
    vite.ssrLoadModule('/app/components/Conversation.jsx'), import('react'), import('react-dom/server'),
  ]);
  const messages = [{ role: 'user', text: 'Use both tools' }, { role: 'assistant', text: '' }];
  const tool = { name: 'lookup', serverLabel: 'sample-mcp' };
  const requests = [tool, tool];
  const agent = { approval: { id: 'pending', status: 'pending', requests } };
  const html = renderToString(createElement(Conversation, { agent, messages }));
  assert.match(html, /Tool approval required/);
  assert.match(html, /<legend>Call 1 .*lookup.*sample-mcp<\/legend>/);
  assert.match(html, /<legend>Call 2 .*lookup.*sample-mcp<\/legend>/);
  assert.match(html, /Approving allows the tool to run/);
  assert.match(html, /Check action details in your MCP environment/);
  assert.equal(html.match(/type="radio"/g)?.length, 4);
  assert.doesNotMatch(html, /checked=/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Submit decisions<\/button>/);
  assert.doesNotMatch(html, /<input[^>]*disabled=/);
  agent.approval.status = 'submitting';
  const submitting = renderToString(createElement(Conversation, { agent, messages, reconcilingApproval: true }));
  assert.equal(submitting.match(/<fieldset disabled=""/g)?.length, 2);
  assert.match(submitting, /The agent is responding/);
  agent.approval.status = 'pending';
  agent.approval.failure = 'The decisions were not applied. Submit them again to retry.';
  const retry = renderToString(createElement(Conversation, { agent, messages }));
  assert.match(retry, /role="alert">The decisions were not applied. Submit them again to retry./);
  assert.doesNotMatch(retry, /<fieldset disabled=/);
  agent.approval.status = 'uncertain';
  agent.approval.failure = 'Could not confirm the tool decisions. The tools may already have run.';
  const uncertain = renderToString(createElement(Conversation, { agent, messages }));
  assert.match(uncertain, /The tools may already have run/);
  assert.doesNotMatch(uncertain, /type="radio"/);
  assert.doesNotMatch(renderToString(createElement(Conversation, { messages })), /Tool approval required/);
});
