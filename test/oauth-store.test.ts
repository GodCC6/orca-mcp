import { chmod, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHttpServer } from '../src/http.js';
import { OwnerOAuthProvider } from '../src/oauth.js';

const OWNER_PASSPHRASE = 'synthetic-store-test-passphrase';
const REDIRECT_URI = 'https://client.example.test/callback';
const RESOURCE = 'https://mcp.example.test/mcp';
const CLIENT = {
  client_id: 'orca_existing_client',
  client_secret: 'synthetic-stored-client-secret',
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: 'client_secret_post',
};
const ACCESS_TOKEN = 'orca_at_synthetic_existing';
const REFRESH_TOKEN = 'orca_rt_synthetic_existing';

function existingState() {
  const tokenFields = {
    clientId: CLIENT.client_id,
    scopes: ['orca'],
    resource: RESOURCE,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  return {
    clients: { [CLIENT.client_id]: CLIENT },
    tokens: {
      [ACCESS_TOKEN]: { ...tokenFields, token: ACCESS_TOKEN, kind: 'access' },
      [REFRESH_TOKEN]: { ...tokenFields, token: REFRESH_TOKEN, kind: 'refresh' },
    },
  };
}

async function register(baseUrl: string, clientName = 'Store test client') {
  return await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
    }),
  });
}

describe('OAuth state file', () => {
  let stateDir: string;
  let storePath: string;
  let server: Server | undefined;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'orca-mcp-oauth-store-'));
    storePath = join(stateDir, 'oauth.json');
  });

  async function stopServer() {
    if (server) {
      const running = server;
      server = undefined;
      await new Promise<void>((resolve, reject) => {
        running.close(error => error ? reject(error) : resolve());
      });
    }
  }

  afterEach(async () => {
    await stopServer();
    await rm(stateDir, { recursive: true, force: true });
  });

  async function bootServer() {
    server = await startHttpServer(
      { home: stateDir, stateDir, orcaBin: undefined, env: { HOME: stateDir, USER: 'tester', PATH: '/usr/bin:/bin', TMPDIR: tmpdir() } },
      { host: '127.0.0.1', port: 0, publicUrl: new URL('http://127.0.0.1'), ownerPassphrase: OWNER_PASSPHRASE },
      new AbortController().signal,
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected HTTP port.');
    return `http://127.0.0.1:${address.port}`;
  }

  async function expectStoreError(response: Response, operation: string) {
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'server_error',
      error_description: `Could not ${operation} OAuth state file oauth.json.`,
    });
  }

  it('registers and persists the first client when oauth.json is absent', async () => {
    const response = await register(await bootServer());
    expect(response.status).toBe(201);
    const client = await response.json();
    expect(JSON.parse(await readFile(storePath, 'utf8'))).toEqual({
      clients: { [client.client_id]: client },
      tokens: {},
    });
  });

  it.skipIf(process.getuid?.() === 0)('preserves unreadable state and loads it after access is restored and the server restarts', async () => {
    const state = existingState();
    const original = Buffer.from(JSON.stringify(state, null, 2));
    await writeFile(storePath, original, { mode: 0o600 });
    await chmod(storePath, 0o000);
    try {
      await expect(readFile(storePath)).rejects.toMatchObject({ code: 'EACCES' });
      await expectStoreError(await register(await bootServer()), 'read');
    } finally {
      await chmod(storePath, 0o600);
    }
    expect(await readFile(storePath)).toEqual(original);
    await stopServer();
    const recoveredUrl = await bootServer();
    const authorizationUrl = new URL('/authorize', recoveredUrl);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
    }).toString();
    const authorization = await fetch(authorizationUrl);
    expect(authorization.status).toBe(200);
    expect(await authorization.text()).toContain('Owner Passphrase');

    const registration = await register(recoveredUrl);
    expect(registration.status).toBe(201);
    expect(JSON.parse(await readFile(storePath, 'utf8'))).toMatchObject(state);

    const provider = new OwnerOAuthProvider({ stateDir, ownerPassphrase: OWNER_PASSPHRASE });
    await expect(provider.verifyAccessToken(ACCESS_TOKEN)).resolves.toMatchObject({
      clientId: CLIENT.client_id,
      scopes: ['orca'],
      resource: new URL(RESOURCE),
    });
  });

  it('preserves a dangling oauth.json link whose target cannot be read', async () => {
    const missingTarget = join(stateDir, 'missing.json');
    await symlink(missingTarget, storePath);
    await expectStoreError(await register(await bootServer()), 'read');
    expect(await readlink(storePath)).toBe(missingTarget);
  });

  it.each([
    { label: 'malformed JSON', operation: 'parse', contents: '{"secret":"synthetic-stored-client-secret"' },
    { label: 'a missing collection', operation: 'validate', contents: '{"clients":{}}' },
    { label: 'an array collection', operation: 'validate', contents: '{"clients":[],"tokens":{}}' },
    {
      label: 'an invalid client record',
      operation: 'validate',
      contents: JSON.stringify({ clients: { [CLIENT.client_id]: { ...CLIENT, redirect_uris: false } }, tokens: {} }),
    },
    {
      label: 'an invalid token record',
      operation: 'validate',
      contents: JSON.stringify({ clients: {}, tokens: { [ACCESS_TOKEN]: { token: ACCESS_TOKEN, expiresAt: 'tomorrow' } } }),
    },
  ])('rejects $label and preserves the original bytes', async ({ operation, contents }) => {
    const original = Buffer.from(contents);
    await writeFile(storePath, original);
    await expectStoreError(await register(await bootServer()), operation);
    expect(await readFile(storePath)).toEqual(original);
  });
});
