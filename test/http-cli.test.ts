import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const listening = 'Orca MCP listening';
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(root, 'node_modules', '.orca-mcp-cli-'));
  await copyFile(join(root, 'package.json'), join(scratch, 'package.json'));
  await promisify(execFile)(process.execPath, ['node_modules/typescript/bin/tsc', '--outDir', join(scratch, 'dist')], {
    cwd: root,
    timeout: 25_000,
  });
}, 30_000);

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function startCli(overrides: NodeJS.ProcessEnv, timeout = 4_000) {
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: scratch,
    env: {
      ORCA_MCP_TRANSPORT: 'http',
      ORCA_MCP_HOST: host,
      ORCA_MCP_PUBLIC_URL: 'http://127.0.0.1',
      ORCA_MCP_OWNER_PASSPHRASE: 'test-owner-passphrase',
      ORCA_MCP_HOME: scratch,
      ORCA_MCP_STATE_DIR: join(scratch, 'state'),
      ...overrides,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout,
    killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  onTestFinished(async () => {
    child.kill('SIGKILL');
    await exit;
  });
  return { child, exit, stderr: () => stderr };
}

test.each([
  [{ ORCA_MCP_PORT: '8788.5' }, /ORCA_MCP_PORT/],
  [{ ORCA_MCP_PUBLIC_URL: 'https://mcp.example.test/orca' }, /ORCA_MCP_PUBLIC_URL.*root path/],
  [{ ORCA_MCP_PUBLIC_URL: 'https://mcp.example.test/orca/' }, /ORCA_MCP_PUBLIC_URL.*root path/],
])('rejects HTTP CLI configuration %j before listening', async (overrides, diagnostic) => {
  const cli = startCli(overrides);
  expect(await cli.exit).toEqual({ code: 1, signal: null });
  expect(cli.stderr()).toMatch(diagnostic);
  expect(cli.stderr()).not.toContain(listening);
});

test('reports an occupied port and starts cleanly after the port is released', async () => {
  const holder = createServer((_req, res) => res.end('reserved'));
  onTestFinished(() => new Promise<void>(resolve => holder.close(() => resolve())));
  holder.listen(0, host);
  await once(holder, 'listening');
  const address = holder.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
  const { port } = address;
  const url = 'http://' + host + ':' + port;

  const failed = startCli({ ORCA_MCP_PORT: String(port) });
  expect(await failed.exit).toEqual({ code: 1, signal: null });
  expect(failed.stderr()).toContain(host + ':' + port);
  expect(failed.stderr()).toContain('EADDRINUSE');
  expect(failed.stderr()).not.toContain(listening);
  expect(await (await fetch(url)).text()).toBe('reserved');

  await new Promise<void>((resolve, reject) => holder.close(error => error ? reject(error) : resolve()));
  const restarted = startCli({ ORCA_MCP_PORT: String(port) });
  await vi.waitFor(() => expect(restarted.stderr()).toContain(listening));
  const health = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(1_000) });
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ ok: true });

  restarted.child.kill('SIGTERM');
  expect(await restarted.exit).toEqual({ code: 0, signal: null });
  expect(restarted.stderr().match(/Orca MCP listening/g)).toHaveLength(1);
});

async function diagnosticServer(overrides: NodeJS.ProcessEnv = {}) {
  const holder = createServer();
  holder.listen(0, host);
  await once(holder, 'listening');
  const address = holder.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
  await new Promise<void>((resolve, reject) => holder.close(error => error ? reject(error) : resolve()));
  const token = 'private-test-bearer';
  const cli = startCli({ ORCA_MCP_PORT: String(address.port), ORCA_MCP_BEARER_TOKEN: token, ...overrides }, 15_000);
  await vi.waitFor(() => expect(cli.stderr()).toContain(listening));
  const url = `http://${host}:${address.port}/mcp`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const records = () => cli.stderr().split('\n').slice(0, -1).filter(line => line.startsWith('{'))
    .map(line => z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
  return { url, headers, token, records, stderr: cli.stderr };
}

test('correlates HTTP, MCP and command outcomes without logging private input or output', async () => {
  const server = await diagnosticServer();
  const secret = 'private-diagnostics-canary';
  async function send(body: string, authenticated = true) {
    const response = await fetch(`${server.url}?q=${secret}`, {
      method: 'POST',
      headers: { ...server.headers, authorization: authenticated ? server.headers.authorization : `Bearer ${secret}`, 'x-request-id': secret },
      body,
    });
    await response.text();
    const id = response.headers.get('x-request-id');
    expect(id).toEqual(expect.stringMatching(/^[a-f0-9-]{36}$/));
    return { status: response.status, id };
  }
  function tool(name: string, args: object, id = secret) {
    return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
  }
  const denied = await send('{}', false);
  const badJson = await send(`{"${secret}":`);
  const batch = await send(JSON.stringify([
    tool('orca_exec', { command: `printf ${secret}; exit 7` }),
    tool('orca_read_file', { path: `\0${secret}` }, 'read'),
  ]));
  const invalidArgs = await send(JSON.stringify(tool('orca_exec', { command: 42 })));
  expect([denied.status, badJson.status, batch.status, invalidArgs.status]).toEqual([401, 400, 200, 200]);
  expect(new Set([denied.id, badJson.id, batch.id, invalidArgs.id]).size).toBe(4);
  const events = (id: string | null) => server.records().filter(row => row.requestId === id);
  await vi.waitFor(() => expect(events(invalidArgs.id)).toContainEqual(expect.objectContaining({ event: 'http_finish' })));
  for (const { id, status } of [denied, badJson, batch, invalidArgs]) {
    expect(events(id)[0]).toMatchObject({ event: 'http_request' });
    expect(events(id).filter(row => row.event === 'http_finish')).toEqual([
      expect.objectContaining({ status, durationMs: expect.any(Number) }),
    ]);
  }
  expect(events(denied.id).some(row => row.event === 'tool_start')).toBe(false);
  expect(events(batch.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: 'tool_end', tool: 'orca_exec', exitCode: 7 }),
    expect.objectContaining({ event: 'tool_end', tool: 'orca_read_file', errorCode: 'invalid_input', errorSource: 'server' }),
  ]));
  expect(events(invalidArgs.id)).toContainEqual(expect.objectContaining({ event: 'rpc_done', outcome: 'rejected' }));
  expect(events(invalidArgs.id).some(row => row.event === 'tool_start')).toBe(false);
  expect(server.stderr()).not.toContain(secret);
  expect(server.stderr()).not.toContain(server.token);
});

test.each([
  { code: 'private_upstream_error', logged: 'unrecognized_error' },
  { code: 'POLICY_DECISION_DENY', logged: 'POLICY_DECISION_DENY' },
])('identifies a downstream $code while keeping its message private', async ({ code, logged }) => {
  const marker = 'private upstream error message';
  const executable = join(scratch, 'orca-test-error');
  const envelope = { ok: false, error: { code, message: marker } };
  await writeFile(executable, `#!${process.execPath}\nconsole.log(JSON.stringify(${JSON.stringify(envelope)}));`, { mode: 0o700 });
  const server = await diagnosticServer({ ORCA_MCP_ORCA_BIN: executable });
  const res = await fetch(server.url, {
    method: 'POST', headers: server.headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'orca_worktrees', arguments: {} } }),
  });
  expect(await res.text()).toContain(marker);
  await vi.waitFor(() => expect(server.records()).toContainEqual(expect.objectContaining({
    event: 'tool_end', tool: 'orca_worktrees', errorSource: 'orca_cli', errorCode: logged,
  })));
  expect(server.stderr()).not.toContain('private_upstream_error');
  expect(server.stderr()).not.toContain(marker);
});

test('keeps stdio protocol output separate from tool diagnostics', async () => {
  const client = new Client({ name: 'stdio-diagnostics', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(scratch, 'dist/index.js')],
    env: { ORCA_MCP_TRANSPORT: 'stdio', ORCA_MCP_HOME: scratch },
    stderr: 'pipe',
  });
  onTestFinished(() => client.close());
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  await client.connect(transport);
  const result = await client.callTool({ name: 'orca_exec', arguments: { command: 'printf private-stdio-output' } });
  expect(result.structuredContent).toMatchObject({ stdout: 'private-stdio-output', exitCode: 0 });
  await vi.waitFor(() => expect(stderr).toContain('tool_end'));
  expect(stderr).not.toContain('private-stdio-output');
});

test('records an interrupted HTTP upload once, before tool execution', async () => {
  const server = await diagnosticServer();
  const req = request(server.url, { method: 'POST', headers: { ...server.headers, 'content-length': '200' } });
  req.on('error', () => {});
  onTestFinished(() => { req.destroy(); });
  req.write('{');
  await vi.waitFor(() => expect(server.records()).toContainEqual(expect.objectContaining({ event: 'http_request' })));
  req.destroy();
  await vi.waitFor(() => expect(server.records()).toContainEqual(expect.objectContaining({ event: 'http_finish' })));
  const records = server.records();
  expect(records.map(row => row.event)).toEqual(['http_request', 'http_finish']);
  expect(records[1]?.requestId).toBe(records[0]?.requestId);
  expect(records[1]?.outcome).toBe('disconnected');
  expect(records[1]?.status).toBe(records[1]?.headersSent ? 400 : null);
});
