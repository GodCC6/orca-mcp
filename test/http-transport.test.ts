import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CancelledNotificationSchema, JSONRPCRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';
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
  await copyFile(new URL('../package.json', import.meta.url), join(buildDir, 'package.json'));
  await promisify(execFile)(process.execPath, [
    join(dependencies, 'typescript/bin/tsc'), '-p', tsconfig, '--noCheck', '--outDir', join(buildDir, 'dist'),
  ]);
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

async function connectHttp(url: URL, options: Pick<StreamableHTTPClientTransportOptions, 'fetch'> = {}) {
  const transport = new StreamableHTTPClientTransport(url, { ...options, requestInit: { headers: MCP_HEADERS } });
  const client = new Client(CLIENT_INFO);
  cleanup.push(() => client.close());
  await client.connect(transport);
  return { client, transport };
}

async function connectStdio() {
  const client = new Client(CLIENT_INFO);
  cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(buildDir, 'dist', 'index.js')],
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

test('uses the SDK normally when GET and DELETE return 405 for a synthetic session', async () => {
  const { url } = await bootHttp();
  const methods: Array<{ method: string; sessionId: string | null; status: number; allow: string | null }> = [];
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: MCP_HEADERS },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      const method = init?.method;
      if (method === 'GET' || method === 'DELETE') {
        methods.push({
          method,
          sessionId: new Headers(init?.headers).get('Mcp-Session-Id'),
          status: response.status,
          allow: response.headers.get('Allow'),
        });
      }
      return response;
    },
  });
  const client = new Client(CLIENT_INFO);
  const sdkErrors: Error[] = [];
  client.onerror = error => sdkErrors.push(error);
  cleanup.push(() => client.close());
  await client.connect(transport);

  const sessionId = transport.sessionId;
  expect(sessionId).toBeTruthy();
  const get = { method: 'GET', sessionId, status: 405, allow: 'POST' };
  await expect.poll(() => methods).toEqual([get]);
  expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({ name: 'orca_exec' }));

  await transport.terminateSession();
  expect(methods).toEqual([get, { ...get, method: 'DELETE' }]);
  expect(transport.sessionId).toBeUndefined();
  expect(sdkErrors).toEqual([]);
});

test('writes byte-for-byte at 200 KiB and the tool limit over HTTP and stdio', async () => {
  const { url } = await bootHttp();
  const { client: http } = await connectHttp(url);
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

const TOOL_TIMEOUT = 8_000;
const FINISH_DELAY = 1_800;
const Pids = z.object({ parent: z.number().int().positive(), child: z.number().int().positive() });
const execFileAsync = promisify(execFile);

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function markerTool(label: string) {
  const cwd = join(home, label);
  const fixture = fileURLToPath(new URL('./fixtures/exec-markers.mjs', import.meta.url));
  const command = `exec ${shellQuote(process.execPath)} ${shellQuote(fixture)} ${FINISH_DELAY}`;
  await mkdir(cwd);
  return { name: 'orca_exec', arguments: { command, cwd, timeoutMs: TOOL_TIMEOUT } };
}

async function waitForStart(cwd: string) {
  async function readStart() {
    return Pids.parse(JSON.parse(await readFile(join(cwd, 'started.json'), 'utf8')));
  }
  await expect.poll(async () => readStart(), { timeout: 3_000 }).toMatchObject({
    parent: expect.any(Number), child: expect.any(Number),
  });
  return { cwd, pids: await readStart() };
}

async function execWithMarkers(client: Client, label: string, signal?: AbortSignal) {
  const tool = await markerTool(label);
  const outcome = client.callTool(tool, undefined, { signal }).then(result => ({ result }), (error: unknown) => ({ error }));
  return { ...await waitForStart(tool.arguments.cwd), outcome };
}

async function isRunning(pid: number) {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-o', 'stat=', '-p', String(pid)]);
    return stdout.trim() !== '' && !stdout.trim().startsWith('Z');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return false;
    throw error;
  }
}

async function expectStopped(run: Awaited<ReturnType<typeof waitForStart>>) {
  await expect.poll(async () => Promise.all([
    isRunning(run.pids.parent), isRunning(run.pids.child),
  ]), { timeout: 1_200 }).toEqual([false, false]);
  await delay(FINISH_DELAY);
  for (const marker of ['finished', 'child-finished']) {
    await expect(readFile(join(run.cwd, marker))).rejects.toMatchObject({ code: 'ENOENT' });
  }
}

async function observeHttp(url: URL) {
  const calls: RequestId[] = [];
  const cancellations: Array<{ id?: RequestId; status: number }> = [];
  const connection = await connectHttp(url, {
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method !== 'POST' || typeof init.body !== 'string') return response;
      const message: unknown = JSON.parse(init.body);
      const call = JSONRPCRequestSchema.safeParse(message);
      if (call.success && call.data.method === 'tools/call') calls.push(call.data.id);
      const cancellation = CancelledNotificationSchema.safeParse(message);
      if (cancellation.success) cancellations.push({ id: cancellation.data.params.requestId, status: response.status });
      return response;
    },
  });
  return { ...connection, calls, cancellations };
}

test('cancels only the originating SDK client when clients share a bearer and request ID', async () => {
  const { url } = await bootHttp();
  const first = await observeHttp(url);
  const second = await observeHttp(url);
  const sdkErrors: Error[] = [];
  first.client.onerror = error => sdkErrors.push(error);
  const abort = new AbortController();
  const [cancelled, kept] = await Promise.all([
    execWithMarkers(first.client, 'cancelled', abort.signal),
    execWithMarkers(second.client, 'kept'),
  ]);
  expect(first.calls).toHaveLength(1);
  expect(first.calls).toEqual(second.calls);
  const [id] = first.calls;
  if (id === undefined) throw new Error('Expected the SDK to send a request ID');

  abort.abort('cancel from first client');
  await expect(cancelled.outcome).resolves.toMatchObject({ error: { message: expect.stringContaining('cancel from first client') } });
  await expect.poll(() => first.cancellations).toEqual([{ id, status: 202 }]);
  await expectStopped(cancelled);
  await expect(kept.outcome).resolves.toMatchObject({ result: { structuredContent: { exitCode: 0 } } });
  expect(await readFile(join(kept.cwd, 'finished'), 'utf8')).toBe('done');
  expect(await readFile(join(kept.cwd, 'child-finished'), 'utf8')).toBe('done');
  expect(first.transport.sessionId).toBeTruthy();
  expect(first.transport.sessionId).not.toBe(second.transport.sessionId);
  expect(sdkErrors).toEqual([]);

  await second.transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
  expect(second.cancellations).toEqual([{ id, status: 202 }]);
  expect((await second.client.listTools()).tools).toContainEqual(expect.objectContaining({ name: 'orca_exec' }));
}, 10_000);

test('finishes a batch response after cancelling request ID zero', async () => {
  const { url } = await bootHttp();
  const { transport } = await connectHttp(url);
  const sessionId = transport.sessionId;
  if (!sessionId) throw new Error('Expected a session ID from initialization');
  const [first, second] = await Promise.all([markerTool('batch-cancel'), markerTool('batch-keep')]);
  const response = fetch(url, {
    method: 'POST',
    headers: { ...MCP_HEADERS, 'Mcp-Session-Id': sessionId },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 0, method: 'tools/call', params: first },
      { jsonrpc: '2.0', id: 'keep', method: 'tools/call', params: second },
    ]),
  });
  const [cancelled] = await Promise.all([waitForStart(first.arguments.cwd), waitForStart(second.arguments.cwd)]);
  await transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } });
  const res = await response;
  expect(res.status).toBe(200);
  const [replies] = await Promise.all([res.text(), expectStopped(cancelled)]);
  expect(replies).toContain('"id":"keep"');
  expect(replies).not.toContain('"id":0');
  expect(await readFile(join(second.arguments.cwd, 'finished'), 'utf8')).toBe('done');
}, 10_000);

test('stops the command and child when the HTTP client disconnects', async () => {
  const { url } = await bootHttp();
  const { client } = await connectHttp(url);
  const run = await execWithMarkers(client, 'disconnect');
  await client.close();
  await expect(run.outcome).resolves.toHaveProperty('error');
  await expectStopped(run);
}, 10_000);

test('stops the command and child at HTTP server shutdown', async () => {
  const { url, shutdown } = await bootHttp();
  const { client } = await connectHttp(url);
  const run = await execWithMarkers(client, 'shutdown');
  shutdown.abort();
  await expect(run.outcome).resolves.toMatchObject({
    result: { isError: true, content: [expect.objectContaining({ text: expect.stringContaining('cancelled') })] },
  });
  await expectStopped(run);
}, 10_000);

test('preserves SDK cancellation over stdio', async () => {
  const client = await connectStdio();
  const abort = new AbortController();
  const run = await execWithMarkers(client, 'stdio-cancel', abort.signal);
  abort.abort('cancel stdio');
  await expect(run.outcome).resolves.toMatchObject({ error: { message: expect.stringContaining('cancel stdio') } });
  await expectStopped(run);
}, 10_000);
