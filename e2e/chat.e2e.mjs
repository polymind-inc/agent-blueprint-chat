import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { chromium } from 'playwright';
import { eventStreamType } from '../app/event-stream.js';
import { responsesRegistration } from '../test/helpers/chat.mjs';
import { entra, mockEntra } from '../test/helpers/entra.mjs';
import { foundryResponse, frame } from '../test/helpers/foundry.mjs';

test('production chat with mocked Entra and Foundry', { timeout: 60000 }, async t => {
  const registry = await mkdtemp(join(tmpdir(), 'chat-e2e-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  const agents = ['Alpha', 'Beta'].map(name => ({ ...responsesRegistration(name), id: 'local-' + randomUUID() }));
  agents.push({
    ...responsesRegistration('a2a-agent'), id: 'local-' + randomUUID(), name: 'A2A agent', protocol: 'a2a',
    endpointUrl: 'https://example.services.ai.azure.com/api/projects/project/agents/a2a/endpoint/protocols/a2a',
  });
  await writeFile(join(registry, 'agents.registered.json'), JSON.stringify({ agents }));

  const app = express();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = server.address().port;
  const origin = `http://localhost:${port}`;
  Object.assign(process.env, {
    NODE_ENV: 'production', PORT: String(port), AGENT_REGISTRY_DIR: registry, CONTAINER_APP_NAME: '',
    ENTRA_CLIENT_ID: entra.clientId, ENTRA_TENANT_ID: '', ENTRA_CLIENT_SECRET: '',
  });

  // The built server captures fetch when its runtime module is initialized.
  const responses = [];
  const mock = mockEntra((_url, options) => {
    assert.ok(responses.length, 'Unexpected Foundry request');
    const next = responses.shift();
    return typeof next === 'function' ? next(JSON.parse(options.body)) : next;
  });
  t.mock.method(globalThis, 'fetch', mock.fetcher);
  const { createRequestHandler } = await import('@react-router/express');
  const build = await import('../build/server/index.js');
  app.use(express.static('build/client', { index: false }));
  app.use(createRequestHandler({ build, mode: 'production' }));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  async function openChat(subtest) {
    subtest.after(() => { responses.length = 0; });
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 800 } });
    subtest.after(() => context.close());
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const api = context.request;
    await api.get('/api/state');
    const login = await api.post('/api/login', { headers: { Origin: origin }, data: { agentId: agents[0].id } });
    const callback = await api.get(mock.callback((await login.json()).authorizeUrl), { maxRedirects: 0 });
    assert.equal(callback.status(), 303);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(callback.headers().location);
    const input = page.getByRole('textbox', { name: 'Message' });
    await input.waitFor();
    return { page, input };
  }

  await t.test('switching agents preserves independent drafts', async subtest => {
    const { page, input } = await openChat(subtest);
    await input.fill('Alpha draft');
    await page.getByRole('button', { name: /Beta.*Responses/ }).click();
    await page.getByRole('heading', { name: 'Beta' }).waitFor();
    assert.equal(await input.inputValue(), '');
    await input.fill('Beta draft');
    await page.getByRole('button', { name: /Alpha.*Responses/ }).click();
    await page.getByRole('heading', { name: 'Alpha' }).waitFor();
    assert.equal(await input.inputValue(), 'Alpha draft');
  });

  await t.test('streaming respects scroll position and restores interrupted drafts on reload', async subtest => {
    const { page, input } = await openChat(subtest);
    let upstream;
    responses.push(new Response(new ReadableStream({
      start(controller) {
        upstream = controller;
        controller.enqueue(frame({ type: 'response.output_text.delta', delta: 'Preview paragraph\n\n'.repeat(80) }));
      },
    }), { headers: { 'content-type': eventStreamType } }));
    await input.fill('Resume this');
    await input.press('Enter');
    await page.locator('article[aria-busy=true]').waitFor();
    assert.ok(await input.isDisabled());
    assert.equal(await input.inputValue(), '');
    const conversation = page.locator('.conversation');
    await conversation.evaluate(element => {
      if (element.scrollTop <= 0) throw new Error('Expected the preview to scroll');
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    upstream.enqueue(frame({ type: 'response.output_text.delta', delta: 'Next paragraph' }));
    await page.getByText('Next paragraph').waitFor();
    assert.equal(await conversation.evaluate(element => element.scrollTop), 0);
    upstream.close();
    await page.getByRole('alert').waitFor();
    assert.equal(await input.inputValue(), 'Resume this');
    await page.reload();
    assert.equal(await input.inputValue(), 'Resume this');
    assert.equal(await page.getByRole('article').count(), 0);

    await input.fill('');
    await page.getByRole('button', { name: /Beta.*Responses/ }).click();
    await page.getByRole('heading', { name: 'Beta' }).waitFor();
    await page.getByRole('button', { name: /Alpha.*Responses/ }).click();
    await page.getByRole('heading', { name: 'Alpha' }).waitFor();
    assert.equal(await input.inputValue(), '');
  });

  for (const failure of ['network', 'state unavailable', 'state recovers', 'state hangs', 408, 502, 504]) {
    await t.test(`a lost chat result does not replay the turn (${failure})`, async subtest => {
      const { page, input } = await openChat(subtest);
      responses.push(foundryResponse({ id: 'accepted', status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Original reply' }] },
      ] }, { stream: true }));
      const chatPath = '**/api/chat';
      const dropResult = async route => {
        const response = await route.fetch();
        assert.match(await response.text(), /Original reply/);
        if (typeof failure === 'number') {
          await route.fulfill({ status: failure, json: { error: 'Gateway lost the response' } });
        } else {
          await route.abort();
        }
      };
      await page.route(chatPath, dropResult);
      const statePath = '**/api/state';
      const stateUnavailable = failure === 'state unavailable' || failure === 'state recovers';
      if (stateUnavailable) await page.route(statePath, route => route.abort());
      if (failure === 'state hangs') await page.route(statePath, () => {});
      await input.fill('Submit once');
      await input.press('Enter');
      if (stateUnavailable || failure === 'state hangs') {
        await page.getByRole('alert').waitFor({ timeout: 8000 });
        assert.equal(await input.inputValue(), 'Submit once');
        await page.unroute(chatPath, dropResult);
        if (failure === 'state recovers') {
          await page.unroute(statePath);
        } else {
          // Exercise direct retry while state requests still fail or hang.
          await input.fill('Different turn');
          assert.ok(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled());
          await input.fill('Submit once');
          await input.press('Enter');
        }
      }
      await page.getByText('Original reply', { exact: true }).waitFor();
      assert.equal(await input.inputValue(), '');
      assert.equal(await page.getByText('Submit once', { exact: true }).count(), 1);
    });
  }

  for (const reload of [false, true]) {
    await t.test(`A2A reconnects to a pending turn without replaying it (reload: ${reload})`, async subtest => {
      const { page, input } = await openChat(subtest);
      await page.getByRole('button', { name: /^A2A agent/ }).click();
      await page.getByRole('heading', { name: 'A2A agent' }).waitFor();
      const started = Promise.withResolvers();
      const complete = Promise.withResolvers();
      responses.push(async body => {
        started.resolve();
        await complete.promise;
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {
          message: { role: 'ROLE_AGENT', parts: [{ text: 'Recovered A2A reply' }] },
        } });
      });
      let chatRequests = 0;
      await page.route('**/api/chat', async route => {
        chatRequests += 1;
        const upstream = route.fetch();
        await started.promise;
        await route.abort();
        await upstream;
      });
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
      try {
        await input.fill('One A2A turn');
        await input.press('Enter');
        await refreshed;
        if (reload) await page.reload();
        await page.getByText('The agent is responding…', { exact: true }).waitFor();
        assert.ok(await input.isDisabled());
      } finally {
        complete.resolve();
      }
      await page.getByText('Recovered A2A reply', { exact: true }).waitFor();
      assert.equal(chatRequests, 1);
      assert.equal(await page.getByText('One A2A turn', { exact: true }).count(), 1);
      assert.equal(await input.inputValue(), '');
    });
  }

  await t.test('approval decisions match tool order and cannot be repeated after reload', async subtest => {
    const { page, input } = await openChat(subtest);
    const first = { type: 'mcp_approval_request', name: 'lookup', id: 'first' };
    const second = { ...first, id: 'second' };
    const submitted = Promise.withResolvers();
    const continuation = Promise.withResolvers();
    responses.push(foundryResponse({ id: 'pending', status: 'incomplete', output: [second] }, {
      stream: true, events: [{ type: 'response.output_item.done', output_index: 0, item: first }],
    }), body => {
      submitted.resolve(body.input);
      return continuation.promise;
    });
    await input.fill('Use tools');
    await input.press('Enter');
    const submit = page.getByRole('button', { name: 'Submit decisions' });
    await submit.waitFor();
    await page.reload();
    await page.getByText('Tool activity (2)').click();
    assert.deepEqual(await page.locator('.tool-calls dt:text-is("Item ID") + dd').allTextContents(), ['first', 'second']);
    await page.getByRole('radio', { name: 'Approve' }).first().check();
    assert.ok(await submit.isDisabled());
    await page.getByRole('radio', { name: 'Deny' }).last().check();
    await submit.click();
    try {
      assert.deepEqual(await submitted.promise, [
        { type: 'mcp_approval_response', approval_request_id: 'first', approve: true },
        { type: 'mcp_approval_response', approval_request_id: 'second', approve: false },
      ]);
      await page.reload();
      assert.ok(await submit.isDisabled());
    } finally {
      continuation.resolve(Response.json({ error: { code: 'invalid_type' } }, { status: 400 }));
    }
    await page.getByText(/tools may already have run/i).waitFor();
    assert.equal(await submit.count(), 0);
    assert.ok(await input.isDisabled());
  });

  await t.test('failed approval refreshes keep each agent disabled until state recovers', async subtest => {
    const { page, input } = await openChat(subtest);
    await page.route('**/api/approval', route => route.abort());
    await page.route('**/api/state', route => route.abort());
    const submit = page.getByRole('button', { name: 'Submit decisions' });
    for (const name of ['Alpha', 'Beta']) {
      await page.getByRole('button', { name: new RegExp(name + '.*Responses') }).click();
      responses.push(Response.json({ id: name, status: 'incomplete', output: [
        { type: 'mcp_approval_request', id: name, name: 'lookup' },
      ] }));
      await input.fill('Use tool');
      await input.press('Enter');
      await page.getByRole('radio', { name: 'Approve' }).check();
      await submit.click();
      await page.getByText('The agent is responding…').waitFor();
    }
    await page.getByRole('button', { name: /Alpha.*Responses/ }).click();
    await page.getByRole('heading', { name: 'Alpha' }).waitFor();
    const approve = page.getByRole('radio', { name: 'Approve' });
    assert.ok(await approve.isDisabled());
    await page.unroute('**/api/state');
    await approve.check();
    assert.ok(await submit.isEnabled());
  });

  await t.test('consent links survive reload and stay out of copied diagnostics', async subtest => {
    const { page, input } = await openChat(subtest);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText(text) { window.copied = text; } } });
    });
    await page.getByRole('button', { name: 'Debug' }).click();
    await page.getByRole('checkbox').click();
    await page.getByText('Send a message to see its diagnostics.').waitFor();
    const url = 'https://consent.example.com/login?ticket=synthetic';
    responses.push(foundryResponse({ id: 'approval-needed', status: 'incomplete',
      output: [{ type: 'oauth_consent_request', consent_link: url }] }, { stream: true }));
    await input.fill('Private prompt');
    await input.press('Enter');
    const link = page.getByRole('link', { name: /Authorize access/ });
    assert.equal(await link.getAttribute('target'), '_blank');
    await page.getByRole('button', { name: 'Copy diagnostics' }).click();
    await page.getByText('Diagnostics copied.').waitFor();
    const copied = await page.evaluate(() => window.copied);
    assert.equal(JSON.parse(copied).outcome, 'awaiting-consent');
    assert.doesNotMatch(copied, /consent\.example\.com|Private prompt|token-api/);
    await page.reload();
    assert.equal(await link.getAttribute('href'), url);
    await page.context().route(url, route => route.fulfill({ contentType: 'text/html', body: '<p>Mock consent</p>' }));
    const popup = page.waitForEvent('popup');
    await link.click();
    const consent = await popup;
    await consent.getByText('Mock consent').waitFor();
    assert.equal(await consent.evaluate(() => window.opener), null);
    await consent.close();
    await page.getByRole('button', { name: 'New chat' }).click();
    await link.waitFor({ state: 'detached' });
  });
});
