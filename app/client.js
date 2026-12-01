import { appName } from './name.js';

export async function requestApi(path, payload) {
  const options = payload === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  };
  const response = await fetch(`/api/${path}`, options).catch(() => {
    throw new Error(`Could not reach ${appName}. Check your connection and try again.`);
  });
  const result = await response.json().catch(() => {
    throw new Error(`${appName} returned an unexpected response. Try again.`);
  });
  if (!response.ok) {
    const error = new Error(result.requestId ? `${result.error} (${result.requestId})` : result.error);
    error.status = response.status;
    error.debugRuns = result.debugRuns;
    throw error;
  }
  return result;
}

export function authError(params) {
  const messages = {
    state: 'This sign-in request expired or started in another tab. Sign in again.',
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
