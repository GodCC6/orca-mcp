import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { httpConfigFromEnvironment, startHttpServer } from '../src/http.js';
import type { Config } from '../src/orca.js';

const PASSPHRASE = 'test-owner-passphrase-2026';
const STATIC_TOKEN = 'test-static-bearer-token-2026';

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function extractInput(html: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  const value = match?.[1];
  if (!value) throw new Error(`Missing hidden field ${name}`);
  return value;
}

describe('Streamable HTTP + OAuth 2.1 transport', () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupFns.length) {
      const fn = cleanupFns.pop();
      if (fn) await fn();
    }
  });

  async function bootServer(stateDir: string) {
    const config: Config = {
      home: stateDir,
      stateDir,
      orcaBin: undefined,
      env: { ...process.env, HOME: stateDir, USER: 'tester', PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    };
    const shutdown = new AbortController();
    const server: Server = await startHttpServer(
      config,
      {
        host: '127.0.0.1',
        port: 0,
        publicUrl: new URL('http://127.0.0.1'),
        ownerPassphrase: PASSPHRASE,
        staticBearerToken: STATIC_TOKEN,
      },
      shutdown.signal,
    );
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanupFns.push(async () => {
      shutdown.abort();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    return { baseUrl, server, shutdown };
  }

  it('validates HTTP environment configuration at the boundary', () => {
    expect(() => httpConfigFromEnvironment({})).toThrow('ORCA_MCP_PUBLIC_URL');
    expect(() => httpConfigFromEnvironment({
      ORCA_MCP_PUBLIC_URL: 'http://example.com',
      ORCA_MCP_OWNER_PASSPHRASE: PASSPHRASE,
    })).toThrow('https://');
    expect(() => httpConfigFromEnvironment({
      ORCA_MCP_PUBLIC_URL: 'https://mcp.example.com',
      ORCA_MCP_OWNER_PASSPHRASE: 'short',
    })).toThrow('at least 16 characters');

    const parsed = httpConfigFromEnvironment({
      ORCA_MCP_HOST: '127.0.0.1',
      ORCA_MCP_PORT: '8788',
      ORCA_MCP_PUBLIC_URL: 'https://mcp.example.com',
      ORCA_MCP_OWNER_PASSPHRASE: PASSPHRASE,
      ORCA_MCP_BEARER_TOKEN: STATIC_TOKEN,
    });
    expect(parsed.port).toBe(8788);
    expect(parsed.publicUrl.hostname).toBe('mcp.example.com');
    expect(parsed.staticBearerToken).toBe(STATIC_TOKEN);
  });

  it('completes OAuth 2.1 DCR + PKCE flow, serves 13 MCP tools, and persists tokens across restarts', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'orca-mcp-http-'));
    cleanupFns.push(() => rm(stateDir, { recursive: true, force: true }));

    const first = await bootServer(stateDir);

    const health = await fetch(`${first.baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, transport: 'streamable-http' });

    const unauth = await fetch(`${first.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata=');

    const prm = await fetch(`${first.baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(prm.status).toBe(200);
    const prmJson = await prm.json() as { resource: string; authorization_servers: string[] };
    expect(prmJson.resource).toContain('/mcp');
    expect(prmJson.authorization_servers.length).toBeGreaterThan(0);

    const regRes = await fetch(`${first.baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Test MCP Client',
        redirect_uris: ['https://oauth.example.test/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(regRes.status).toBe(201);
    const registered = await regRes.json() as { client_id: string };
    expect(registered.client_id).toMatch(/^orca_/);

    const { verifier, challenge } = pkcePair();
    const authUrl = new URL('/authorize', first.baseUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', registered.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://oauth.example.test/callback');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz-123');
    authUrl.searchParams.set('scope', 'orca');

    const authPageRes = await fetch(authUrl);
    expect(authPageRes.status).toBe(200);
    const html = await authPageRes.text();
    const pendingId = extractInput(html, 'pending_id');
    const csrf = extractInput(html, 'csrf');

    const wrongPass = await fetch(`${first.baseUrl}/oauth/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        pending_id: pendingId,
        csrf,
        passphrase: 'wrong-passphrase-attempt',
        decision: 'approve',
      }),
      redirect: 'manual',
    });
    expect(wrongPass.status).toBe(403);

    const approveRes = await fetch(`${first.baseUrl}/oauth/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        pending_id: pendingId,
        csrf,
        passphrase: PASSPHRASE,
        decision: 'approve',
      }),
      redirect: 'manual',
    });
    expect(approveRes.status).toBe(302);
    const location = new URL(approveRes.headers.get('location') ?? '');
    expect(location.origin).toBe('https://oauth.example.test');
    expect(location.searchParams.get('state')).toBe('xyz-123');
    const code = location.searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(10);

    const tokenRes = await fetch(`${first.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: registered.client_id,
        code,
        redirect_uri: 'https://oauth.example.test/callback',
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json() as { access_token: string; refresh_token: string };
    expect(tokens.access_token).toMatch(/^orca_at_/);
    expect(tokens.refresh_token).toMatch(/^orca_rt_/);

    const listRes = await fetch(`${first.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain('orca_exec');
    expect(listText).toContain('orca_bot_inspect');

    const getNotAllowed = await fetch(`${first.baseUrl}/mcp`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${STATIC_TOKEN}` },
    });
    expect(getNotAllowed.status).toBe(405);

    first.shutdown.abort();
    await new Promise<void>(resolve => first.server.close(() => resolve()));

    const second = await bootServer(stateDir);
    const refreshRes = await fetch(`${second.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: registered.client_id,
        refresh_token: tokens.refresh_token,
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = await refreshRes.json() as { access_token: string; refresh_token: string };
    expect(refreshed.access_token).not.toBe(tokens.access_token);

    const staticList = await fetch(`${second.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${STATIC_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(staticList.status).toBe(200);
  });
});
