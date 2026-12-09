import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { configFromEnvironment } from '../src/orca.js';
import { createServer } from '../src/server.js';

const botWaitMs = 5_000;
const botTestTimeout = 10_000;

let home: string;
let worktree: string;
let executable: string;
let close: (() => Promise<void>) | undefined;

async function scenario(value: string) {
  await writeFile(join(home, 'scenario.json'), JSON.stringify({ scenario: value, worktree }));
}

async function connect(shutdown = new AbortController().signal) {
  await close?.();
  const server = createServer({
    home, orcaBin: executable, stateDir: join(home, 'mcp-state'),
    env: { HOME: home, USER: 'test', PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', TMPDIR: tmpdir() },
  }, shutdown);
  const client = new Client({ name: 'orca-mcp-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  close = async () => {
    await client.close();
    await server.close();
  };
  return {
    client,
    call: async (name: string, args: Record<string, unknown> = {}) => (
      CallToolResultSchema.parse(await client.callTool({ name, arguments: args }))
    ),
  };
}

function errorOf(result: CallToolResult) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const content = result.content[0];
  if (content?.type !== 'text') throw new Error('Expected an MCP text error');
  return JSON.parse(content.text).error;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'orca-mcp-test-'));
  worktree = join(home, 'worktree');
  await mkdir(worktree);
  executable = join(home, 'fixture-orca');
  const source = await readFile(new URL('./fixtures/orca.mjs', import.meta.url), 'utf8');
  await writeFile(executable, '#!' + process.execPath + '\n' + source);
  await chmod(executable, 0o755);
  await scenario('normal');
});

afterEach(async () => {
  await close?.();
  close = undefined;
  await rm(home, { recursive: true, force: true });
});

test('preserves full host PATH including Homebrew in configFromEnvironment', () => {
  const { env } = configFromEnvironment();
  expect(env.PATH).toContain('/opt/homebrew/bin');
  expect(env.PATH).toContain('/usr/local/bin');
});

test('reports malformed CLI JSON and offline runtime cleanly', async () => {
  await scenario('malformed');
  let { call } = await connect();
  expect(errorOf(await call('orca_bots')).code).toBe('invalid_orca_json');

  await scenario('offline');
  ({ call } = await connect());
  expect(errorOf(await call('orca_bots')).code).toBe('runtime_unavailable');
});

test('executes arbitrary commands via orca_exec in any local directory or worktree', async () => {
  const { call } = await connect();
  const direct = await call('orca_exec', { command: 'pwd && echo HELLO_ORCA', cwd: home });
  expect(direct.structuredContent).toMatchObject({
    environment: 'local',
    exitCode: 0,
    stdout: expect.stringContaining('HELLO_ORCA'),
  });

  const viaWorktree = await call('orca_exec', { command: 'pwd', selector: 'id:fixture::' + worktree });
  expect(viaWorktree.structuredContent).toMatchObject({
    environment: 'local',
    exitCode: 0,
    stdout: expect.stringMatching(/\/worktree\n$/),
  });
});

test('reads, writes, appends, and lists host files including symlinks and line ranges', async () => {
  const { call } = await connect();
  const written = await call('orca_write_file', { path: '~/notes/demo.txt', content: 'line1\nline2\nline3\n' });
  expect(written.structuredContent).toMatchObject({ environment: 'local', appended: false, bytesWritten: 18 });

  await call('orca_write_file', { path: '~/notes/demo.txt', content: 'line4\n', append: true });
  const ranged = await call('orca_read_file', { path: '~/notes/demo.txt', startLine: 2, endLine: 3 });
  expect(ranged.structuredContent).toMatchObject({ environment: 'local', text: 'line2\nline3', truncated: false });

  await symlink(join(home, 'notes', 'demo.txt'), join(worktree, 'linked.txt'));
  const linked = await call('orca_read_file', { selector: 'id:fixture::' + worktree, path: 'linked.txt' });
  expect(linked.structuredContent).toMatchObject({ text: 'line1\nline2\nline3\nline4\n', truncated: false });

  const listed = await call('orca_list_dir', { path: '~/notes' });
  expect(listed.structuredContent).toMatchObject({
    environment: 'local',
    truncated: false,
    entries: [{ name: 'demo.txt', type: 'file', size: 24 }],
  });

  await writeFile(join(worktree, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
  expect(errorOf(await call('orca_read_file', { selector: 'id:fixture::' + worktree, path: 'bin.dat' })).code).toBe('binary_file');
  expect(errorOf(await call('orca_read_file', { path: '~/notes' })).code).toBe('not_a_file');
});

test('recovers a lost Bot receipt after restart and surfaces deterministic rejections', async () => {
  await scenario('lost_response');
  const requestId = randomUUID();
  const input = { requestId, botId: 'fixture-bot', subject: 'Probe', message: 'Return a receipt.' };
  let { call } = await connect();
  expect((await call('orca_bot_send', input)).structuredContent).toMatchObject({ requestId, state: 'delivery_unknown', chatId: 'orca_session_id:bot-session-1' });
  ({ call } = await connect());
  const expected = { requestId, state: 'replied', text: 'Fixture reply', chatId: 'orca_session_id:bot-session-1' };
  expect((await call('orca_bot_wait', { requestId })).structuredContent).toMatchObject(expected);
  expect((await call('orca_bot_send', input)).structuredContent).toMatchObject({ requestId, state: 'accepted' });
  expect(errorOf(await call('orca_bot_send', { ...input, message: 'Different' })).code).toBe('request_conflict');
  expect(await readFile(join(home, 'sent.log'), 'utf8')).toBe(requestId + '\n');

  await scenario('send_rejected');
  ({ call } = await connect());
  const failedId = randomUUID();
  expect(errorOf(await call('orca_bot_send', { requestId: failedId, botId: 'fixture-bot', message: 'Fail cleanly.' })).code).toBe('session_not_found');
  expect(errorOf(await call('orca_bot_wait', { requestId: failedId })).code).toBe('request_not_found');
});

test.for([
  { name: 'an omitted subject', input: { message: 'Reply without subject.' } },
  {
    name: 'auth keywords in the subject',
    input: {
      subject: 'Fix --header Authorization: Bearer bug',
      message: 'Inspect --api-key handling.',
    },
  },
])('Bot send replies with $name', { timeout: botTestTimeout }, async ({ input }, { signal }) => {
  const { call } = await connect(signal);
  const reply = await call('orca_bot_send', { botId: 'fixture', ...input, waitMs: botWaitMs });
  expect(reply.structuredContent).toMatchObject({ state: 'replied', text: 'Fixture reply' });
});

test('Bot wait returns a pending question', { timeout: botTestTimeout }, async ({ signal }) => {
  await scenario('pending');
  const { call } = await connect(signal);
  const requestId = randomUUID();
  const sent = await call('orca_bot_send', { requestId, botId: 'fixture-bot', message: 'Ask for input.' });
  expect(sent.structuredContent).toMatchObject({ requestId, state: 'accepted' });
  const result = await call('orca_bot_wait', { requestId, waitMs: botWaitMs });
  expect(result.structuredContent).toMatchObject({ requestId, state: 'needs_you', text: 'Choose a color.' });
});

test('Bot wait times out without a matching reply', { timeout: botTestTimeout }, async ({ signal }) => {
  await scenario('unrelated');
  const { call } = await connect(signal);
  const requestId = randomUUID();
  const sent = await call('orca_bot_send', { requestId, botId: 'fixture-bot', message: 'Wait for a reply.' });
  expect(sent.structuredContent).toMatchObject({ requestId, state: 'accepted' });
  const result = await call('orca_bot_wait', { requestId, waitMs: 1_000 });
  expect(result.structuredContent).toMatchObject({ requestId, state: 'timeout' });
});

test('Bot wait returns cancelled while the fixture is in agent wait', { timeout: botTestTimeout }, async ({ signal }) => {
  await scenario('cancel_wait');
  const shutdown = new AbortController();
  const { call } = await connect(AbortSignal.any([signal, shutdown.signal]));
  const requestId = randomUUID();
  const sent = await call('orca_bot_send', { requestId, botId: 'fixture-bot', message: 'Wait then abort.' });
  expect(sent.structuredContent).toMatchObject({ requestId, state: 'accepted' });

  const ready = join(home, 'waiting-agent_req_' + requestId);
  try {
    const [result] = await Promise.all([
      call('orca_bot_wait', { requestId, waitMs: botWaitMs }),
      vi.waitFor(() => {
        expect(existsSync(ready), 'Bot cancellation fixture did not enter agent wait').toBe(true);
      }, { timeout: 4_000 }).then(() => shutdown.abort()),
    ]);
    expect(errorOf(result).code).toBe('cancelled');
  } finally {
    shutdown.abort();
  }
});

test('discovers capabilities, manages worktrees, and filters agent sessions with totalCount', async () => {
  const { call } = await connect();
  const normal = await call('orca_capabilities');
  expect(normal.structuredContent).toMatchObject({
    environment: 'local',
    orcaVersion: '1.4.296',
    workspaceScope: 'full_host_and_worktrees',
  });

  const listed = await call('orca_worktrees');
  expect(listed.structuredContent).toMatchObject({ totalCount: 1, truncated: false });
  const created = await call('orca_worktree_create', { repoId: 'fixture', name: 'feat-test', base: 'main', setup: 'run' });
  expect(created.structuredContent).toMatchObject({
    worktree: { repoId: 'fixture', name: 'feat-test', branch: 'main' },
  });

  const allSessions = await call('orca_agents', { view: 'sessions' });
  expect(allSessions.structuredContent).toMatchObject({ totalCount: 2, truncated: false });
  const filtered = await call('orca_agents', { view: 'sessions', query: 'Session 1' });
  expect(filtered.structuredContent).toMatchObject({
    totalCount: 1,
    truncated: false,
    agents: [{ orcaSessionId: 'orca_session_id:s1', title: 'Session 1' }],
  });
  const reqId = randomUUID();
  expect((await call('orca_agents', { view: 'wait', requestId: reqId })).structuredContent).toEqual({
    receipt: { requestId: reqId, state: 'timeout' },
  });
});

test('prefers home: true chat for inactive remote Bot and exposes 13 non-destructive tools with <=18s wait caps', async () => {
  const { client, call } = await connect();
  const { tools } = await client.listTools();
  expect(tools.length).toBe(13);
  expect(tools.every(tool => tool.annotations?.destructiveHint === false)).toBe(true);
  expect(tools.find(t => t.name === 'orca_bot_send')?.inputSchema?.properties?.waitMs).toMatchObject({ maximum: 18_000 });
  expect(tools.find(t => t.name === 'orca_bot_wait')?.inputSchema?.properties?.waitMs).toMatchObject({ maximum: 18_000 });
  expect(tools.find(t => t.name === 'orca_agents')?.inputSchema?.properties?.waitMs).toMatchObject({ maximum: 18_000 });

  const chats = await call('orca_bot_inspect', { botId: 'RemoteBotB', view: 'chats' });
  expect(chats.structuredContent).toMatchObject({ environment: 'remote-host', view: 'chats' });
  const work = await call('orca_bot_inspect', { botId: 'RemoteBotB', view: 'work' });
  expect(work.structuredContent).toMatchObject({ environment: 'remote-host', view: 'work' });
  const items = await call('orca_bot_inspect', { botId: 'RemoteBotB', view: 'items' });
  expect(items.structuredContent).toMatchObject({ environment: 'remote-host', view: 'items' });

  const woke = await call('orca_bot_send', {
    botId: 'RemoteBotB',
    message: 'Report status.',
    waitMs: 5_000,
  });
  expect(woke.structuredContent).toMatchObject({
    state: 'replied',
    environment: 'remote-host',
    chatId: 'orca_session_id:remotebotb-home-1',
    text: 'RemoteBotB home reply',
  });
});
