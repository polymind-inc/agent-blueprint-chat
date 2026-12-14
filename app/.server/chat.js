import { randomBytes, randomUUID } from 'node:crypto';
import { sameAgentConnection } from '../agent-settings.js';
import { eventStreamType } from '../event-stream.js';
import { appName } from '../name.js';
import { safeIdentifier, startDebugRun } from './debug.js';
import { createEntraClient, normalizeClientId, normalizeTenantId } from './entra.js';
import { ApprovalRejection, invokeAgent, normalizeAgent } from './foundry.js';
import { logServerError, privateHeaders, readJson, RequestError } from './http.js';
import { loadAgentRegistry } from './registry.js';

const localOrigin = 'http://localhost:4317';
const cookieName = 'foundry_chat';
const sessionLifetime = 8 * 60 * 60_000;
const maxPendingAuthorizations = 16;

const randomId = () => randomBytes(32).toString('base64url');
const emptyThread = () => ({ messages: [] });
const turnIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionCookiePattern = new RegExp(`(?:^|; *)${cookieName}=([A-Za-z0-9_-]{43})(?:;|$)`);
const sessionCookie = req => sessionCookiePattern.exec(req.headers.get('cookie') ?? '')?.[1];

function approvalState(thread) {
  const approval = thread?.approval;
  if (!approval) return null;
  return {
    id: approval.id, status: approval.status, failure: approval.failure,
    requests: approval.requests.map(({ name, serverLabel }) => ({ name, serverLabel })),
  };
}

function agentState({ id, name, protocol, endpointUrl, scope }, thread, signedIn) {
  return { id, name, protocol, endpointUrl, scope, singleTurn: thread?.singleTurn ?? false,
    connected: signedIn, messages: thread?.messages ?? [], draft: thread?.draft,
    pendingTurnId: thread?.pendingTurnId,
    approval: approvalState(thread),
    debugEnabled: thread?.debugEnabled ?? false, debugRuns: thread?.debugRuns ?? [] };
}

function turnResult(thread, debugRuns) {
  const { messages, singleTurn } = thread;
  return { messages, singleTurn, approval: approvalState(thread), debugRuns };
}

function ensureThreadIdle(thread) {
  if (thread.busy) throw new RequestError(409, 'Try again after the current request finishes.');
}

const mutations = new Set(['agents', 'agents/update', 'agents/delete', 'login', 'logout', 'reset', 'chat', 'approval', 'debug']);

function finishConsent(pending, outcome, errorCode) {
  const diagnosticCode = Number.isInteger(errorCode) ? `AADSTS${errorCode}` : undefined;
  pending.debug?.step('consent', outcome, { code: diagnosticCode });
  pending.debug?.finish(outcome === 'succeeded' ? 'consent-completed' : 'failed');
}

async function waitFor(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  const abort = Promise.withResolvers();
  const onAbort = () => abort.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, abort.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function streamChat(request, headers, run, deciding) {
  const encoder = new TextEncoder();
  const disconnect = new AbortController();
  const signal = AbortSignal.any([request.signal, disconnect.signal]);
  let demand = Promise.withResolvers();
  async function produce(controller) {
    let previewDropped = false;
    const enqueue = event => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    const send = async (event, writeSignal = signal) => {
      await waitFor(demand.promise, writeSignal);
      writeSignal.throwIfAborted();
      demand = Promise.withResolvers();
      enqueue(event);
    };
    try {
      const response = await run(async (delta, output, content, upstreamSignal) => {
        const event = { type: 'text', delta, output, content };
        if (deciding) {
          // Keep reading Foundry even if the browser stalls. The final result contains the full reply.
          if (signal.aborted || previewDropped) return;
          previewDropped = controller.desiredSize <= 0 || delta.length > 8192;
          if (!previewDropped) enqueue(event);
          return;
        }
        try {
          await send(event, AbortSignal.any([signal, upstreamSignal]));
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }, signal);
      if (!signal.aborted) {
        const event = { type: 'result', ...response };
        if (deciding) enqueue(event);
        else await send(event);
      }
    } catch (error) {
      if (!signal.aborted) {
        controller.error(error);
        return;
      }
    }
    if (!disconnect.signal.aborted) controller.close();
  }
  const body = new ReadableStream({
    // Start production without delaying pull(), which supplies demand for each event.
    start(controller) { void produce(controller); },
    pull() { demand.resolve(); },
    cancel() { disconnect.abort(); },
  }, { highWaterMark: deciding ? 8 : 0 });
  const streamHeaders = new Headers(headers);
  streamHeaders.set('Content-Type', `${eventStreamType}; charset=utf-8`);
  streamHeaders.set('Cache-Control', 'no-store, no-transform');
  return new Response(body, { headers: streamHeaders });
}

export function createChatService({
  fetcher = fetch, registryPath, clientId: configuredClientId, tenantId: configuredTenantId,
  clientSecret, origin = localOrigin, logger = console, maxSessions = 1_000,
} = {}) {
  const sessions = new Map();
  const publicOrigin = new URL(origin);
  const hosted = publicOrigin.protocol === 'https:';
  const clientId = normalizeClientId(configuredClientId);
  const tenantId = normalizeTenantId(configuredTenantId);
  if (hosted && (!clientId || !tenantId || !clientSecret?.trim())) {
    throw new Error('Set ENTRA_CLIENT_ID, ENTRA_TENANT_ID and ENTRA_CLIENT_SECRET for HTTPS hosting.');
  }
  const entra = clientId && createEntraClient({ clientId, tenantId, clientSecret, redirectUri: `${origin}/auth/callback`, fetcher });
  const { agents, save } = loadAgentRegistry(registryPath, logger);

  function errorResult(error, secrets, debugRuns) {
    if (error instanceof RequestError) {
      if (error.cause) logServerError(logger, appName, error, secrets);
      const requestId = safeIdentifier(error.requestId, secrets);
      return { status: error.status, result: { error: error.message, requestId, debugRuns } };
    }
    if (error?.name === 'TimeoutError') {
      return { status: 504, result: { error: 'The agent did not respond in time.', debugRuns } };
    }
    // Network failures and unexpected exceptions both land here, so keep the cause in the server log.
    logServerError(logger, `${appName} request failed`, error, secrets);
    return { status: 502, result: { error: 'Could not reach Foundry. Check the connection settings and the server log.', debugRuns } };
  }

  function stateFor(session) {
    const registrationLocked = hosted && !session.identity;
    return {
      agents: registrationLocked ? [] : [...agents.values()].map(agent => agentState(agent, session.threads.get(agent.id), Boolean(session.identity))),
      registrationLocked,
      signInAvailable: Boolean(entra),
      account: session.identity ? { name: session.identity.name } : null,
    };
  }

  function setSessionCookie(headers, id) {
    const secure = hosted ? '; Secure' : '';
    headers.set('Set-Cookie', `${cookieName}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionLifetime / 1000}${secure}`);
  }

  function evictOldestSession() {
    // Map order is creation order. Prefer evicting a session that nobody has signed in to.
    let oldest;
    for (const [id, session] of sessions) {
      if (!session.identity) {
        sessions.delete(id);
        return;
      }
      oldest ??= id;
    }
    sessions.delete(oldest);
  }

  function createSession(headers) {
    while (sessions.size >= maxSessions) evictOldestSession();
    const id = randomId();
    const session = { expiresAt: Date.now() + sessionLifetime, threads: new Map(), pendingAuthorizations: new Map() };
    sessions.set(id, session);
    setSessionCookie(headers, id);
    return session;
  }

  function beginAuth(session, agentId, identity, scope, debug) {
    const { url, pending } = entra.start(agentId, identity, scope);
    const authorizations = session.pendingAuthorizations;
    const now = Date.now();
    for (const [state, authorization] of authorizations) {
      if (authorization.expiresAt <= now) {
        authorizations.delete(state);
        finishConsent(authorization, 'failed');
      }
    }
    if (authorizations.size >= maxPendingAuthorizations) {
      const [oldestState, oldest] = authorizations.entries().next().value;
      authorizations.delete(oldestState);
      finishConsent(oldest, 'failed');
    }
    authorizations.set(pending.state, { ...pending, debug });
    return url;
  }

  function setAccessToken(thread, token) {
    thread.accessToken = token.access_token;
    thread.tokenExpiresAt = Date.now() + Number(token.expires_in) * 1000;
  }

  function acquireAgentToken(session, agent, thread, debug, signal) {
    const hasFreshToken = () => thread.tokenExpiresAt > Date.now() + 30_000;
    const reuseToken = () => {
      debug?.step('token-cache', 'reused');
      return thread.accessToken;
    };
    signal?.throwIfAborted();
    if (hasFreshToken()) return reuseToken();
    // Serialize refresh-token rotation across different Agents in the same browser session.
    const transaction = (session.refreshQueue ?? Promise.resolve()).then(async () => {
      signal?.throwIfAborted();
      if (hasFreshToken()) return reuseToken();
      const startedAt = performance.now();
      let token;
      try {
        token = await entra.refresh(session.identity, session.refreshToken, agent.scope);
      } catch (error) {
        if (!signal?.aborted) debug?.step('token-refresh', 'failed', { startedAt });
        throw error;
      }
      if (!signal?.aborted) debug?.step('token-refresh', token ? 'succeeded' : 'interaction-required', { startedAt });
      if (!token) return null;
      if (typeof token.refresh_token === 'string' && token.refresh_token) session.refreshToken = token.refresh_token;
      setAccessToken(thread, token);
      return thread.accessToken;
    });
    session.refreshQueue = transaction.catch(() => {});
    return waitFor(transaction, signal);
  }

  function ensureAgentIdle(agentId) {
    for (const session of sessions.values()) {
      if (session.threads.get(agentId)?.busy) {
        throw new RequestError(409, 'Try again after the agent finishes its current request.');
      }
    }
  }

  function clearAgentConnections(agentId) {
    for (const session of sessions.values()) {
      session.threads.delete(agentId);
      for (const [state, pending] of session.pendingAuthorizations) {
        if (pending.agentScope && pending.agentId === agentId) session.pendingAuthorizations.delete(state);
      }
    }
  }

  async function handle(req, operation, headers) {
    const url = new URL(req.url);
    const host = req.headers.get('host') ?? url.host;
    if (host !== publicOrigin.host || url.origin !== origin || (req.method === 'POST' && req.headers.get('origin') !== origin)) {
      throw new RequestError(403, 'Open the app at its configured URL to perform this action.');
    }
    const json = (body, status = 200) => Response.json(body, { status, headers });
    const isCallback = req.method === 'GET' && operation === 'callback';
    const cookie = sessionCookie(req);
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(id);
    }
    let session = sessions.get(cookie);
    // Sliding expiration: extend an active session once half of its lifetime has passed,
    // so the cookie is not reissued on every request.
    const renewSession = session && session.expiresAt - now < sessionLifetime / 2;
    if (renewSession) {
      session.expiresAt = now + sessionLifetime;
      if (!isCallback) setSessionCookie(headers, cookie);
    }

    if (isCallback) {
      const redirect = location => {
        // An overlapping callback can rotate the session while this callback waits on Entra.
        if (renewSession && sessions.get(cookie) === session) setSessionCookie(headers, cookie);
        headers.set('Location', location);
        return new Response(null, { status: 303, headers });
      };
      const state = url.searchParams.get('state');
      const pending = session?.pendingAuthorizations.get(state);
      if (!pending) {
        return redirect('/?auth=state');
      }
      session.pendingAuthorizations.delete(state);
      const back = `/?agent=${encodeURIComponent(pending.agentId ?? '')}`;
      if (pending.expiresAt <= now) {
        finishConsent(pending, 'failed');
        return redirect(`${back}&auth=state`);
      }
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.has('error')) {
        finishConsent(pending, 'failed');
        return redirect(`${back}&auth=consent`);
      }
      const thread = pending.agentScope ? session.threads.get(pending.agentId) : null;
      if (thread?.busy) {
        finishConsent(pending, 'failed');
        return redirect(`${back}&auth=busy`);
      }
      if (thread) thread.busy = true;
      try {
        const { identity, token, errorCode } = await entra.redeem(code, pending);
        if (!identity || sessions.get(cookie) !== session) {
          finishConsent(pending, 'failed', errorCode);
          return redirect(`${back}&auth=token${Number.isInteger(errorCode) ? `&code=AADSTS${errorCode}` : ''}`);
        }
        if (pending.agentScope) {
          if (!thread || session.identity?.tenantId !== identity.tenantId || session.identity?.subject !== identity.subject) {
            finishConsent(pending, 'failed');
            return redirect(`${back}&auth=account`);
          }
          setAccessToken(thread, token);
        } else {
          const id = randomId();
          sessions.delete(cookie);
          sessions.set(id, session);
          session.expiresAt = Date.now() + sessionLifetime;
          session.identity = identity;
          session.pendingAuthorizations.clear();
          setSessionCookie(headers, id);
        }
        if (typeof token.refresh_token === 'string' && token.refresh_token) session.refreshToken = token.refresh_token;
        finishConsent(pending, 'succeeded');
        return redirect(back);
      } catch (error) {
        logServerError(logger, `${appName} could not complete Microsoft Entra sign-in`, error, [clientSecret, code, cookie]);
        finishConsent(pending, 'failed');
        return redirect(`${back}&auth=token`);
      } finally {
        if (thread) thread.busy = false;
      }
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && operation === 'state') {
      session ??= createSession(headers);
      return json(stateFor(session));
    }

    if (req.method !== 'POST' || !mutations.has(operation)) {
      throw new RequestError(404, 'Page not found.');
    }
    if (!session) throw new RequestError(401, 'Reload the page to continue.');

    const payload = await readJson(req);
    if (operation === 'login') {
      if (!entra) throw new RequestError(412, 'Set ENTRA_CLIENT_ID before starting the app to enable sign-in.');
      if (session.identity) throw new RequestError(409, 'You are already signed in.');
      const returnAgent = agents.has(payload.agentId) ? payload.agentId : undefined;
      return json({ authorizeUrl: beginAuth(session, returnAgent) });
    }
    if (operation === 'logout') {
      sessions.delete(cookie);
      session = createSession(headers);
      return json(stateFor(session));
    }

    if (hosted && !session.identity) throw new RequestError(401, `Sign in to ${appName}.`);

    if (operation.startsWith('agents')) {
      const creating = operation === 'agents';
      const id = creating ? `local-${randomUUID()}` : payload.agentId;
      const existing = agents.get(id);
      if (!creating && !existing) throw new RequestError(404, 'Agent not found.');
      if (operation === 'agents/delete') {
        ensureAgentIdle(id);
        const next = new Map(agents);
        next.delete(id);
        save(next);
        agents.delete(id);
        clearAgentConnections(id);
        return json(stateFor(session));
      }

      const agent = normalizeAgent(payload, id);
      const duplicate = [...agents.values()].find(other => other.id !== id && sameAgentConnection(other, agent));
      if (duplicate) throw new RequestError(409, `“${duplicate.name}” already uses these connection settings.`);
      const changed = existing && !sameAgentConnection(existing, agent);
      if (changed) ensureAgentIdle(id);
      save(new Map(agents).set(id, agent));
      agents.set(id, agent);
      if (changed) clearAgentConnections(id);
      return json({ agent: agentState(agent, session.threads.get(id), Boolean(session.identity)) }, creating ? 201 : 200);
    }

    const { agentId, message, turnId } = payload;
    const agent = agents.get(agentId);
    if (!agent) throw new RequestError(404, 'Agent not found.');
    const thread = session.threads.get(agentId) ?? emptyThread();
    if (operation !== 'chat') ensureThreadIdle(thread);

    if (operation === 'debug') {
      if (!session.identity) throw new RequestError(401, `Sign in to ${appName}.`);
      if (typeof payload.enabled !== 'boolean') throw new RequestError(400, 'Choose whether to record diagnostics.');
      thread.debugEnabled = payload.enabled;
      session.threads.set(agentId, thread);
      return json({ debugEnabled: thread.debugEnabled, debugRuns: thread.debugRuns ?? [] });
    }

    if (operation === 'reset') {
      thread.messages = [];
      delete thread.responseId;
      delete thread.agentSessionId;
      delete thread.contextId;
      delete thread.taskId;
      delete thread.draft;
      delete thread.approval;
      return json({ messages: thread.messages, approval: null });
    }

    if (!session.identity) {
      throw new RequestError(401, `Sign in to ${appName}.`);
    }
    const deciding = operation === 'approval';
    const approval = thread.approval;
    let input;
    if (deciding) {
      const { approvalId, decisions } = payload;
      if (agent.protocol !== 'responses' || !approval || approval.id !== approvalId) {
        throw new RequestError(409, 'This approval request is no longer pending.');
      }
      if (approval.status !== 'pending') {
        throw new RequestError(409, 'These tool decisions have already been submitted.');
      }
      const { requests } = approval;
      if (!Array.isArray(decisions) || decisions.length !== requests.length ||
          decisions.some(decision => typeof decision !== 'boolean')) {
        throw new RequestError(400, 'Approve or deny each requested tool call.');
      }
      input = requests.map(({ requestId }, index) => ({
        type: 'mcp_approval_response', approval_request_id: requestId, approve: decisions[index],
      }));
    } else {
      input = typeof message === 'string' ? message.trim() : '';
      if (!input || input.length > 4000) throw new RequestError(400, 'Enter a message between 1 and 4,000 characters.');
      if (turnId !== undefined) {
        if (typeof turnId !== 'string' || !turnIdPattern.test(turnId)) {
          throw new RequestError(400, 'The chat turn ID is invalid.');
        }
        const committed = thread.messages.find(item => item.turnId === turnId);
        if (committed) {
          if (committed.text !== input) throw new RequestError(409, 'This chat turn ID has already been used.');
          return json({ ...turnResult(thread, thread.debugRuns), pendingTurnId: thread.pendingTurnId, draft: thread.draft });
        }
      }
      ensureThreadIdle(thread);
      if (thread.approval) throw new RequestError(409, 'Resolve the pending tool approval before sending a message.');
    }
    session.threads.set(agentId, thread);
    thread.busy = true;
    const streaming = agent.protocol === 'responses' && req.headers.get('accept') === eventStreamType;
    if (deciding) {
      approval.status = 'submitting';
      delete approval.failure;
    } else {
      thread.pendingTurnId = turnId;
      if (turnId || streaming) thread.draft = input;
    }
    const privateValues = [clientSecret, cookie, session.refreshToken];
    const debug = startDebugRun(thread, agent.protocol, privateValues);
    const diagnostics = debug ? thread.debugRuns : undefined;
    async function run(onText, signal) {
      let approvalDispatched = false;
      try {
        const accessToken = await acquireAgentToken(session, agent, thread, debug, signal);
        signal?.throwIfAborted();
        if (sessions.get(cookie) !== session) throw new RequestError(401, 'Sign in again to continue.');
        if (!accessToken) {
          if (!deciding) thread.draft = input;
          debug?.step('consent', 'interaction-required');
          debug?.finish('awaiting-consent');
          const authorizeUrl = beginAuth(session, agent.id, session.identity, agent.scope, debug);
          return { status: 200, result: { authorizeUrl, debugRuns: diagnostics } };
        }
        privateValues.push(accessToken, session.refreshToken);
        // Finish an already submitted decision even if the browser closes the stream.
        approvalDispatched = deciding;
        const result = await invokeAgent(agent, accessToken, input, thread, fetcher,
          { debug, privateValues, onText, signal: deciding ? undefined : signal });
        if (!deciding) signal?.throwIfAborted();
        thread.responseId = result.responseId;
        thread.agentSessionId = result.agentSessionId;
        thread.contextId = result.contextId;
        thread.taskId = result.taskId;
        thread.singleTurn = result.singleTurn;
        thread.approval = result.approvals?.length ? { id: randomId(), status: 'pending', requests: result.approvals } : undefined;
        delete thread.draft;
        // A previous SSE result may still reference the old history while waiting for a reader.
        const reply = { role: 'assistant', text: result.text, tools: result.tools, consentLinks: result.consentLinks };
        const turn = deciding ? [reply] : [{ role: 'user', text: input, turnId }, reply];
        thread.messages = thread.messages.concat(turn).slice(-100);
        debug?.finish(thread.approval ? 'awaiting-approval' : result.consentLinks ? 'awaiting-consent' : 'succeeded');
        return { status: 200, result: turnResult(thread, diagnostics) };
      } catch (error) {
        if (error?.status === 401) {
          delete thread.accessToken;
          delete thread.tokenExpiresAt;
        }
        const timedOut = error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError';
        debug?.finish(timedOut ? 'timeout' : 'failed');
        if (signal?.aborted && !approvalDispatched) {
          if (deciding) approval.failure = 'The decisions were not submitted. Submit them again to retry.';
          return;
        }
        // An upstream failure can arrive after a tool has run. Only retry a known admission rejection.
        const rejected = error instanceof ApprovalRejection;
        if (approvalDispatched && !rejected) {
          approval.status = 'uncertain';
          const cause = error instanceof RequestError ? error.cause : error;
          const upstreamStatus = error instanceof RequestError && [400, 404].includes(error.status)
            ? ` Foundry returned HTTP ${error.status}.` : '';
          error = new RequestError(502, `Could not confirm the tool decisions. The tools may already have run.${upstreamStatus}`,
            error?.requestId, { cause });
        }
        const failure = errorResult(error, privateValues, diagnostics);
        if (approvalDispatched) {
          approval.failure = rejected ? `${error.message} The decisions were not applied. Submit them again to retry.` : error.message;
          if (failure.result.requestId) approval.failure += ` (${failure.result.requestId})`;
        }
        return failure;
      } finally {
        if (deciding && approval.status === 'submitting') approval.status = 'pending';
        delete thread.pendingTurnId;
        thread.busy = false;
      }
    }
    if (streaming) return streamChat(req, headers, run, deciding);
    const { result, status } = await run();
    return json(result, status);
  }

  return async (request, operation) => {
    const headers = privateHeaders();
    try {
      return await handle(request, operation, headers);
    } catch (error) {
      const { result, status } = errorResult(error, [clientSecret, sessionCookie(request)]);
      return Response.json(result, { status, headers });
    }
  };
}
