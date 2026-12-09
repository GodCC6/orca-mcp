import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approvalFields,
  OWNER_PASSPHRASE,
  pkcePair,
  redirectTarget,
  REDIRECT_URI,
  startOAuthPolicyServer,
} from './fixtures/oauth-policy.js';

const WRONG_PASSPHRASE = 'synthetic-wrong-approval-passphrase';

async function expectBlocked(response: Response, status: number, retryAfter: string | null = null) {
  expect(response.status).toBe(status);
  expect(response.headers.get('location')).toBeNull();
  expect(response.headers.get('retry-after')).toBe(retryAfter);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.text();
  expect(body).not.toContain(OWNER_PASSPHRASE);
  expect(body).not.toContain(WRONG_PASSPHRASE);
}

describe('owner approval retry policy', () => {
  let stateDir: string;
  let server: Awaited<ReturnType<typeof startOAuthPolicyServer>>;
  const initialTime = Date.UTC(2026, 0, 1);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(initialTime);
    stateDir = await mkdtemp(join(tmpdir(), 'orca-mcp-oauth-approval-'));
    server = await startOAuthPolicyServer(stateDir);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await server.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  async function newApproval(state = 'synthetic-approval-state') {
    const { verifier, challenge } = pkcePair();
    const page = await server.authorize(challenge, { state });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain(OWNER_PASSPHRASE);
    return { fields: approvalFields(html), verifier };
  }

  function approve(fields: ReturnType<typeof approvalFields>, passphrase: string, forwardedFor?: string) {
    return server.submit({ ...fields, decision: 'approve', passphrase },
      forwardedFor ? { 'X-Forwarded-For': forwardedFor } : undefined);
  }

  async function expectApproved(response: Response, verifier: string) {
    expect(response.status).toBe(302);
    const target = redirectTarget(response);
    expect(target.href).not.toContain(OWNER_PASSPHRASE);
    const code = target.searchParams.get('code');
    if (!code) throw new Error('Expected an authorization code.');
    const exchanged = await server.token({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT_URI,
    });
    expect(exchanged.status).toBe(200);
    expect(await exchanged.json()).toMatchObject({ token_type: 'bearer', scope: 'orca' });
  }

  it('clears the failure count on approval and still returns the owner’s denial to the client', async () => {
    const pending = await newApproval();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expectBlocked(await approve(pending.fields, WRONG_PASSPHRASE), 403);
    }
    await expectApproved(await approve(pending.fields, OWNER_PASSPHRASE), pending.verifier);

    const next = await newApproval('synthetic-denial');
    await expectBlocked(await approve(next.fields, WRONG_PASSPHRASE), 403);
    const denied = await server.submit({ ...next.fields, decision: 'deny' });
    expect(denied.status).toBe(302);
    const target = redirectTarget(denied);
    expect(target.searchParams.get('error')).toBe('access_denied');
    expect(target.searchParams.get('state')).toBe('synthetic-denial');
    expect(target.searchParams.has('code')).toBe(false);
    await expectBlocked(await approve(next.fields, OWNER_PASSPHRASE), 400);
  });

  it('applies the cooldown at the fifth failure across forms and proxy addresses and recovers at expiry', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const first = await newApproval();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expectBlocked(await approve(first.fields, WRONG_PASSPHRASE, '192.0.2.10'), 403);
    }

    const second = await newApproval();
    await expectBlocked(await approve(second.fields, WRONG_PASSPHRASE, '198.51.100.10'), 429, '60');
    await expectBlocked(await approve(first.fields, OWNER_PASSPHRASE, '192.0.2.10'), 429, '60');

    const denied = await server.submit({ ...first.fields, decision: 'deny' });
    expect(denied.status).toBe(302);
    expect(redirectTarget(denied).searchParams.get('error')).toBe('access_denied');
    expect(redirectTarget(denied).searchParams.has('code')).toBe(false);

    vi.setSystemTime(initialTime + 59_999);
    await expectBlocked(await approve(second.fields, OWNER_PASSPHRASE), 429, '1');

    vi.setSystemTime(initialTime + 60_000);
    const recovered = await newApproval();
    await expectBlocked(await approve(recovered.fields, WRONG_PASSPHRASE), 403);
    await expectApproved(await approve(recovered.fields, OWNER_PASSPHRASE), recovered.verifier);
    const logged = logs.flatMap(log => log.mock.calls.flat().map(String)).join('\n');
    expect(logged).not.toContain(OWNER_PASSPHRASE);
    expect(logged).not.toContain(WRONG_PASSPHRASE);
  });

  it('expires pending approvals and clears a partial failure count at five minutes', async () => {
    const pending = await newApproval();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expectBlocked(await approve(pending.fields, WRONG_PASSPHRASE), 403);
    }

    vi.setSystemTime(initialTime + 5 * 60_000);
    await expectBlocked(await approve(pending.fields, OWNER_PASSPHRASE), 400);
    const fresh = await newApproval();
    await expectBlocked(await approve(fresh.fields, WRONG_PASSPHRASE), 403);
    await expectApproved(await approve(fresh.fields, OWNER_PASSPHRASE), fresh.verifier);
  });
});
