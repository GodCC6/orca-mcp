import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import packageMetadata from '../package.json' with { type: 'json' };
import { ToolError } from './execution.js';
import { ORCA_SCOPE, OwnerOAuthProvider } from './oauth.js';
import type { Config } from './orca.js';
import { createServer } from './server.js';

type JsonResponse = ServerResponse & {
  status(code: number): JsonResponse;
  json(body: unknown): void;
};

type McpRequest = IncomingMessage & {
  body?: unknown;
  auth?: AuthInfo;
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
  const port = /^[0-9]+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError('invalid_config', 'ORCA_MCP_PORT must be a decimal integer between 1 and 65535.');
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
  if (publicUrl.pathname && publicUrl.pathname !== '/') {
    throw new ToolError('invalid_config', 'ORCA_MCP_PUBLIC_URL must use the root path (/).');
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
  const app = createMcpExpressApp({ host: httpConfig.host, allowedHosts });
  app.set('trust proxy', 1);

  const issuerUrl = new URL('/', httpConfig.publicUrl);
  const mcpUrl = new URL('/mcp', issuerUrl);
  const provider = new OwnerOAuthProvider({
    stateDir: config.stateDir,
    resource: mcpUrl,
    ownerPassphrase: httpConfig.ownerPassphrase,
    staticBearerToken: httpConfig.staticBearerToken,
    staticClient: httpConfig.staticClient,
  });

  app.get('/healthz', (_req: IncomingMessage, res: JsonResponse) => {
    res.json({
      ok: true,
      service: 'orca-local-mcp',
      version: packageMetadata.version,
      transport: 'streamable-http',
    });
  });

  app.use(mcpAuthRouter({
    provider,
    issuerUrl,
    resourceServerUrl: mcpUrl,
    scopesSupported: [ORCA_SCOPE],
    resourceName: 'Orca MCP',
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }));

  app.get('/.well-known/oauth-protected-resource', (_req: IncomingMessage, res: JsonResponse) => {
    res.json({
      resource: mcpUrl.href,
      authorization_servers: [issuerUrl.href],
      scopes_supported: [ORCA_SCOPE],
      resource_name: 'Orca MCP',
    });
  });

  app.post('/oauth/approve', (req: IncomingMessage, res: ServerResponse) => {
    void provider.handleApprove(req, res);
  });

  const bearerAuth = requireBearerAuth({
    verifier: provider,
    expectedResource: mcpUrl,
    requiredScopes: [ORCA_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  app.post('/mcp', bearerAuth, async (req: McpRequest, res: JsonResponse) => {
    const server = createServer(config, shutdown);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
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

  app.get('/mcp', bearerAuth, (_req: IncomingMessage, res: JsonResponse) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint.' },
      id: null,
    });
  });

  app.delete('/mcp', bearerAuth, (_req: IncomingMessage, res: JsonResponse) => {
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
    const { host, port } = httpConfig;
    const server = app.listen(port, host, (error?: NodeJS.ErrnoException) => {
      if (error) {
        reject(new ToolError('http_bind_failed', `Orca MCP failed to bind ${host}:${port} (${error.code ?? error.message}).`));
        return;
      }
      resolve(server);
    });
  });
}
