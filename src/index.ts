#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ToolError } from './execution.js';
import { configFromEnvironment } from './orca.js';
import { createServer } from './server.js';

try {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new ToolError('unsupported_platform', 'Orca MCP requires macOS or Linux.');
  }
  const shutdown = new AbortController();
  const server = createServer(configFromEnvironment(), shutdown.signal);
  const transport = new StdioServerTransport();
  const close = () => {
    shutdown.abort();
    void server.close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  process.stdin.once('end', close);
  await server.connect(transport);
} catch (error) {
  process.stderr.write((error instanceof ToolError ? error.message : 'Orca MCP failed to start.') + '\n');
  process.exitCode = 1;
}
