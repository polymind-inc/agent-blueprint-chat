import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

export const entra = {
  tenantId: '11111111-1111-1111-1111-111111111111',
  clientId: '22222222-2222-2222-2222-222222222222',
};
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const microsoft = 'https://login.microsoftonline.com';

export function mockEntra(invoke, refresh) {
  const grants = new Map();
  const tokenCalls = [];
  const accessToken = value => ({ access_token: value, token_type: 'Bearer', expires_in: 3600 });
  async function fetcher(url, options) {
    const endpoint = new URL(url);
    if (endpoint.origin !== microsoft) return invoke(url, options);
    if (endpoint.pathname.endsWith('/discovery/v2.0/keys')) {
      const directory = endpoint.pathname.split('/')[1];
      assert.ok(['organizations', entra.tenantId].includes(directory));
      const issuer = `${microsoft}/${directory === 'organizations' ? '{tenantid}' : directory}/v2.0`;
      return Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', issuer }] });
    }
    const body = options.body;
    const scope = body.get('scope');
    tokenCalls.push({ url, body });
    if (body.get('grant_type') === 'refresh_token') {
      assert.equal(url, `${microsoft}/${entra.tenantId}/oauth2/v2.0/token`);
      assert.equal(body.get('refresh_token'), 'refresh');
      return refresh?.(scope) ?? Response.json(accessToken(`token-${scope}`));
    }
    const grant = grants.get(body.get('code'));
    assert.ok(grant);
    assert.equal(url, grant.url.href.split('?')[0].replace(/authorize$/, 'token'));
    assert.equal(scope, grant.url.searchParams.get('scope'));
    assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), grant.url.searchParams.get('code_challenge'));
    const now = Math.floor(Date.now() / 1000);
    const jwt = [{ alg: 'RS256', kid: 'test' }, {
      iss: `${microsoft}/${grant.tenantId}/v2.0`, tid: grant.tenantId, sub: grant.subject, name: 'Test User',
      aud: body.get('client_id'), nonce: grant.url.searchParams.get('nonce'), iat: now, exp: now + 3600,
    }].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    const signature = grant.forged ? 'bad-signature' : sign('RSA-SHA256', Buffer.from(jwt), keys.privateKey).toString('base64url');
    return Response.json({ ...accessToken(`consent-${scope.split(' ')[0]}`), refresh_token: 'refresh', id_token: `${jwt}.${signature}` });
  }
  function callback(authorizeUrl, subject = 'test-user', forged = false, tenantId = entra.tenantId) {
    const url = new URL(authorizeUrl);
    const code = randomUUID();
    grants.set(code, { url, subject, forged, tenantId });
    return `/auth/callback?code=${code}&state=${url.searchParams.get('state')}`;
  }
  return { fetcher, callback, tokenCalls };
}

export async function signIn(request, mock, agentId) {
  const { data } = await request('/api/login', { agentId });
  const auth = new URL(data.authorizeUrl);
  assert.equal(auth.pathname, '/organizations/oauth2/v2.0/authorize');
  assert.equal(auth.searchParams.get('scope'), 'openid profile offline_access');
  const result = await request(mock.callback(auth));
  assert.equal(result.response.headers.get('location'), `/?agent=${agentId ?? ''}`);
}
