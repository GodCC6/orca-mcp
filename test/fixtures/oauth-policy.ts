import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { createHttpApp } from '../../src/http.js';

export const OWNER_PASSPHRASE = 'synthetic-owner-passphrase';
export const PUBLIC_ORIGIN = 'https://mcp.example.test';
export const RESOURCE = PUBLIC_ORIGIN + '/mcp';
export const CLIENT_ID = 'synthetic-policy-client';
export const REDIRECT_URI = 'https://client.example.test/callback';

export function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function extractInput(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (!value) throw new Error(`Approval form is missing ${name}.`);
  return value;
}

export function approvalFields(html: string) {
  return { pending_id: extractInput(html, 'pending_id'), csrf: extractInput(html, 'csrf') };
}

export function redirectTarget(response: Response) {
  const location = response.headers.get('location');
  if (!location) throw new Error(`Expected redirect, got HTTP ${response.status}.`);
  return new URL(location);
}

export async function startOAuthPolicyServer(stateDir: string, staticBearerToken?: string) {
  const shutdown = new AbortController();
  const { app, provider } = createHttpApp(
    { home: stateDir, stateDir, orcaBin: undefined, env: { HOME: stateDir, USER: 'tester', PATH: '/usr/bin:/bin', TMPDIR: tmpdir() } },
    {
      host: '127.0.0.1',
      port: 0,
      publicUrl: new URL(PUBLIC_ORIGIN),
      ownerPassphrase: OWNER_PASSPHRASE,
      staticBearerToken,
      staticClient: { clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] },
    },
    shutdown.signal,
  );
  const server: Server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected HTTP port.');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    provider,
    close: async () => {
      shutdown.abort();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
    authorize: (challenge: string, params: Record<string, string> = {}) => fetch(
      `${baseUrl}/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...params,
      })}`,
      { redirect: 'manual' },
    ),
    submit: (fields: Record<string, string>, headers?: HeadersInit) => fetch(`${baseUrl}/oauth/approve`, {
      method: 'POST',
      body: new URLSearchParams(fields),
      headers,
      redirect: 'manual',
    }),
    token: (fields: Record<string, string>) => fetch(`${baseUrl}/token`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }),
    }),
    listTools: (token: string) => fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
  };
}
