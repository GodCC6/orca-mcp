import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, RequestId, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import packageMetadata from '../package.json' with { type: 'json' };
import { botInspectOutput, botInspectView, botOutput, botProgress, botRequestId, BotRequests, inspectBot, listBots } from './bots.js';
import { OrcaCliError, ToolError } from './execution.js';
import { execHostCommand, execOutput, listDirOutput, listHostDir, readFileOutput, readHostFile, writeFileOutput, writeHostFile } from './host.js';
import { classifyToolError, elapsedMs, logEvent } from './log.js';
import { checkNoNul, cliWord, environmentSchema, Orca, sessionIdSchema } from './orca.js';
import type { Config } from './orca.js';
import {
  createWorktree, listRepositories, listWorktrees, repoId, repositoryOutput, showWorktree, worktreeOutput, worktreeSelector,
} from './worktree.js';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const localWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const delegatedWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const agent = z.object({
  orcaSessionId: z.string().optional(), kind: z.string(), agent: z.string().optional(),
  state: z.string().optional(), title: z.string().optional(), worktreeId: z.string().optional(),
});
const orcaAgent = agent.extend({
  orcaSessionId: z.string().nullish(), agent: z.string().nullish(), state: z.string().nullish(),
  title: z.string().nullish(), worktreeId: z.string().nullish(),
});
const installed = z.object({ id: cliWord, name: z.string(), default: z.boolean().optional() });
const history = z.object({
  orcaSessionId: z.string(), kind: z.string(), entries: z.array(z.json()),
  state: z.string().optional(), limited: z.boolean().optional(),
});
const jsonObject = z.record(z.string(), z.json());
const runtimeCapabilityNames = new Set([
  'agent.launch.v2', 'agent.launch.replay.v1', 'agent-session.current-requests.v1',
  'orchestration.contract.v1', 'worktree.create-idempotency.v1',
]);
const runtimeRequirements = {
  worktrees: { 'worktree ps': ['limit'], 'worktree show': ['worktree'], 'repo list': [] },
  worktreeCreate: { 'worktree create': ['setup', 'repo', 'no-parent'], 'repo show': ['repo'] },
  agents: { 'agent installed': [], 'agent list': [], 'agent read': ['limit'], 'agent wait': ['timeout'] },
  agentDispatch: { 'agent launch': ['worktree', 'prompt'], 'agent send': ['id', 'text'] },
  bots: { 'bot list': [], 'agent list': [], 'agent send': ['id', 'text'] },
  botInspect: { 'bot chats': ['bot'] },
  botWait: { 'agent read': ['limit'], 'agent wait': ['timeout'] },
};

function success(data: Record<string, unknown>): CallToolResult {
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

type RunToolRequest = <T>(id: RequestId, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

/** Server-generated ids that tie a tool call to the request that carried it. */
export type ToolTrace =
  | { transport: 'stdio' }
  | { transport: 'http'; requestId: string; callId?: string };

export type ServerOptions = {
  runToolRequest?: RunToolRequest;
  trace?: (requestId: RequestId) => ToolTrace;
};

function resultExitCode(result: object): number | undefined {
  if (!('exitCode' in result)) return undefined;
  const { exitCode } = result;
  return typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : undefined;
}

export function createServer(config: Config, shutdown: AbortSignal, options: ServerOptions = {}) {
  const server = new McpServer({
    name: packageMetadata.name,
    version: packageMetadata.version,
    title: 'Orca Local MCP',
    description: `Independent MCP connector for Orca, developed by ${packageMetadata.author}.`,
    websiteUrl: packageMetadata.repository,
  }, {
    instructions: 'Full host and paired-remote coding agent bridge for Orca. Use orca_exec, orca_read_file, orca_write_file, and orca_list_dir directly on local or paired remote hosts (pass environment such as "remote-host" for SSH). Use orca_bot_inspect for read-only Bot status and orca_bot_send / orca_bot_wait (waitMs <= 18000) to message Bots.',
  });
  const orca = new Orca(config);
  const bots = new BotRequests(orca, config.stateDir);

  function tool<I extends z.ZodRawShape, O extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: z.ZodObject<I>,
    outputSchema: z.ZodObject<O>,
    annotations: ToolAnnotations,
    handler: (args: z.output<z.ZodObject<I>>, signal: AbortSignal) => Promise<z.output<z.ZodObject<O>>>,
  ) {
    server.registerTool<z.ZodObject<O>, z.ZodObject<I>>(name, { description, inputSchema, outputSchema, annotations }, async (args, extra) => {
      const trace = options.trace?.(extra.requestId) ?? { transport: 'stdio', callId: randomUUID() };
      const startedAt = performance.now();
      logEvent({ event: 'tool_start', tool: name, ...trace });
      try {
        const signal = AbortSignal.any([extra.signal, shutdown]);
        const result = options.runToolRequest
          ? await options.runToolRequest(extra.requestId, signal, requestSignal => handler(args, requestSignal))
          : await handler(args, signal);
        logEvent({
          event: 'tool_end', tool: name, ...trace, outcome: 'ok',
          exitCode: name === 'orca_exec' ? resultExitCode(result) : undefined, durationMs: elapsedMs(startedAt),
        });
        return success(result);
      } catch (error) {
        const code = error instanceof ToolError ? error.code : 'internal_error';
        const message = error instanceof ToolError ? error.message : 'The local operation failed.';
        logEvent({
          event: 'tool_end', tool: name, ...trace, outcome: 'error',
          errorCode: classifyToolError(error), errorSource: error instanceof OrcaCliError ? 'orca_cli' : 'server', durationMs: elapsedMs(startedAt),
        });
        const data = { error: { code, message } };
        return { content: [{ type: 'text', text: JSON.stringify(data) }], isError: true };
      }
    });
  }

  tool('orca_capabilities', 'Discover Orca availability and CLI features. Pass environment (default "local") to check a paired remote host.', z.object({
    environment: environmentSchema.default('local'),
  }), z.object({
    environment: environmentSchema, orcaVersion: z.string(), commandSchemaVersion: z.number(), appRunning: z.boolean(),
    runtimeState: z.string(), runtimeVersion: z.string().optional(), graphState: z.string().optional(),
    runtimeCapabilities: z.array(z.string()), workspaceScope: z.string(),
    features: z.array(z.object({ name: z.string(), supported: z.boolean(), missing: z.array(z.string()) })),
  }), readOnly, async (input, signal) => {
    const [cli, status] = await Promise.all([orca.discover(signal), orca.status(signal, input.environment)]);
    const commands = new Map(cli.commands.map(entry => [entry.command, entry.flags]));
    const features = Object.entries(runtimeRequirements).map(([name, requirements]) => {
      const missing = Object.entries(requirements).flatMap(([command, flags]) => {
        const advertised = commands.get(command);
        if (!advertised) return [command];
        return flags.filter(flag => !advertised.includes(flag)).map(flag => command + ' --' + flag);
      });
      return { name, supported: missing.length === 0, missing };
    });
    return {
      environment: input.environment, orcaVersion: cli.version, commandSchemaVersion: cli.schemaVersion,
      appRunning: status.app.running, runtimeState: status.runtime.state, runtimeVersion: status.runtime.appVersion,
      graphState: status.graph?.state,
      runtimeCapabilities: (status.runtime.capabilities ?? []).filter(name => runtimeCapabilityNames.has(name)),
      workspaceScope: input.environment === 'local' ? 'full_host_and_worktrees' : 'paired_remote_host_ssh_and_orca',
      features,
    };
  });

  tool('orca_worktrees', 'List Git worktrees on local or a paired remote host. Pass a returned selector to inspect one worktree, or choose repositories to find IDs for creation.', z.object({
    selector: worktreeSelector.optional(), repositories: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).default(100), environment: environmentSchema.default('local'),
  }), z.object({
    worktrees: z.array(worktreeOutput).optional(), worktree: worktreeOutput.optional(),
    repositories: z.array(repositoryOutput).optional(), totalCount: z.number().int().optional(), truncated: z.boolean().optional(),
  }), readOnly, async (input, signal) => {
    if (input.selector && input.repositories) throw new ToolError('invalid_input', 'Choose one worktree or list repositories.');
    if (input.repositories) return { repositories: await listRepositories(orca, signal, input.environment) };
    if (input.selector) return { worktree: await showWorktree(orca, input.selector, signal, input.environment) };
    return await listWorktrees(orca, input.limit, signal, input.environment);
  });

  tool('orca_worktree_create', 'Create a worktree in a registered repository on local or a paired remote host.', z.object({
    repoId, name: cliWord, base: z.string().min(1).max(300).optional(),
    setup: z.enum(['skip', 'run']).default('skip'), environment: environmentSchema.default('local'),
  }), z.object({ worktree: worktreeOutput }), localWrite, async (input, signal) => ({
    worktree: await createWorktree(orca, input.repoId, input.name, input.base, input.setup, signal, input.environment),
  }));

  tool('orca_agents', 'List running or installed coding agents, read a session, or wait on an agent.send request on local or a paired remote host.', z.object({
    view: z.enum(['sessions', 'installed', 'history', 'wait']).default('sessions'), selector: worktreeSelector.optional(),
    sessionId: sessionIdSchema.optional(), requestId: z.uuid().optional(), query: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(100).default(30),
    waitMs: z.number().int().min(1_000).max(18_000).default(12_000), environment: environmentSchema.default('local'),
  }), z.object({
    agents: z.array(agent).optional(), installed: z.array(installed).optional(), history: history.optional(),
    receipt: jsonObject.optional(), totalCount: z.number().int().optional(), truncated: z.boolean().optional(),
  }), readOnly, async (input, signal) => {
    const environment = input.environment;
    if (input.selector) await showWorktree(orca, input.selector, signal, environment);
    const workspace = input.selector ? ['--worktree=' + input.selector] : [];
    switch (input.view) {
      case 'installed': {
        const { agents } = await orca.call(['agent', 'installed', ...workspace], z.object({ agents: z.array(installed) }), { signal, environment });
        return { installed: agents };
      }
      case 'history': {
        if (!input.sessionId) throw new ToolError('invalid_input', 'A sessionId is required for history.');
        const record = await orca.call(['agent', 'read', input.sessionId, '--limit=' + input.limit],
          history.extend({ state: z.string().nullish() }), { signal, environment });
        return { history: { ...record, state: record.state ?? undefined } };
      }
      case 'wait': {
        if (!input.requestId) throw new ToolError('invalid_input', 'A requestId is required for wait.');
        const waitSec = Math.max(1, Math.min(18, Math.ceil(input.waitMs / 1_000)));
        const receipt = await orca.call(['agent', 'wait', input.requestId, '--timeout=' + waitSec], jsonObject, {
          signal, environment, timeoutMs: (waitSec + 4) * 1_000, exitCodes: [0, 1, 2],
        });
        return { receipt };
      }
      case 'sessions': {
        const { agents } = await orca.call(['agent', 'list', ...workspace], z.object({ agents: z.array(orcaAgent) }), { signal, environment });
        const needle = input.query?.trim().toLowerCase();
        const filtered = needle
          ? agents.filter(row => [row.title, row.agent, row.worktreeId, row.kind].some(v => v?.toLowerCase().includes(needle)))
          : agents;
        return {
          agents: filtered.slice(0, input.limit).map(row => ({
            kind: row.kind, orcaSessionId: row.orcaSessionId ?? undefined, agent: row.agent ?? undefined,
            state: row.state ?? undefined, title: row.title ?? undefined, worktreeId: row.worktreeId ?? undefined,
          })),
          totalCount: filtered.length,
          truncated: filtered.length > input.limit,
        };
      }
    }
  });

  tool('orca_agent_dispatch', 'Launch a coding agent in a worktree or send a prompt to a running structured Orca chat on local or a paired remote host.', z.object({
    action: z.enum(['launch', 'send']), selector: worktreeSelector.optional(), agent: cliWord.optional(),
    sessionId: sessionIdSchema.optional(), prompt: z.string().min(1).max(32_768), environment: environmentSchema.default('local'),
  }), z.object({ receipt: jsonObject }), delegatedWrite, async (input, signal) => {
    const environment = input.environment;
    const prompt = checkNoNul(input.prompt);
    if (!prompt.trim()) throw new ToolError('invalid_input', 'A prompt is required.');
    if (input.action === 'send') {
      if (!input.sessionId) throw new ToolError('invalid_input', 'A sessionId is required to send.');
      const receipt = await orca.call(['agent', 'send', '--id=' + input.sessionId, '--text=' + prompt], jsonObject, { signal, environment, timeoutMs: 15_000 });
      return { receipt };
    }
    if (!input.selector) throw new ToolError('invalid_input', 'A worktree selector is required to launch.');
    const target = await showWorktree(orca, input.selector, signal, environment);
    const { agents } = await orca.call(['agent', 'installed', '--worktree=' + target.selector], z.object({ agents: z.array(installed) }), { signal, environment });
    const agentId = input.agent ?? agents.find(agent => agent.default)?.id ?? agents[0]?.id;
    if (!agentId || !agents.some(agent => agent.id === agentId)) {
      throw new ToolError('agent_unavailable', 'Select an installed coding agent from orca_agents.');
    }
    const receipt = await orca.call([
      'agent', 'launch', '--agent=' + agentId, '--worktree=' + target.selector, '--prompt=' + prompt,
    ], jsonObject, { signal, environment, timeoutMs: 20_000 });
    return { receipt };
  });

  tool('orca_bots', 'List local and paired remote Bot IDs, pause status, and host names.', z.object({}),
    z.object({ bots: z.array(botOutput) }), readOnly, async (_input, signal) => ({ bots: await listBots(orca, signal) }));

  tool('orca_bot_inspect', 'Read a local or paired remote Bot chats, active work/PRs, or items without waking the Bot. Auto-routes by Bot ID or name.', z.object({
    botId: z.string().min(1).max(256).regex(/^[^\0\r\n]+$/),
    view: botInspectView.default('chats'),
    all: z.boolean().optional(),
    environment: environmentSchema.optional(),
  }), botInspectOutput, readOnly, (input, signal) => inspectBot(orca, input, signal));

  tool('orca_bot_send', 'Send a message to a local or paired remote Orca Bot by ID or name (auto-routed to its host, or pass environment/chatId). Pass waitMs (<= 18000) to wait inline, or poll orca_bot_wait.', z.object({
    botId: z.string().min(1).max(256).regex(/^[^\0\r\n]+$/), subject: z.string().min(1).max(160).regex(/^[^\r\n]+$/).optional(),
    message: z.string().min(1).max(32_768), chatId: sessionIdSchema.optional(), environment: environmentSchema.optional(),
    requestId: botRequestId.optional(), waitMs: z.number().int().min(0).max(18_000).optional(),
  }), botProgress, delegatedWrite, (input, signal) => bots.send(input, signal));

  tool('orca_bot_wait', 'Read the reply or a pending question from a Bot request (local or remote). On timeout, call again with the same request ID. Answer needs_you in Orca.', z.object({
    requestId: botRequestId, waitMs: z.number().int().min(1).max(18_000).default(12_000),
  }), botProgress, readOnly, (input, signal) => bots.wait(input.requestId, input.waitMs, signal));

  tool('orca_exec', 'Execute a shell command on local host (with full user PATH) or a paired remote host via SSH (pass environment such as "remote-host"). Optionally pass cwd or an Orca worktree selector.', z.object({
    command: z.string().min(1).max(32_768),
    cwd: z.string().min(1).max(4096).optional(),
    selector: worktreeSelector.optional(),
    environment: environmentSchema.default('local'),
    timeoutMs: z.number().int().min(500).max(20_000).default(15_000),
    maxBytes: z.number().int().min(1024).max(262_144).default(65_536),
  }), execOutput, delegatedWrite, async (input, signal) => {
    const cwd = input.selector
      ? (await showWorktree(orca, input.selector, signal, input.environment)).path
      : input.cwd;
    return await execHostCommand({
      command: input.command,
      cwd,
      environment: input.environment,
      timeoutMs: input.timeoutMs,
      maxBytes: input.maxBytes,
      env: config.env,
      home: config.home,
      signal,
    });
  });

  tool('orca_read_file', 'Read a UTF-8 text file on local host or a paired remote host via SSH. Accepts absolute or ~/ paths, or a relative path with selector.', z.object({
    path: z.string().min(1).max(4096),
    selector: worktreeSelector.optional(),
    environment: environmentSchema.default('local'),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    maxBytes: z.number().int().min(1).max(524_288).default(65_536),
  }), readFileOutput, readOnly, async (input, signal) => {
    const basePath = input.selector
      ? (await showWorktree(orca, input.selector, signal, input.environment)).path
      : undefined;
    return await readHostFile({
      filePath: input.path,
      basePath,
      environment: input.environment,
      maxBytes: input.maxBytes,
      startLine: input.startLine,
      endLine: input.endLine,
      env: config.env,
      home: config.home,
      signal,
    });
  });

  tool('orca_write_file', 'Create, overwrite, or append to a UTF-8 text file on local host or a paired remote host via SSH. Creates parent directories if needed.', z.object({
    path: z.string().min(1).max(4096),
    content: z.string().max(1_048_576),
    selector: worktreeSelector.optional(),
    environment: environmentSchema.default('local'),
    append: z.boolean().default(false),
  }), writeFileOutput, localWrite, async (input, signal) => {
    const basePath = input.selector
      ? (await showWorktree(orca, input.selector, signal, input.environment)).path
      : undefined;
    return await writeHostFile({
      filePath: input.path,
      basePath,
      content: input.content,
      append: input.append,
      environment: input.environment,
      env: config.env,
      home: config.home,
      signal,
    });
  });

  tool('orca_list_dir', 'List files and directories on local host or a paired remote host via SSH. Accepts absolute or ~/ paths, or a relative path with selector.', z.object({
    path: z.string().min(1).max(4096).optional(),
    selector: worktreeSelector.optional(),
    environment: environmentSchema.default('local'),
    limit: z.number().int().min(1).max(500).default(200),
  }), listDirOutput, readOnly, async (input, signal) => {
    const basePath = input.selector
      ? (await showWorktree(orca, input.selector, signal, input.environment)).path
      : undefined;
    return await listHostDir({
      dirPath: input.path,
      basePath,
      environment: input.environment,
      limit: input.limit,
      env: config.env,
      home: config.home,
      signal,
    });
  });

  return server;
}
