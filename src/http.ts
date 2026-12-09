import type { Server } from 'node:http';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import { ToolError } from './execution.js';
import { OwnerOAuthProvider } from './oauth.js';
import type { Config } from './orca.js';
import { createServer } from './server.js';

// Zod allows 1,048,576 code points. An astral code point can take 12 bytes as
// two JSON escapes. Leave 1 MiB for the remaining arguments and RPC envelope.
const MCP_BODY_LIMIT = 13 * 1024 * 1024;

const mcpBodyError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof Error && 'type' in error && error.type === 'entity.too.large') {
    res.status(413).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: `Payload Too Large: Request body must not exceed ${MCP_BODY_LIMIT} bytes` },
      id: null,
    });
    return;
  }
  next(error);
};

export type HttpConfig = {
  host: string;
  port: number;
  publicUrl: URL;
  ownerPassphrase: string;
  staticBearerToken?: string;
  staticClient?: {
    clientId: string;
    clientSecret?: string;
    redirectUris?: string[];
  };
};

export function httpConfigFromEnvironment(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const host = env.ORCA_MCP_HOST?.trim() || '127.0.0.1';
  const rawPort = env.ORCA_MCP_PORT?.trim() || '8788';
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError('invalid_config', 'ORCA_MCP_PORT must be an integer between 1 and 65535.');
  }

  const rawPublicUrl = env.ORCA_MCP_PUBLIC_URL?.trim();
  if (!rawPublicUrl) {
    throw new ToolError('invalid_config', 'ORCA_MCP_PUBLIC_URL is required when ORCA_MCP_TRANSPORT=http.');
  }
  let publicUrl: URL;
  try {
    publicUrl = new URL(rawPublicUrl);
  } catch {
    throw new ToolError('invalid_config', 'ORCA_MCP_PUBLIC_URL must be a valid URL.');
  }
  const isLoopback = publicUrl.hostname === '127.0.0.1' || publicUrl.hostname === 'localhost';
  if (publicUrl.protocol !== 'https:' && !isLoopback) {
    throw new ToolError('invalid_config', 'ORCA_MCP_PUBLIC_URL must use https:// for non-localhost hosts.');
  }
  if (publicUrl.search || publicUrl.hash) {
    throw new ToolError('invalid_config', 'ORCA_MCP_PUBLIC_URL must not contain query or hash parameters.');
  }

  const ownerPassphrase = env.ORCA_MCP_OWNER_PASSPHRASE?.trim() ?? '';
  if (ownerPassphrase.length < 16) {
    throw new ToolError('invalid_config', 'ORCA_MCP_OWNER_PASSPHRASE is required and must be at least 16 characters.');
  }

  const staticBearerToken = env.ORCA_MCP_BEARER_TOKEN?.trim() || undefined;
  const staticClientId = env.ORCA_MCP_OAUTH_CLIENT_ID?.trim() || undefined;
  const staticClientSecret = env.ORCA_MCP_OAUTH_CLIENT_SECRET?.trim() || undefined;
  const staticRedirectUris = env.ORCA_MCP_OAUTH_REDIRECT_URIS
    ?.split(',')
    .map(uri => uri.trim())
    .filter(Boolean);

  return {
    host,
    port,
    publicUrl,
    ownerPassphrase,
    staticBearerToken,
    staticClient: staticClientId
      ? { clientId: staticClientId, clientSecret: staticClientSecret, redirectUris: staticRedirectUris }
      : undefined,
  };
}

export function createHttpApp(config: Config, httpConfig: HttpConfig, shutdown: AbortSignal) {
  const allowedHosts = [...new Set([httpConfig.host, '127.0.0.1', 'localhost', httpConfig.publicUrl.hostname])];
  const app = express();
  app.use(hostHeaderValidation(allowedHosts));
  app.set('trust proxy', 1);

  const issuerUrl = new URL('/', httpConfig.publicUrl);
  const mcpUrl = new URL('/mcp', issuerUrl);
  const provider = new OwnerOAuthProvider({
    stateDir: config.stateDir,
    ownerPassphrase: httpConfig.ownerPassphrase,
    staticBearerToken: httpConfig.staticBearerToken,
    staticClient: httpConfig.staticClient,
  });

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      service: 'orca-local-mcp',
      version: '0.3.0',
      transport: 'streamable-http',
    });
  });

  app.use(mcpAuthRouter({
    provider,
    issuerUrl,
    resourceServerUrl: mcpUrl,
    scopesSupported: ['orca'],
    resourceName: 'Orca MCP',
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }));

  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: mcpUrl.href,
      authorization_servers: [issuerUrl.href],
      scopes_supported: ['orca'],
      resource_name: 'Orca MCP',
    });
  });

  app.post('/oauth/approve', (req, res) => {
    void provider.handleApprove(req, res);
  });

  const bearerAuth = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  app.post('/mcp', bearerAuth, express.json({ limit: MCP_BODY_LIMIT }), mcpBodyError, async (req: Request, res: Response) => {
    const server = createServer(config, shutdown);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      maxRequestBodySize: MCP_BODY_LIMIT,
    });
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };
    res.once('close', cleanup);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
      cleanup();
    }
  });

  app.get('/mcp', bearerAuth, (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint.' },
      id: null,
    });
  });

  app.delete('/mcp', bearerAuth, (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint.' },
      id: null,
    });
  });

  return { app, provider };
}

export async function startHttpServer(
  config: Config,
  httpConfig: HttpConfig,
  shutdown: AbortSignal,
): Promise<Server> {
  const { app } = createHttpApp(config, httpConfig, shutdown);
  return await new Promise<Server>((resolve, reject) => {
    const server = app.listen(httpConfig.port, httpConfig.host, () => {
      resolve(server);
    });
    server.once('error', reject);
  });
}
