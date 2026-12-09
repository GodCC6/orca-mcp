import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  OAuthClientInformationFullSchema,
  type OAuthClientInformationFull,
  type OAuthTokenRevocationRequest,
  type OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { z } from 'zod';

const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60;
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60;
const PENDING_AUTH_TTL_MS = 5 * 60 * 1000;
const APPROVAL_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const APPROVAL_FAILURE_LIMIT = 5;
const APPROVAL_COOLDOWN_MS = 60 * 1000;
const AUTH_CODE_TTL_MS = 2 * 60 * 1000;
const MAX_FORM_BYTES = 16 * 1024;
export const ORCA_SCOPE = 'orca';
const GRANT_VERSION = 1;

type Grant = {
  resource: string;
  scopes: (typeof ORCA_SCOPE)[];
};

function grantScopes(requested: string[], approved: string[] = [ORCA_SCOPE]): Grant['scopes'] {
  const scopes = [...new Set(requested)];
  if (!scopes.every(scope => scope === ORCA_SCOPE) || !scopes.every(scope => approved.includes(scope))) {
    throw new InvalidScopeError('Requested scope is unsupported or was not approved.');
  }
  return scopes;
}

const storedTokenSchema = z.object({
  token: z.string(),
  kind: z.enum(['access', 'refresh']),
  clientId: z.string(),
  scopes: z.array(z.string()),
  expiresAt: z.number(),
  resource: z.url().optional(),
  grantVersion: z.literal(GRANT_VERSION).optional(),
});

const persistedOAuthStateSchema = z.object({
  clients: z.record(z.string(), OAuthClientInformationFullSchema.loose()),
  tokens: z.record(z.string(), storedTokenSchema),
}).refine(({ clients, tokens }) =>
  Object.entries(clients).every(([id, client]) => id === client.client_id) &&
  Object.entries(tokens).every(([token, record]) => token === record.token),
);

type PersistedOAuthState = z.infer<typeof persistedOAuthStateSchema>;

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function readOAuthState(path: string): Promise<PersistedOAuthState> {
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (error) {
    if (isMissingFile(error)) {
      try {
        await lstat(path);
      } catch (lookupError) {
        if (isMissingFile(lookupError)) return { clients: {}, tokens: {} };
      }
    }
    throw new ServerError('Could not read OAuth state file oauth.json.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new ServerError('Could not parse OAuth state file oauth.json.');
  }
  const result = persistedOAuthStateSchema.safeParse(parsed);
  if (!result.success) {
    throw new ServerError('Could not validate OAuth state file oauth.json.');
  }
  return result.data;
}

type PendingAuthorization = {
  id: string;
  csrf: string;
  client: OAuthClientInformationFull;
  params: Omit<AuthorizationParams, 'resource' | 'scopes'> & Grant;
  expiresAt: number;
};

type ApprovalAttempts =
  | { kind: 'counting'; failures: number; expiresAt: number }
  | { kind: 'cooldown'; expiresAt: number };

type AuthCodeRecord = Grant & {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: number;
};

export type OwnerOAuthOptions = {
  stateDir: string;
  resource: URL;
  ownerPassphrase: string;
  staticBearerToken?: string;
  staticClient?: {
    clientId: string;
    clientSecret?: string;
    redirectUris?: string[];
  };
};

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderApprovalPage(pending: PendingAuthorization, errorMessage?: string): string {
  const clientName = escapeHtml(pending.client.client_name ?? pending.client.client_id);
  const redirectUri = escapeHtml(pending.params.redirectUri);
  const scopes = escapeHtml(pending.params.scopes.join(' '));
  const resource = escapeHtml(pending.params.resource);
  const errorBanner = errorMessage
    ? `<p style="color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;padding:10px 12px;border-radius:8px;margin:0 0 16px;">${escapeHtml(errorMessage)}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Orca MCP</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:32px 16px;">
  <main style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,0.06);">
    <h1 style="font-size:20px;margin:0 0 12px;">Authorize Orca MCP</h1>
    <p style="font-size:14px;color:#334155;margin:0 0 16px;">
      Client <strong>${clientName}</strong> is requesting access to <code>${resource}</code> (scopes: <code>${scopes}</code>).
    </p>
    <p style="font-size:12px;color:#64748b;word-break:break-all;margin:0 0 20px;">
      Redirect URI: <code>${redirectUri}</code>
    </p>
    ${errorBanner}
    <form method="POST" action="/oauth/approve">
      <input type="hidden" name="pending_id" value="${escapeHtml(pending.id)}" />
      <input type="hidden" name="csrf" value="${escapeHtml(pending.csrf)}" />
      <label for="passphrase" style="display:block;font-size:13px;font-weight:600;margin-bottom:6px;">Owner Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus
        style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;margin-bottom:16px;" />
      <div style="display:flex;gap:10px;">
        <button type="submit" name="decision" value="approve"
          style="flex:1;background:#0f172a;color:#ffffff;border:none;border-radius:8px;padding:10px 14px;font-size:14px;font-weight:600;cursor:pointer;">
          Approve
        </button>
        <button type="submit" name="decision" value="deny" formnovalidate
          style="background:#f1f5f9;color:#334155;border:1px solid #cbd5e1;border-radius:8px;padding:10px 14px;font-size:14px;cursor:pointer;">
          Deny
        </button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

function sendApprovalCooldown(res: ServerResponse, remainingMs: number): void {
  res.statusCode = 429;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Retry-After', Math.ceil(remainingMs / 1000).toString());
  res.end('Too many failed approval attempts. Try again after the cooldown.');
}

async function readFormBody(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_FORM_BYTES) {
      throw new Error('Form body too large.');
    }
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export class OwnerOAuthProvider implements OAuthServerProvider {
  private readonly storePath: string;
  private readonly resource: string;
  private readonly ownerPassphrase: string;
  private readonly staticBearerToken?: string;
  private readonly staticClient?: OAuthClientInformationFull;
  private state: PersistedOAuthState = { clients: {}, tokens: {} };
  private loaded = false;
  private loadPromise?: Promise<void>;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly pendingAuths = new Map<string, PendingAuthorization>();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private approvalAttempts?: ApprovalAttempts;

  constructor(options: OwnerOAuthOptions) {
    this.storePath = join(options.stateDir, 'oauth.json');
    this.resource = options.resource.href;
    this.ownerPassphrase = options.ownerPassphrase;
    this.staticBearerToken = options.staticBearerToken;
    if (options.staticClient) {
      this.staticClient = {
        client_id: options.staticClient.clientId,
        client_secret: options.staticClient.clientSecret,
        client_id_issued_at: 0,
        redirect_uris: options.staticClient.redirectUris ?? [],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: options.staticClient.clientSecret ? 'client_secret_post' : 'none',
      };
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        this.state = await readOAuthState(this.storePath);
        this.loaded = true;
      })().finally(() => {
        this.loadPromise = undefined;
      });
    }
    await this.loadPromise;
  }

  private pruneEphemeral(now = Date.now()): void {
    if (this.approvalAttempts && this.approvalAttempts.expiresAt <= now) this.approvalAttempts = undefined;
    for (const [id, pending] of this.pendingAuths) {
      if (pending.expiresAt <= now) this.pendingAuths.delete(id);
    }
    for (const [code, record] of this.authCodes) {
      if (record.expiresAt <= now) this.authCodes.delete(code);
    }
  }

  private enqueueMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const operation = this.writeChain.then(async () => {
      await this.ensureLoaded();
      return await mutate();
    });
    this.writeChain = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async commitState(state: PersistedOAuthState): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const snapshot = {
      clients: state.clients,
      tokens: Object.fromEntries(Object.entries(state.tokens).filter(([, token]) => token.expiresAt > now)),
    };
    const payload = JSON.stringify(snapshot, null, 2);
    const tmpPath = `${this.storePath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await mkdir(dirname(this.storePath), { recursive: true, mode: 0o700 });
      const file = await open(tmpPath, 'wx', 0o600);
      try {
        try {
          await file.chmod(0o600);
          await file.writeFile(payload, 'utf8');
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(tmpPath, this.storePath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw error;
      }
    } catch {
      throw new ServerError('Could not write OAuth state file oauth.json.');
    }
    this.state = snapshot;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: async (clientId: string) => {
        await this.ensureLoaded();
        if (this.staticClient && this.staticClient.client_id === clientId) {
          return this.staticClient;
        }
        return this.state.clients[clientId];
      },
      registerClient: clientMetadata => this.enqueueMutation(async () => {
        const clientId = `orca_${randomBytes(16).toString('hex')}`;
        const full: OAuthClientInformationFull = {
          ...clientMetadata,
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        await this.commitState({ ...this.state, clients: { ...this.state.clients, [clientId]: full } });
        return full;
      }),
    };
  }

  private checkRequestedResource(resource: URL | undefined, expected: string): void {
    if (resource !== undefined && resource.href !== expected && resource.href !== `${expected}/`) {
      throw new InvalidTargetError('Requested resource does not match the Orca MCP grant.');
    }
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: ServerResponse,
  ): Promise<void> {
    this.checkRequestedResource(params.resource, this.resource);
    const requestedScopes = params.scopes?.filter(Boolean);
    const scopes = grantScopes(requestedScopes?.length ? requestedScopes : [ORCA_SCOPE]);
    this.pruneEphemeral();
    const pending: PendingAuthorization = {
      id: randomBytes(16).toString('hex'),
      csrf: randomBytes(16).toString('hex'),
      client,
      params: { ...params, scopes, resource: this.resource },
      expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
    };
    this.pendingAuths.set(pending.id, pending);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(renderApprovalPage(pending));
  }

  async handleApprove(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    let form: URLSearchParams;
    try {
      form = await readFormBody(req);
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Invalid authorization submission.');
      return;
    }

    const pendingId = form.get('pending_id') ?? '';
    const csrf = form.get('csrf') ?? '';
    const decision = form.get('decision') ?? '';
    const now = Date.now();
    this.pruneEphemeral(now);
    const pending = this.pendingAuths.get(pendingId);

    if (!pending || !safeEqual(csrf, pending.csrf)) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Authorization session expired or invalid. Restart from your MCP client.');
      return;
    }

    if (decision === 'deny') {
      this.pendingAuths.delete(pendingId);
      const target = new URL(pending.params.redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'Owner denied the authorization request.');
      if (pending.params.state) target.searchParams.set('state', pending.params.state);
      res.statusCode = 302;
      res.setHeader('Location', target.toString());
      res.end();
      return;
    }

    const attempts = this.approvalAttempts;
    if (attempts?.kind === 'cooldown') {
      sendApprovalCooldown(res, attempts.expiresAt - now);
      return;
    }

    const passphrase = form.get('passphrase') ?? '';
    if (!passphrase || !safeEqual(passphrase, this.ownerPassphrase)) {
      const failures = (attempts?.failures ?? 0) + 1;
      if (failures >= APPROVAL_FAILURE_LIMIT) {
        this.approvalAttempts = { kind: 'cooldown', expiresAt: now + APPROVAL_COOLDOWN_MS };
        sendApprovalCooldown(res, APPROVAL_COOLDOWN_MS);
        return;
      }
      this.approvalAttempts = {
        kind: 'counting',
        failures,
        expiresAt: attempts?.expiresAt ?? now + APPROVAL_FAILURE_WINDOW_MS,
      };
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(renderApprovalPage(pending, 'Invalid owner passphrase.'));
      return;
    }

    this.approvalAttempts = undefined;
    this.pendingAuths.delete(pendingId);
    const code = randomBytes(32).toString('base64url');
    this.authCodes.set(code, {
      clientId: pending.client.client_id,
      codeChallenge: pending.params.codeChallenge,
      redirectUri: pending.params.redirectUri,
      scopes: pending.params.scopes,
      resource: pending.params.resource,
      expiresAt: now + AUTH_CODE_TTL_MS,
    });

    const target = new URL(pending.params.redirectUri);
    target.searchParams.set('code', code);
    if (pending.params.state) target.searchParams.set('state', pending.params.state);
    res.statusCode = 302;
    res.setHeader('Location', target.toString());
    res.end();
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    this.pruneEphemeral();
    const record = this.authCodes.get(authorizationCode);
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired authorization code.');
    }
    return record.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    return await this.enqueueMutation(async () => {
      this.pruneEphemeral();
      const record = this.authCodes.get(authorizationCode);
      if (!record || record.clientId !== client.client_id) {
        throw new InvalidGrantError('Invalid or expired authorization code.');
      }
      if (redirectUri && record.redirectUri !== redirectUri) {
        throw new InvalidGrantError('Redirect URI mismatch.');
      }
      this.checkRequestedResource(resource, record.resource);
      const tokens = await this.issueTokenPair(client.client_id, record);
      this.authCodes.delete(authorizationCode);
      return tokens;
    });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    return await this.enqueueMutation(async () => {
      const stored = this.state.tokens[refreshToken];
      if (!stored || stored.kind !== 'refresh' || stored.clientId !== client.client_id ||
        stored.expiresAt <= Math.floor(Date.now() / 1000)) {
        throw new InvalidGrantError('Invalid or expired refresh token.');
      }
      if (stored.grantVersion !== GRANT_VERSION || stored.resource !== this.resource) {
        throw new InvalidGrantError('Refresh token requires fresh owner approval for this resource.');
      }
      this.checkRequestedResource(resource, stored.resource);
      const requestedScopes = scopes?.length === 1 && scopes[0] === '' ? undefined : scopes;
      const nextScopes = grantScopes(requestedScopes ?? stored.scopes, stored.scopes);
      return await this.issueTokenPair(client.client_id, { scopes: nextScopes, resource: stored.resource }, refreshToken);
    });
  }

  private async issueTokenPair(
    clientId: string,
    { scopes, resource }: Grant,
    previousRefreshToken?: string,
  ): Promise<OAuthTokens> {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = `orca_at_${randomBytes(32).toString('base64url')}`;
    const refreshToken = `orca_rt_${randomBytes(32).toString('base64url')}`;
    const grant = { clientId, scopes, resource, grantVersion: GRANT_VERSION } as const;
    const tokens = { ...this.state.tokens };
    if (previousRefreshToken !== undefined) delete tokens[previousRefreshToken];

    tokens[accessToken] = {
      ...grant,
      token: accessToken,
      kind: 'access',
      expiresAt: now + ACCESS_TOKEN_TTL_SEC,
    };
    tokens[refreshToken] = {
      ...grant,
      token: refreshToken,
      kind: 'refresh',
      expiresAt: now + REFRESH_TOKEN_TTL_SEC,
    };
    await this.commitState({ ...this.state, tokens });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (this.staticBearerToken && safeEqual(token, this.staticBearerToken)) {
      return {
        token,
        clientId: 'static-bearer',
        scopes: [ORCA_SCOPE],
        expiresAt: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL_SEC,
        resource: new URL(this.resource),
      };
    }
    await this.ensureLoaded();
    const stored = this.state.tokens[token];
    if (!stored || stored.kind !== 'access' || stored.expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new InvalidTokenError('Invalid or expired access token.');
    }
    if (stored.grantVersion !== GRANT_VERSION || stored.resource !== this.resource) {
      throw new InvalidTokenError('Token was not issued for this resource under the current approval policy.');
    }
    return {
      token: stored.token,
      clientId: stored.clientId,
      scopes: stored.scopes.filter(scope => scope === ORCA_SCOPE),
      expiresAt: stored.expiresAt,
      resource: new URL(stored.resource),
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    await this.enqueueMutation(async () => {
      const stored = this.state.tokens[request.token];
      if (stored?.clientId !== client.client_id) return;
      const tokens = { ...this.state.tokens };
      delete tokens[request.token];
      await this.commitState({ ...this.state, tokens });
    });
  }
}
