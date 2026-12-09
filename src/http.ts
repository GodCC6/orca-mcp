import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CancelledNotificationSchema, isInitializeRequest, isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse,
} from '@modelcontextprotocol/sdk/types.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import packageMetadata from '../package.json' with { type: 'json' };
import { ToolError } from './execution.js';
import { elapsedMs, logEvent, rpcErrorReason, rpcMethodCategory } from './log.js';
import type { HttpMethod, RpcMethod } from './log.js';
import { ORCA_SCOPE, OwnerOAuthProvider } from './oauth.js';
import type { Config } from './orca.js';
import { createServer } from './server.js';

// Zod allows 1,048,576 code points. An astral code point can take 12 bytes as
// two JSON escapes. Leave 1 MiB for the remaining arguments and RPC envelope.
const MCP_BODY_LIMIT = 13 * 1024 * 1024;

// Correlation ids are generated here and never taken from the caller. The maps
// stay in memory and are never logged; only the ids they hand out are.
type HttpTrace = { requestId: string; startedAt: number };
type PendingCall = { callId: string; method: RpcMethod; startedAt: number; reachedHandler: boolean };

const httpTraces = new WeakMap<Request, HttpTrace>();

function requestKey(id: RequestId): string {
  return typeof id === 'number' ? 'n' + id : 's' + id;
}

function httpMethodCategory(method: string | undefined): HttpMethod {
  switch (method) {
    case 'POST':
    case 'GET':
    case 'DELETE':
      return method;
    default:
      return 'OTHER';
  }
}

function bodyErrorType(error: unknown): string | undefined {
  if (error instanceof Error && 'type' in error && typeof error.type === 'string') return error.type;
  return undefined;
}

const mcpBodyError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error);
  const type = bodyErrorType(error);
  if (type === 'entity.too.large') {
    res.status(413).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: `Payload Too Large: Request body must not exceed ${MCP_BODY_LIMIT} bytes` },
      id: null,
    });
    return;
  }
  if (type === 'entity.parse.failed') {
    // Answer with a JSON-RPC parse error instead of handing the raw body to the
    // Express default handler, which would write it to stderr.
    res.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Parse error: Request body must be valid JSON.' },
      id: null,
    });
    return;
  }
  next(error);
};

// Anything else on /mcp still gets a protocol-shaped answer and no stack trace
// containing request data. A dead socket gets nothing.
const mcpFailure: ErrorRequestHandler = (_error, _req, res, _next) => {
  if (res.headersSent || res.destroyed) return;
  res.status(500).json({
    jsonrpc: '2.0',
    error: { code: -32603, message: 'Internal server error' },
    id: null,
  });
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
  const app = express();

  // Arrival runs before host validation, auth and body parsing so a request that
  // is rejected early is still visible. Exactly one terminal line follows it.
  app.use('/mcp', (req, res, next) => {
    const trace: HttpTrace = { requestId: randomUUID(), startedAt: performance.now() };
    httpTraces.set(req, trace);
    res.setHeader('X-Request-Id', trace.requestId);
    logEvent({ event: 'http_request', requestId: trace.requestId, method: httpMethodCategory(req.method) });
    let logged = false;
    const finish = () => {
      if (logged) return;
      logged = true;
      const completed = res.writableFinished;
      logEvent({
        event: 'http_finish',
        requestId: trace.requestId,
        outcome: completed ? 'finished' : 'disconnected',
        // A status is reported only when it was delivered; a close before that is no status at all.
        status: completed ? res.statusCode : null,
        headersSent: res.headersSent,
        durationMs: elapsedMs(trace.startedAt),
      });
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  });

  app.use(hostHeaderValidation(allowedHosts));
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

  app.get('/healthz', (_req, res) => {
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

  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: mcpUrl.href,
      authorization_servers: [issuerUrl.href],
      scopes_supported: [ORCA_SCOPE],
      resource_name: 'Orca MCP',
    });
  });

  app.post('/oauth/approve', (req, res) => {
    void provider.handleApprove(req, res);
  });

  const bearerAuth = requireBearerAuth({
    verifier: provider,
    expectedResource: mcpUrl,
    requiredScopes: [ORCA_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  const runningTools = new Map<string, (reason?: string) => void>();
  app.post('/mcp', bearerAuth, express.json({ limit: MCP_BODY_LIMIT }), mcpBodyError, async (req: Request, res: Response) => {
    if (res.destroyed) return;

    const requestId = httpTraces.get(req)?.requestId ?? 'unattributed';
    const sessionId = req.get('Mcp-Session-Id');
    const clientId = req.auth?.clientId;
    const toolKey = (id: RequestId) => sessionId && clientId ? JSON.stringify([clientId, sessionId, id]) : undefined;
    const pendingReplies = new Set<RequestId>();
    const cancelledReplies = new Set<RequestId>();
    // One HTTP request may carry several RPCs, including a concurrent batch.
    const pendingCalls = new Map<string, PendingCall>();
    let ordinal = 0;
    const nextCallId = () => {
      ordinal += 1;
      return 'c' + String(ordinal);
    };
    const server = createServer(config, shutdown, {
      runToolRequest: async (id, signal, run) => {
        const key = toolKey(id);
        if (!key || signal.aborted) return await run(signal);
        if (runningTools.has(key)) throw new ToolError('duplicate_request', 'This request ID is already in use in this MCP session.');

        const controller = new AbortController();
        const cancel = (reason?: string) => {
          cancelledReplies.add(id);
          controller.abort(reason);
        };
        runningTools.set(key, cancel);
        const release = () => {
          if (runningTools.get(key) === cancel) runningTools.delete(key);
        };
        signal.addEventListener('abort', release, { once: true });
        try {
          return await run(AbortSignal.any([signal, controller.signal]));
        } finally {
          release();
          signal.removeEventListener('abort', release);
        }
      },
      trace: id => {
        const pending = pendingCalls.get(requestKey(id));
        if (pending) pending.reachedHandler = true;
        return { transport: 'http', requestId, callId: pending?.callId };
      },
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      maxRequestBodySize: MCP_BODY_LIMIT,
    });
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      const isReply = isJSONRPCErrorResponse(message) || isJSONRPCResultResponse(message);
      const replyId = isReply ? message.id : null;
      if (isReply) {
        const pending = replyId === null || replyId === undefined ? undefined : pendingCalls.get(requestKey(replyId));
        if (replyId !== null && replyId !== undefined) pendingCalls.delete(requestKey(replyId));
        // A tools/call answered without a tool_start never reached a handler, which is
        // how the SDK reports invalid arguments or an unknown tool.
        const rejected = !isJSONRPCErrorResponse(message) && pending?.method === 'tools/call' && !pending.reachedHandler;
        logEvent({
          event: 'rpc_done',
          requestId,
          callId: pending?.callId ?? null,
          method: pending?.method ?? 'other',
          outcome: isJSONRPCErrorResponse(message) ? 'error' : rejected ? 'rejected' : 'result',
          ...(isJSONRPCErrorResponse(message) ? { reason: rpcErrorReason(message.error.code) } : {}),
          durationMs: pending ? elapsedMs(pending.startedAt) : undefined,
        });
      }
      if (replyId === null || replyId === undefined) return await send(message, options);
      if (!cancelledReplies.has(replyId)) await send(message, options);
      pendingReplies.delete(replyId);
      if (pendingReplies.size === 0) {
        // The SDK cannot finish the stream while it still expects cancelled replies.
        for (const id of cancelledReplies) transport.closeSSEStream(id);
      }
    };
    const cleanup = () => {
      res.removeListener('close', cleanup);
      void server.close().catch(() => {});
    };
    res.once('close', cleanup);
    try {
      await server.connect(transport);
      if (res.destroyed) return;
      const onMessage = transport.onmessage;
      transport.onmessage = (message, extra) => {
        if (isJSONRPCRequest(message)) {
          pendingReplies.add(message.id);
          const method = rpcMethodCategory(message.method);
          const callId = nextCallId();
          pendingCalls.set(requestKey(message.id), { callId, method, startedAt: performance.now(), reachedHandler: false });
          logEvent({ event: 'rpc_request', requestId, callId, method });
        } else if (isJSONRPCNotification(message)) {
          logEvent({ event: 'rpc_request', requestId, callId: nextCallId(), method: rpcMethodCategory(message.method) });
        }
        if ('method' in message && message.method === 'initialize' && isInitializeRequest(message)) {
          // The session ID correlates POSTs without retaining an idle SDK server.
          res.setHeader('Mcp-Session-Id', randomUUID());
        }
        if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
          const notification = CancelledNotificationSchema.safeParse(message);
          if (notification.success && notification.data.params.requestId !== undefined) {
            const key = toolKey(notification.data.params.requestId);
            const cancel = key ? runningTools.get(key) : undefined;
            if (cancel) {
              cancel(notification.data.params.reason);
              return;
            }
          }
        }
        onMessage?.(message, extra);
      };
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

  app.use('/mcp', mcpFailure);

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
