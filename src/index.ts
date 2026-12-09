#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ToolError } from './execution.js';
import { httpConfigFromEnvironment, startHttpServer } from './http.js';
import { configFromEnvironment } from './orca.js';
import { createServer } from './server.js';

try {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new ToolError('unsupported_platform', 'Orca MCP requires macOS or Linux.');
  }
  const shutdown = new AbortController();
  const config = configFromEnvironment();
  const transportMode = process.env.ORCA_MCP_TRANSPORT?.trim() || 'stdio';

  if (transportMode === 'http') {
    const httpConfig = httpConfigFromEnvironment();
    const httpServer = await startHttpServer(config, httpConfig, shutdown.signal);
    const close = () => {
      shutdown.abort();
      httpServer.close();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    process.stderr.write(`Orca MCP listening on http://${httpConfig.host}:${httpConfig.port}/mcp\n`);
  } else if (transportMode === 'stdio') {
    const server = createServer(config, shutdown.signal);
    const transport = new StdioServerTransport();
    const close = () => {
      shutdown.abort();
      void server.close().catch(() => { process.exitCode = 1; });
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    process.stdin.once('end', close);
    await server.connect(transport);
  } else {
    throw new ToolError('invalid_config', 'ORCA_MCP_TRANSPORT must be "stdio" or "http".');
  }
} catch (error) {
  process.stderr.write((error instanceof ToolError ? error.message : 'Orca MCP failed to start.') + '\n');
  process.exitCode = 1;
}
