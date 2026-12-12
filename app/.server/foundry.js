import { randomUUID } from 'node:crypto';

import { eventStreamType, isEventStream, readEventData } from '../event-stream.js';
import { appName } from '../name.js';
import { RequestError } from './http.js';
import { collectResponseTools } from './response-tools.js';

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const clean = value => typeof value === 'string' ? value.trim() : '';
const endpointPaths = {
  responses: /^\/api\/projects\/[^/]+\/agents\/([^/]+)\/endpoint\/protocols\/openai\/responses$/,
  a2a: /^\/api\/projects\/[^/]+\/agents\/([^/]+)\/endpoint\/protocols\/a2a(?:\/agentCard\/v1\.0)?\/?$/,
};
const copilotConversationRequired = /['"]conversation['"] parameter is required for prompt agents using the ['"](?:github|microsoft)_copilot_preview['"] harness/i;

export function isFoundryResourceScope(value) {
  const scope = URL.parse(clean(value));
  return scope?.protocol === 'https:' && scope.hostname === 'ai.azure.com';
}

export function normalizeAgent(input, id) {
  const protocol = input.protocol ?? 'responses';
  if (typeof protocol !== 'string' || !Object.hasOwn(endpointPaths, protocol)) {
    throw new RequestError(400, 'Select a supported protocol.');
  }
  const address = clean(input.endpointUrl ?? input.responsesUrl);
  const url = URL.canParse(address) ? new URL(address) : null;
  const endpoint = url && endpointPaths[protocol].exec(url.pathname);
  const versionQuery = protocol === 'a2a' ? '?a2a-version=1.0' : '?api-version=v1';
  if (!endpoint || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !/^[a-z0-9-]+\.services\.ai\.azure\.com$/.test(url.hostname) ||
      (url.search && url.search !== versionQuery)) {
    const message = protocol === 'a2a'
      ? 'Enter a Foundry A2A v1.0 endpoint URL or a v1.0 Agent Card URL.'
      : 'Enter a Foundry agent Responses API endpoint URL. The supported API version is v1.';
    throw new RequestError(400, message);
  }
  if (protocol === 'a2a') {
    url.pathname = url.pathname.replace(/(?:\/agentCard\/v1\.0)?\/?$/, '');
    url.search = '';
  } else {
    url.search = versionQuery;
  }

  const permission = clean(input.scope);
  const scope = guid.test(permission) ? `api://${permission.toLowerCase()}/access_agent` : permission;
  if (!/^(api|https):\/\/[^\s?#]+\/[^\s/?#]+$/.test(scope) || scope.endsWith('/.default') || isFoundryResourceScope(scope)) {
    throw new RequestError(400, 'Enter a fully qualified Agent Blueprint delegated scope.');
  }

  const name = clean(input.name) || endpoint[1];
  if (name.length > 120) {
    throw new RequestError(400, 'Use no more than 120 characters for the display name.');
  }
  return { id, name, protocol, endpointUrl: url.href, scope };
}

async function fetchFoundry(fetcher, url, options, stage, debug) {
  const startedAt = performance.now();
  try {
    const response = await fetcher(url, options);
    const requestId = response.headers.get('x-ms-request-id') ?? response.headers.get('apim-request-id') ?? undefined;
    debug?.step(stage, response.ok ? 'succeeded' : 'failed', { startedAt, httpStatus: response.status, requestId });
    return { response, requestId };
  } catch (error) {
    debug?.step(stage, error?.name === 'TimeoutError' ? 'timeout' : 'failed', { startedAt });
    throw error;
  }
}

async function getA2aAgentCardStatus(endpointUrl, authorization, fetcher, debug) {
  const url = new URL(endpointUrl);
  url.pathname += '/agentCard/v1.0';
  try {
    const { response } = await fetchFoundry(fetcher, url.href, {
      method: 'GET', headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(3_000),
    }, 'agent-card', debug);
    await response.body?.cancel();
    return response.status;
  } catch {
    // A failed diagnostic must preserve the original SendMessage error.
  }
}

function a2aDeniedMessage(cardStatus, authorizationHint) {
  const prefix = 'A2A SendMessage returned HTTP 403.';
  if (cardStatus >= 200 && cardStatus < 300) {
    return `${prefix} The same token can read the v1.0 Agent Card. Use the request ID to investigate SendMessage in Foundry.`;
  }
  if (cardStatus === 401 || cardStatus === 403) {
    return `${prefix} The same token was also denied access to the v1.0 Agent Card (HTTP ${cardStatus}). ${authorizationHint}`;
  }
  if (cardStatus === 404) {
    return `${prefix} The v1.0 Agent Card returned HTTP 404. Check whether incoming A2A and its Agent Card are enabled.`;
  }
  return `${prefix} The v1.0 Agent Card check was inconclusive. ${authorizationHint}`;
}

async function readErrorResponse(response) {
  const text = await response.text().catch(() => '');
  try {
    return { result: JSON.parse(text) };
  } catch {
    const contentType = response.headers.get('content-type')?.split(';', 1)[0];
    return { plainText: contentType === 'text/plain' ? text : '' };
  }
}

function upstreamErrorDetail(result, plainText, accessToken) {
  const error = result?.error;
  const rawCode = error?.code ?? result?.code;
  const code = typeof rawCode === 'string' && /^[A-Za-z][\w.-]{0,79}$/.test(rawCode) ? rawCode : '';
  const detail = [result?.detail, error?.message, result?.message, result?.title, plainText]
    .find(value => typeof value === 'string' && value.trim());
  const safeDetail = detail?.replaceAll(accessToken, '[redacted]').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 360);
  return [code && `(${code.replaceAll(accessToken, '[redacted]')})`, safeDetail].filter(Boolean).join(' ');
}

export class ApprovalRejection extends RequestError {}

function approvalHttpError(status, result, requestId) {
  const code = result?.error?.code ?? result?.code;
  // Generic validation errors can come from a hosted agent after a tool ran.
  if (status === 400 && code === 'agent_version_failed') {
    return new ApprovalRejection(400, 'Foundry cannot invoke this agent version because its deployment failed.', requestId);
  }
  if (status === 404 && typeof code === 'string' &&
      ['agentnotfound', 'agentendpointnotfound'].includes(code.toLowerCase().replaceAll('_', ''))) {
    return new ApprovalRejection(404, 'Foundry could not find the agent endpoint. Check the URL and enabled protocols.', requestId);
  }
  return new RequestError(status, `The Responses API returned HTTP ${status} for the approval request.`, requestId);
}

async function postToAgent(agent, accessToken, body, fetcher, debug, stage = 'foundry-request', { onText, signal } = {}) {
  const headers = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
  if (agent.protocol === 'a2a') headers['A2A-Version'] = '1.0';
  if (onText) headers.accept = eventStreamType;
  const timeout = AbortSignal.timeout(120_000);
  const upstreamSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const { response, requestId } = await fetchFoundry(fetcher, agent.endpointUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal: upstreamSignal,
  }, stage, debug);
  if (!response.ok) {
    if (body.input?.[0]?.type === 'mcp_approval_response' && [400, 404].includes(response.status)) {
      const { result } = await readErrorResponse(response);
      debug?.step('response', 'failed', { code: result?.error?.code ?? result?.code });
      throw approvalHttpError(response.status, result, requestId);
    }
    if (response.status === 400) {
      const { result, plainText } = await readErrorResponse(response);
      if (agent.protocol === 'a2a' && result?.jsonrpc === '2.0' && result.id === body.id && result.error) {
        return { result, requestId };
      }
      debug?.step('response', 'failed', { code: result?.error?.code ?? result?.code });
      const detail = upstreamErrorDetail(result, plainText, accessToken);
      if (agent.protocol === 'responses' && copilotConversationRequired.test(detail)) {
        throw new RequestError(400, `Copilot harness agents are unsupported in ${appName}. Choose an Agent Blueprint agent without the Copilot harness.`, requestId);
      }
      const operation = agent.protocol === 'a2a' ? 'A2A SendMessage' : 'Responses API';
      const hint = 'Check the agent endpoint settings and request parameters.';
      throw new RequestError(400, `${operation} returned HTTP 400. ${detail || hint}`, requestId);
    }
    if (!response.bodyUsed) await response.body?.cancel();
    const messages = {
      401: 'Foundry rejected the access token. Check the Agent Blueprint endpoint settings and delegated scope, then try again.',
      403: 'Access was denied. Check whether the client and user satisfy the Agent Blueprint validation rules.',
      404: 'The agent endpoint was not found. Check the URL and the protocols enabled for the agent.',
      429: 'Foundry’s rate limit was reached. Wait a moment before trying again.',
    };
    let message = messages[response.status] ?? 'The Foundry request failed.';
    if (agent.protocol === 'a2a' && response.status === 403) {
      const cardStatus = await getA2aAgentCardStatus(agent.endpointUrl, headers.authorization, fetcher, debug);
      message = a2aDeniedMessage(cardStatus, message);
    }
    throw new RequestError(response.status, message, requestId);
  }

  try {
    const { result, interactionItems } = onText && isEventStream(response)
      ? await readResponsesStream(response.body, onText, requestId, accessToken, upstreamSignal)
      : { result: await response.json() };
    const agentSessionId = response.headers.get('x-agent-session-id');
    return { result, requestId, interactionItems, agentSessionId };
  } catch (error) {
    debug?.step('response', error?.name === 'TimeoutError' ? 'timeout' : 'failed', {
      code: error instanceof RequestError ? error.code : error?.name === 'SyntaxError' ? 'InvalidJson' : undefined,
    });
    throw error;
  }
}

async function readResponsesStream(body, onText, requestId, accessToken, signal) {
  const interactionItems = new Map();
  for await (const data of readEventData(body)) {
    if (data === '[DONE]') break;
    const event = JSON.parse(data);
    if (event?.type === 'response.completed' || event?.type === 'response.failed' || event?.type === 'response.incomplete') {
      return { result: event.response, interactionItems: [...interactionItems.values()] };
    }
    if (event?.type === 'error') {
      const detail = upstreamErrorDetail(event, undefined, accessToken);
      const message = ['Responses API returned a stream error.', detail].filter(Boolean).join(' ');
      throw Object.assign(new RequestError(502, message, requestId), { code: event.error?.code ?? event.code });
    }
    if (event?.type === 'response.output_item.done' &&
        ['oauth_consent_request', 'mcp_approval_request'].includes(event.item?.type)) {
      const key = event.item.id ?? event.output_index;
      const outputIndex = Number.isInteger(event.output_index) && event.output_index >= 0
        ? event.output_index : interactionItems.get(key)?.outputIndex;
      interactionItems.set(key, { item: event.item, outputIndex });
    }
    if ((event?.type === 'response.output_text.delta' || event?.type === 'response.refusal.delta') &&
        typeof event.delta === 'string' && event.delta) {
      await onText(event.delta, Number.isInteger(event.output_index) ? event.output_index : 0,
        Number.isInteger(event.content_index) ? event.content_index : 0, signal);
    }
  }
  throw new RequestError(502, 'The agent did not complete its response.', requestId);
}

function safeConsentValue(link, privateValues) {
  // Inspect nested redirect parameters without rewriting the signed URL.
  // Only the original URL must escape every percent sign. %25 can decode to literal text.
  if (/%(?![0-9a-f]{2})/i.test(link)) return false;
  let value = link;
  for (let depth = 0; ; depth++) {
    if (privateValues.some(secret => secret && value.includes(secret))) return false;
    if (!/%[0-9a-f]{2}/i.test(value)) return true;
    if (depth === 3) return false;
    try {
      value = value.replace(/(?:%[0-9a-f]{2})+/gi, encoded => decodeURIComponent(encoded));
    } catch {
      return false;
    }
  }
}

function responseConsentLinks(items, privateValues) {
  const links = new Set();
  for (const item of items) {
    const link = item?.consent_link;
    if (typeof link !== 'string' || !/^https:\/\/[^/?#]/i.test(link) ||
        /[\s\u0000-\u001f\u007f\\]/.test(link) || !safeConsentValue(link, privateValues)) continue;
    const url = URL.parse(link);
    if (url?.hostname && !url.username && !url.password) links.add(link);
  }
  return [...links];
}

function isApprovalRequest(item) {
  return item?.type === 'mcp_approval_request' && typeof item.id === 'string' && item.id !== '';
}

function mergeApprovalOutput(output, streamedItems) {
  const final = [];
  const positions = new Map();
  for (const item of output) {
    if (isApprovalRequest(item)) {
      if (positions.has(item.id)) continue;
      positions.set(item.id, final.length);
    }
    final.push(item);
  }

  const streamed = streamedItems.filter(({ item }) => isApprovalRequest(item))
    .sort((a, b) => (a.outputIndex ?? Infinity) - (b.outputIndex ?? Infinity));
  const merged = [];
  let cursor = 0;
  let pending = [];
  // A shared ID bounds the insertion point even when the final output is compacted.
  function flush(end) {
    for (const { item, outputIndex } of pending) {
      while (cursor < end && merged.length < (outputIndex ?? Infinity)) merged.push(final[cursor++]);
      merged.push(item);
    }
    pending = [];
    while (cursor < end) merged.push(final[cursor++]);
  }

  for (const entry of streamed) {
    const position = positions.get(entry.item.id);
    if (position === undefined) pending.push(entry);
    else if (position >= cursor) {
      flush(position);
      merged.push(final[cursor++]);
    }
  }
  flush(final.length);
  return merged;
}

export async function invokeAgent(agent, accessToken, input, thread, fetcher = fetch,
  { debug, privateValues = [accessToken], onText, signal } = {}) {
  if (agent.protocol === 'a2a') return invokeA2A(agent, accessToken, input, thread, fetcher, debug);

  const body = { input, stream: Boolean(onText), store: true };
  if (thread.responseId) body.previous_response_id = thread.responseId;
  if (thread.agentSessionId) body.agent_session_id = thread.agentSessionId;
  const { result, requestId, interactionItems = [], agentSessionId } = await postToAgent(
    agent, accessToken, body, fetcher, debug, undefined, { onText, signal });
  const output = Array.isArray(result?.output) ? result.output : [];
  const hasResponseId = typeof result?.id === 'string' && Boolean(result.id);
  const completed = hasResponseId && result.status === 'completed';
  const hasInteractions = hasResponseId && (completed || result.status === 'incomplete');
  const finalItems = hasInteractions ? output : [];
  const streamedItems = hasInteractions ? interactionItems : [];
  const requests = [...finalItems, ...streamedItems.map(({ item }) => item)]
    .filter(item => item?.type === 'oauth_consent_request');
  const consentLinks = responseConsentLinks(requests, privateValues);
  const merged = mergeApprovalOutput(output, streamedItems);
  const approvals = (hasInteractions ? merged.filter(isApprovalRequest) : []).map(item => {
    const [{ name, serverLabel }] = collectResponseTools([item], privateValues);
    return { requestId: item.id, name, serverLabel };
  });
  const tools = collectResponseTools(merged, privateValues);
  const text = output
    .filter(item => item?.type === 'message' && item.role === 'assistant')
    .flatMap(item => item.content ?? [])
    .map(item => item.type === 'output_text' ? item.text : item.type === 'refusal' ? item.refusal : '')
    .filter(Boolean)
    .join('\n');
  const consentOnly = requests.length > 0 && !text.trim() && !tools.length;
  let outcome = completed && !consentOnly ? 'succeeded' : 'failed';
  if (consentLinks.length) outcome = 'awaiting-consent';
  if (approvals.length) outcome = 'awaiting-approval';
  debug?.step('response', outcome, {
    responseId: result?.id, responseStatus: result?.status, usage: result?.usage, code: result?.error?.code, tools,
  });
  if (outcome === 'failed') {
    throw new RequestError(502, 'The agent did not complete its response.', requestId);
  }
  const fallback = tools.length ? 'The agent returned tool activity without a text reply.' : 'The agent did not return any text.';
  return {
    text: text || (consentLinks.length || approvals.length ? '' : fallback),
    tools: tools.length ? tools : undefined,
    consentLinks: consentLinks.length ? consentLinks : undefined,
    approvals,
    responseId: result.id,
    agentSessionId: agentSessionId || result.agent_session_id || thread.agentSessionId,
  };
}

function textFromParts(parts) {
  return (parts ?? []).map(part => part.text).filter(value => typeof value === 'string' && value.trim()).join('\n');
}

async function invokeA2A(agent, accessToken, input, thread, fetcher, debug) {
  const message = { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: input }] };
  let singleTurn = thread.singleTurn ?? false;
  if (!singleTurn) {
    if (thread.contextId) message.contextId = thread.contextId;
    if (thread.taskId) message.taskId = thread.taskId;
  }
  async function send(stage) {
    const id = randomUUID();
    const { result: envelope, requestId } = await postToAgent(agent, accessToken, {
      jsonrpc: '2.0', id, method: 'SendMessage', params: { message },
    }, fetcher, debug, stage);
    if (envelope?.jsonrpc !== '2.0' || envelope.id !== id) {
      debug?.step('response', 'failed', { code: 'InvalidEnvelope' });
      throw new RequestError(502, 'The A2A endpoint did not return a valid response.', requestId);
    }
    if (envelope.error) debug?.step('response', 'failed', { rpcCode: envelope.error.code });
    return { envelope, requestId };
  }

  let { envelope, requestId } = await send();
  const detail = envelope.error?.data;
  const hostedReason = 'HOSTED_AGENT_NOT_SUPPORTED';
  if ((message.contextId || message.taskId) && envelope.error?.code === -32099 &&
      (detail?.reason === hostedReason || (Array.isArray(detail) && detail.some(item => item?.reason === hostedReason)))) {
    delete message.contextId;
    delete message.taskId;
    singleTurn = true;
    ({ envelope, requestId } = await send('a2a-retry'));
  }

  if (envelope?.error) {
    const code = envelope.error.code;
    const detail = upstreamErrorDetail(envelope, '', accessToken);
    const hint = 'Check the Foundry A2A settings and request parameters.';
    throw new RequestError(502, `The A2A request was rejected${Number.isInteger(code) ? ` (JSON-RPC ${code})` : ''}. ${detail || hint}`, requestId);
  }
  const task = envelope?.result?.task;
  const reply = envelope?.result?.message;
  if (Boolean(task) === Boolean(reply)) {
    debug?.step('response', 'failed', { code: 'InvalidA2aResult' });
    throw new RequestError(502, 'The A2A endpoint did not return a valid response.', requestId);
  }

  let text = textFromParts(reply?.parts);
  let taskId;
  const responseDetails = { taskId: task?.id, contextId: task?.contextId ?? reply?.contextId, taskState: task?.status?.state };
  if (task) {
    const state = task.status?.state;
    const statusText = textFromParts(task.status?.message?.parts);
    if (state === 'TASK_STATE_INPUT_REQUIRED' && !singleTurn && task.id) {
      taskId = task.id;
      text = statusText || 'The agent needs more information.';
    } else if (state === 'TASK_STATE_COMPLETED') {
      const artifactText = (task.artifacts ?? []).map(artifact => textFromParts(artifact.parts)).filter(Boolean).join('\n\n');
      const lastReply = (task.history ?? []).findLast(item => item.role === 'ROLE_AGENT');
      text = artifactText || statusText || textFromParts(lastReply?.parts);
    } else {
      debug?.step('response', 'failed', responseDetails);
      const stateLabel = /^TASK_STATE_[A-Z_]+$/.test(state) ? ` (${state})` : '';
      throw new RequestError(502, `The A2A task did not complete${stateLabel}.`, requestId);
    }
  }
  debug?.step('response', 'succeeded', responseDetails);

  return {
    text: text || 'The agent did not return any text.',
    contextId: singleTurn ? undefined : task?.contextId ?? reply?.contextId ?? thread.contextId,
    taskId,
    singleTurn,
  };
}
