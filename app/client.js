import { eventStreamType, isEventStream, readEventData } from './event-stream.js';
import { appName } from './name.js';

function apiResult(result, status) {
  if (status >= 200 && status < 300) return result;
  const error = new Error(result.requestId ? `${result.error} (${result.requestId})` : result.error);
  error.status = status;
  error.debugRuns = result.debugRuns;
  throw error;
}

async function readChat(response, onText) {
  const parts = new Map();
  let final;
  try {
    for await (const data of readEventData(response.body)) {
      const event = JSON.parse(data);
      if (event.type === 'result') {
        final = event;
        break;
      }
      if (event.type === 'text') {
        const key = `${event.output}:${event.content}`;
        const part = parts.get(key) ?? { output: event.output, content: event.content, text: '' };
        part.text += event.delta;
        parts.set(key, part);
        onText([...parts.values()].sort((a, b) => a.output - b.output || a.content - b.content)
          .map(part => part.text).join('\n'));
      }
    }
  } catch {
    throw new Error('The chat stream was interrupted. Try again.');
  }
  if (!final) throw new Error('The chat stream was interrupted. Try again.');
  return apiResult(final.result, final.status);
}

export async function requestApi(path, payload, onText, signal) {
  const options = payload === undefined ? { signal } : {
    signal,
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  };
  if (onText) options.headers.Accept = eventStreamType;
  const response = await fetch(`/api/${path}`, options).catch(() => {
    throw new Error(`Could not reach ${appName}. Check your connection and try again.`);
  });
  if (onText && response.ok && isEventStream(response)) return readChat(response, onText);
  const result = await response.json().catch(() => {
    throw new Error(`${appName} returned an unexpected response. Try again.`);
  });
  return apiResult(result, response.status);
}

export function authError(params, signedIn) {
  const messages = {
    state: signedIn
      ? 'This authorization request is no longer active. Retry the message or tool approval that started it.'
      : 'This sign-in request is no longer active. Sign in again.',
    consent: 'Sign-in could not be completed. Check the account, tenant ID, and Microsoft Entra consent settings.',
    token: 'Could not get a token from Microsoft Entra. Check the tenant ID, client ID, redirect URI, and delegated permissions.',
    busy: 'Another request is in progress. Try again when it finishes.',
    account: 'Use the same account you signed in with to grant access to the agent.',
  };
  const key = params.get('auth');
  if (!Object.hasOwn(messages, key)) return '';
  const code = params.get('code') ?? '';
  if (key === 'token' && code === 'AADSTS7000218') {
    return 'Microsoft Entra expects a client secret. For a Web redirect URI, set ENTRA_CLIENT_SECRET in .env.local and restart. For public-client sign-in, register the callback under Mobile and desktop applications. (AADSTS7000218)';
  }
  if (key === 'token' && code === 'AADSTS700025') {
    return 'Microsoft Entra recognizes this redirect URI as a public client. Clear ENTRA_CLIENT_SECRET and restart. (AADSTS700025)';
  }
  return /^AADSTS\d+$/.test(code) ? `${messages[key]} (${code})` : messages[key];
}
