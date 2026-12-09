import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuthTokensSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  approvalFields,
  CLIENT_ID,
  OWNER_PASSPHRASE,
  pkcePair,
  redirectTarget,
  REDIRECT_URI,
  RESOURCE,
  startOAuthPolicyServer,
} from './fixtures/oauth-policy.js';

const OTHER_RESOURCE = 'https://other.example.test/mcp';
const STATIC_BEARER = 'synthetic-configured-bearer';

async function tokenPair(response: Response) {
  expect(response.status).toBe(200);
  const { access_token, refresh_token, scope } = OAuthTokensSchema.parse(await response.json());
  expect(scope).toBe('orca');
  if (!refresh_token) throw new Error('Expected refresh token.');
  return { access_token, refresh_token };
}

async function expectTokenError(response: Response, error: string) {
  expect(response.status).toBe(400);
  const body: unknown = await response.json();
  expect(body).toMatchObject({ error });
  expect(body).not.toHaveProperty('access_token');
  expect(body).not.toHaveProperty('refresh_token');
}

async function expectTools(response: Response) {
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('orca_bot_inspect');
}

async function expectBearerError(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error });
  expect(response.headers.get('www-authenticate')).toContain('scope="orca"');
}

describe('OAuth resource and scope policy', () => {
  let stateDir: string;
  let storePath: string;
  let server: Awaited<ReturnType<typeof startOAuthPolicyServer>>;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'orca-mcp-oauth-resource-'));
    storePath = join(stateDir, 'oauth.json');
    server = await startOAuthPolicyServer(stateDir, STATIC_BEARER);
  });

  afterEach(async () => {
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  async function approve(params: Record<string, string> = {}) {
    const { verifier, challenge } = pkcePair();
    const page = await server.authorize(challenge, params);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`<code>${RESOURCE}</code>`);
    expect(html).toContain('<code>orca</code>');
    const response = await server.submit({
      ...approvalFields(html),
      decision: 'approve',
      passphrase: OWNER_PASSPHRASE,
    });
    expect(response.status).toBe(302);
    const code = redirectTarget(response).searchParams.get('code');
    if (!code) throw new Error('Expected an authorization code.');
    return { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT_URI };
  }

  it.each([RESOURCE, `${RESOURCE}/`])('binds authorize, exchange, and refresh to the advertised resource for %s', async (requested) => {
    const metadata = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ resource: RESOURCE, scopes_supported: ['orca'] });
    const code = await approve({ resource: requested, scope: 'orca' });
    const issued = await tokenPair(await server.token({ ...code, resource: requested }));
    await expectTools(await server.listTools(issued.access_token));

    const rotated = await tokenPair(await server.token({
      grant_type: 'refresh_token', refresh_token: issued.refresh_token, resource: requested, scope: 'orca',
    }));
    await expectTools(await server.listTools(rotated.access_token));
    const state: unknown = JSON.parse(await readFile(storePath, 'utf8'));
    expect(state).toMatchObject({ tokens: Object.fromEntries(
      [rotated.access_token, rotated.refresh_token].map(token => [token, { resource: RESOURCE, scopes: ['orca'] }]),
    ) });
  });

  it.each([
    { param: 'resource', value: OTHER_RESOURCE, error: 'invalid_target' },
    { param: 'scope', value: 'orca unsupported', error: 'invalid_scope' },
  ])('rejects an authorization request with $error before showing approval', async ({ param, value, error }) => {
    const response = await server.authorize(pkcePair().challenge, { [param]: value, state: 'synthetic-state' });
    expect(response.status).toBe(302);
    const target = redirectTarget(response);
    expect(target.searchParams.get('error')).toBe(error);
    expect(target.searchParams.get('state')).toBe('synthetic-state');
    expect(target.searchParams.has('code')).toBe(false);
  });

  it('preserves the default grant when parameters are omitted and rejects changes before issuance', async () => {
    const code = await approve();
    await expectTokenError(await server.token({ ...code, resource: OTHER_RESOURCE }), 'invalid_target');
    const issued = await tokenPair(await server.token(code));
    const persisted = await readFile(storePath, 'utf8');
    const refresh = { grant_type: 'refresh_token', refresh_token: issued.refresh_token };
    await expectTokenError(await server.token({ ...refresh, resource: OTHER_RESOURCE }), 'invalid_target');
    await expectTokenError(await server.token({ ...refresh, scope: 'orca unsupported' }), 'invalid_scope');
    expect(await readFile(storePath, 'utf8')).toBe(persisted);
    const rotated = await tokenPair(await server.token(refresh));
    await expectTools(await server.listTools(rotated.access_token));
  });

  it('narrows to an empty scope set and rejects later expansion to orca', async () => {
    const issued = await tokenPair(await server.token(await approve()));
    const client = await server.provider.clientsStore.getClient(CLIENT_ID);
    if (!client) throw new Error('Expected configured client.');
    const narrowed = await server.provider.exchangeRefreshToken(client, issued.refresh_token, []);
    expect(narrowed.scope).toBe('');
    if (!narrowed.refresh_token) throw new Error('Expected narrowed refresh token.');
    await expectBearerError(await server.listTools(narrowed.access_token), 403, 'insufficient_scope');
    const refresh = { grant_type: 'refresh_token', refresh_token: narrowed.refresh_token };
    await expectTokenError(await server.token({ ...refresh, scope: 'orca' }), 'invalid_scope');
    const retained = await server.token(refresh);
    expect(retained.status).toBe(200);
    const pair = OAuthTokensSchema.parse(await retained.json());
    expect(pair.scope).toBe('');
    await expectBearerError(await server.listTools(pair.access_token), 403, 'insufficient_scope');
  });

  it.each([
    { label: 'different resource', resource: OTHER_RESOURCE, grantVersion: 1 },
    { label: 'trailing slash on the resource', resource: RESOURCE + '/', grantVersion: 1 },
    { label: 'legacy record without a resource' },
    { label: 'legacy record with the canonical resource', resource: RESOURCE },
  ])('requires fresh approval for a $label', async ({ resource, grantVersion }) => {
    const credentials = { clientId: CLIENT_ID, resource, grantVersion, scopes: ['orca'], expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    const persisted = JSON.stringify({ clients: {}, tokens: {
      synthetic_access: { ...credentials, token: 'synthetic_access', kind: 'access' },
      synthetic_refresh: { ...credentials, token: 'synthetic_refresh', kind: 'refresh' },
    } });
    await writeFile(storePath, persisted);
    await expectBearerError(await server.listTools('synthetic_access'), 401, 'invalid_token');
    await expectTokenError(await server.token({
      grant_type: 'refresh_token', refresh_token: 'synthetic_refresh', resource: RESOURCE,
    }), 'invalid_grant');
    expect(await readFile(storePath, 'utf8')).toBe(persisted);
  });

  it('binds the configured static bearer to the canonical resource and orca scope', async () => {
    const auth = await server.provider.verifyAccessToken(STATIC_BEARER);
    expect(auth.resource?.href).toBe(RESOURCE);
    expect(auth.scopes).toEqual(['orca']);
    await expectTools(await server.listTools(STATIC_BEARER));
    await expectBearerError(await server.listTools('synthetic-unconfigured-bearer'), 401, 'invalid_token');
  });
});
