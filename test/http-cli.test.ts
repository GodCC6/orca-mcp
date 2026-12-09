import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const listening = 'Orca MCP listening';
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(root, 'node_modules', '.orca-mcp-cli-'));
  await writeFile(join(scratch, 'package.json'), JSON.stringify({ type: 'module' }));
  await promisify(execFile)(process.execPath, ['node_modules/typescript/bin/tsc', '--outDir', join(scratch, 'dist')], {
    cwd: root,
    timeout: 25_000,
  });
}, 30_000);

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function startCli(overrides: NodeJS.ProcessEnv) {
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
    timeout: 4_000,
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
