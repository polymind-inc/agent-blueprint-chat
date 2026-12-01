import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { RequestError } from './http.js';

const authority = 'https://login.microsoftonline.com';
const loginScopes = 'openid profile offline_access';
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const randomValue = () => randomBytes(32).toString('base64url');

export function normalizeClientId(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !guid.test(value.trim())) {
    throw new Error('Set ENTRA_CLIENT_ID to the Microsoft Entra application (client) ID.');
  }
  return value.trim().toLowerCase();
}

export function normalizeTenantId(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'string' || !guid.test(value.trim())) {
    throw new Error('Set ENTRA_TENANT_ID to the Microsoft Entra directory (tenant) ID.');
  }
  return value.trim().toLowerCase();
}

function entraError(error) {
  if (error instanceof RequestError) return error;
  return error?.name === 'TimeoutError'
    ? new RequestError(504, 'Microsoft Entra ID did not respond in time. Try again.', undefined, { cause: error })
    : new RequestError(502, 'Could not reach Microsoft Entra ID. Check the network connection and the tenant ID.', undefined, { cause: error });
}

function hasAccessToken(token) {
  return typeof token.access_token === 'string' && token.access_token &&
    token.token_type?.toLowerCase() === 'bearer' && Number.isFinite(Number(token.expires_in)) && Number(token.expires_in) > 0;
}

export function createEntraClient({ clientId, redirectUri, fetcher, tenantId, clientSecret }) {
  const endpoint = (tenant, operation) => `${authority}/${tenant}/oauth2/v2.0/${operation}`;

  function start(agentId, identity, agentScope) {
    const state = randomValue();
    const verifier = randomValue();
    const nonce = randomValue();
    const tenant = tenantId ?? identity?.tenantId ?? 'organizations';
    const scope = agentScope ? `${agentScope} ${loginScopes}` : loginScopes;
    const params = new URLSearchParams({
      client_id: clientId, response_type: 'code', response_mode: 'query', redirect_uri: redirectUri,
      scope, state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    if (!identity) params.set('prompt', 'select_account');
    else if (identity.loginHint) params.set('login_hint', identity.loginHint);
    return {
      url: `${endpoint(tenant, 'authorize')}?${params}`,
      pending: { state, verifier, nonce, tenant, agentId, agentScope, scope, expiresAt: Date.now() + 600_000 },
    };
  }

  async function requestToken(tenant, fields) {
    const body = new URLSearchParams({ client_id: clientId, ...fields });
    if (clientSecret) body.set('client_secret', clientSecret);
    try {
      const response = await fetcher(endpoint(tenant, 'token'), {
        method: 'POST', body,
        redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
      const token = await response.json();
      if (!token || typeof token !== 'object') throw new TypeError('The token response is not a JSON object.');
      return { ok: response.ok, token };
    } catch (error) {
      throw entraError(error);
    }
  }

  async function validateIdentity(jwt, pending) {
    if (typeof jwt !== 'string') throw new Error('Missing ID token');
    const segments = jwt.split('.');
    if (segments.length !== 3) throw new Error('Invalid ID token');
    const [header, claims] = segments.slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
    const now = Date.now() / 1000;
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
        typeof claims.tid !== 'string' || !guid.test(claims.tid) ||
        claims.iss !== `${authority}/${claims.tid}/v2.0` ||
        (pending.tenant !== 'organizations' && claims.tid !== pending.tenant) ||
        claims.aud !== clientId || claims.nonce !== pending.nonce ||
        typeof claims.sub !== 'string' || !claims.sub ||
        !Number.isFinite(claims.exp) || claims.exp <= now ||
        !Number.isFinite(claims.iat) || claims.iat > now + 60 ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 60))) {
      throw new Error('Invalid ID token claims');
    }

    const discovery = `${authority}/${tenantId ?? 'organizations'}/discovery/v2.0/keys`;
    let keys;
    try {
      const response = await fetcher(discovery, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`Entra signing keys returned HTTP ${response.status}`);
      ({ keys } = await response.json());
      if (!Array.isArray(keys)) throw new TypeError('The signing key response does not contain a keys array.');
    } catch (error) {
      throw entraError(error);
    }
    const key = keys.find(item => item.kid === header.kid && item.kty === 'RSA' && item.use === 'sig' &&
      item.issuer?.replace('{tenantid}', claims.tid) === claims.iss);
    if (!key || !verify('RSA-SHA256', Buffer.from(segments.slice(0, 2).join('.')),
      createPublicKey({ key, format: 'jwk' }), Buffer.from(segments[2], 'base64url'))) {
      throw new Error('Invalid ID token signature');
    }
    return {
      tenantId: claims.tid, subject: claims.sub,
      name: typeof claims.name === 'string' ? claims.name : 'Entra ID',
      loginHint: typeof claims.login_hint === 'string' ? claims.login_hint
        : typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined,
    };
  }

  async function redeem(code, pending) {
    const { ok, token } = await requestToken(pending.tenant, {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pending.verifier,
      scope: pending.scope,
    });
    if (!ok || (pending.agentScope && !hasAccessToken(token))) {
      return { errorCode: token.error_codes?.[0] ?? null };
    }
    return { token, identity: await validateIdentity(token.id_token, pending) };
  }

  async function refresh(identity, refreshToken, scope) {
    if (!refreshToken) return null;
    const { ok, token } = await requestToken(identity.tenantId, {
      grant_type: 'refresh_token', refresh_token: refreshToken, scope,
    });
    if (ok && hasAccessToken(token)) return token;
    if (!ok && ['invalid_grant', 'interaction_required', 'consent_required', 'login_required'].includes(token.error)) return null;
    throw new RequestError(502, 'Could not get a delegated token from Microsoft Entra. Check the app registration and the agent’s delegated scope.');
  }

  return { start, redeem, refresh };
}
