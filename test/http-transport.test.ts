import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { startHttpServer } from '../src/http.js';

const STATIC_TOKEN = 'test-transport-bearer';
const CLIENT_INFO = { name: 'orca-mcp-transport-test', version: '0.0.0' };
const MCP_HEADERS = {
  Authorization: `Bearer ${STATIC_TOKEN}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};
const TOOL_CONTENT_LIMIT = 1_048_576;
const HTTP_BODY_LIMIT = 13 * 1024 * 1024;

let buildDir: string;
let home: string;
const cleanup: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  const dependencies = fileURLToPath(new URL('../node_modules', import.meta.url));
  const tsconfig = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
  buildDir = await mkdtemp(join(tmpdir(), 'orca-mcp-test-build-'));
  await symlink(dependencies, join(buildDir, 'node_modules'), 'dir');
  await writeFile(join(buildDir, 'package.json'), '{"type":"module"}');
  await promisify(execFile)(process.execPath, [join(dependencies, 'typescript/bin/tsc'), '-p', tsconfig, '--outDir', buildDir]);
}, 30_000);

afterAll(async () => {
  if (buildDir) await rm(buildDir, { recursive: true, force: true });
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'orca-mcp-transport-'));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

async function bootHttp() {
  const shutdown = new AbortController();
  const server = await startHttpServer({
    home,
    stateDir: join(home, 'state'),
    orcaBin: join(home, 'unused-orca'),
    env: { HOME: home, PATH: '/usr/bin:/bin', USER: 'test', TMPDIR: home },
  }, {
    host: '127.0.0.1',
    port: 0,
    publicUrl: new URL('http://127.0.0.1'),
    ownerPassphrase: 'test-owner-passphrase',
    staticBearerToken: STATIC_TOKEN,
  }, shutdown.signal);
  cleanup.push(async () => {
    shutdown.abort();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  return { url: new URL(`http://127.0.0.1:${address.port}/mcp`), shutdown };
}

async function connectHttp(url: URL) {
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: MCP_HEADERS } });
  const client = new Client(CLIENT_INFO);
  cleanup.push(() => client.close());
  await client.connect(transport);
  return client;
}

async function connectStdio() {
  const client = new Client(CLIENT_INFO);
  cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(buildDir, 'index.js')],
    env: {
      HOME: home,
      ORCA_MCP_HOME: home,
      ORCA_MCP_STATE_DIR: join(home, 'stdio-state'),
      ORCA_MCP_ORCA_BIN: join(home, 'unused-orca'),
      ORCA_MCP_TRANSPORT: 'stdio',
    },
  }));
  return client;
}

test('writes byte-for-byte at 200 KiB and the tool limit over HTTP and stdio', async () => {
  const { url } = await bootHttp();
  const http = await connectHttp(url);
  const stdio = await connectStdio();
  const mixed = '多字節🙂\t\n"\\';
  const maxContent = mixed + '\0'.repeat(TOOL_CONTENT_LIMIT - [...mixed].length);
  expect(Buffer.byteLength(JSON.stringify(maxContent))).toBeGreaterThan(5 * 1024 * 1024);

  for (const [size, content] of [['200k', 'a'.repeat(200 * 1024)], ['max', maxContent]] as const) {
    const expected = Buffer.from(content, 'utf8');
    for (const [name, client] of [['http', http], ['stdio', stdio]] as const) {
      const path = join(home, `${name}-${size}.txt`);
      const result = await client.callTool({ name: 'orca_write_file', arguments: { path, content } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ bytesWritten: expected.length });
      expect((await readFile(path)).equals(expected)).toBe(true);

      if (size === 'max') {
        const invalid = await client.callTool({
          name: 'orca_write_file',
          arguments: { path, content: maxContent + 'x', append: true },
        });
        expect(invalid.isError).toBe(true);
        expect(invalid.content).toEqual([expect.objectContaining({ text: expect.stringContaining('1048576') })]);
        expect((await readFile(path)).equals(expected)).toBe(true);
      }
    }
  }
}, 15_000);

test('accepts a fully escaped write at the tool limit over HTTP', async () => {
  const { url } = await bootHttp();
  const path = join(home, 'escaped.txt');
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'orca_write_file', arguments: { path, content: 'CONTENT_PLACEHOLDER' } },
  }).replace('CONTENT_PLACEHOLDER', '\\ud83d\\ude42'.repeat(TOOL_CONTENT_LIMIT));
  expect(Buffer.byteLength(body)).toBeGreaterThan(12 * 1024 * 1024);
  const res = await fetch(url, { method: 'POST', headers: MCP_HEADERS, body });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('"bytesWritten":4194304');
  expect((await readFile(path)).equals(Buffer.from('🙂'.repeat(TOOL_CONTENT_LIMIT)))).toBe(true);
});

test('returns a JSON-RPC 413 without creating or appending to files', async () => {
  const { url } = await bootHttp();
  const existing = join(home, 'existing.txt');
  const missing = join(home, 'missing.txt');
  await writeFile(existing, 'before');
  const content = '\0'.repeat(TOOL_CONTENT_LIMIT);
  for (const path of [existing, missing]) {
    const body = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'orca_write_file', arguments: { path, content, append: true } },
    });
    const padded = body + ' '.repeat(HTTP_BODY_LIMIT + 1 - Buffer.byteLength(body));
    expect(Buffer.byteLength(padded)).toBe(HTTP_BODY_LIMIT + 1);
    const res = await fetch(url, { method: 'POST', headers: MCP_HEADERS, body: padded });
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({
      jsonrpc: '2.0', id: null,
      error: { code: -32000, message: `Payload Too Large: Request body must not exceed ${HTTP_BODY_LIMIT} bytes` },
    });
  }
  expect(await readFile(existing, 'utf8')).toBe('before');
  await expect(readFile(missing)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('keeps the OAuth approval form limit at 16 KiB', async () => {
  const { url } = await bootHttp();
  const body = 'padding=' + 'x'.repeat(16 * 1024 - 'padding='.length);
  for (const [form, message] of [
    [body, 'Authorization session expired or invalid. Restart from your MCP client.'],
    [body + 'x', 'Invalid authorization submission.'],
  ]) {
    const res = await fetch(new URL('/oauth/approve', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(message);
  }
});
