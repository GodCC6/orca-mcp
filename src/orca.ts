import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { OrcaCliError, runCommand, ToolError } from './execution.js';

export function checkNoNul(value: string): string {
  if (value.includes('\0')) throw new ToolError('invalid_input', 'NUL is not permitted.');
  return value;
}

export const cliWord = z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const environmentSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const sessionIdSchema = z.string().regex(/^orca_session_id:[a-zA-Z0-9._-]+$/).max(256);
const errorSchema = z.object({ code: z.string().max(100).regex(/^[a-zA-Z0-9_]+$/), message: z.string() });
const envelope = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: errorSchema }),
]);

export const statusSchema = z.object({
  app: z.object({ running: z.boolean(), restarting: z.boolean().optional() }),
  runtime: z.object({
    state: z.string(), reachable: z.boolean().optional(), appVersion: z.string().optional(),
    capabilities: z.array(z.string()).optional(),
  }),
  graph: z.object({ state: z.string() }).optional(),
});

const contextSchema = z.object({
  schemaVersion: z.number(),
  commands: z.array(z.object({ command: z.string(), flags: z.array(z.string()) })),
});

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new ToolError('invalid_orca_json', 'Orca returned malformed JSON.');
  }
}

function absoluteSetting(name: string, fallback?: string): string | undefined {
  const value = process.env[name] ?? fallback;
  if (value !== undefined && !isAbsolute(value)) {
    throw new ToolError('invalid_config', name + ' must be an absolute path.');
  }
  return value;
}

function buildHostPath(home: string): string {
  const parts = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, 'go', 'bin'),
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return [...new Set(parts.filter(Boolean))].join(':');
}

export function configFromEnvironment() {
  const info = userInfo();
  const home = absoluteSetting('ORCA_MCP_HOME', info.homedir) ?? info.homedir;
  const stateDir = absoluteSetting('ORCA_MCP_STATE_DIR') ?? join(home, '.local', 'state', 'orca-mcp');
  const profile = absoluteSetting('ORCA_MCP_PROFILE');
  return {
    home,
    stateDir,
    orcaBin: absoluteSetting('ORCA_MCP_ORCA_BIN'),
    env: {
      ...process.env,
      HOME: home,
      USER: process.env.USER ?? info.username,
      PATH: buildHostPath(home),
      TMPDIR: tmpdir(),
      ...(profile ? { ORCA_USER_DATA_PATH: profile } : {}),
    },
  };
}

export type Config = ReturnType<typeof configFromEnvironment>;

function executableCandidates(home: string): readonly string[] {
  return process.platform === 'darwin'
    ? ['/usr/local/bin/orca', '/opt/homebrew/bin/orca', '/Applications/Orca.app/Contents/Resources/bin/orca', join(home, '.local', 'bin', 'orca')]
    : ['/usr/local/bin/orca-ide', '/usr/bin/orca-ide', join(home, '.local', 'bin', 'orca')];
}

async function resolveExecutable(override: string | undefined, home: string) {
  for (const path of override ? [override] : executableCandidates(home)) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      continue;
    }
  }
  throw new ToolError('executable_unavailable', 'Orca CLI is unavailable. Set ORCA_MCP_ORCA_BIN to its absolute executable path.');
}

type CliOptions = { signal?: AbortSignal; timeoutMs?: number; input?: string; exitCodes?: readonly number[]; environment?: string };

export class Orca {
  constructor(readonly config: Config) {}

  private async run(args: readonly string[], options: CliOptions = {}) {
    const executable = await resolveExecutable(this.config.orcaBin, this.config.home);
    return await runCommand({
      executable, args, cwd: this.config.home, env: this.config.env,
      timeoutMs: options.timeoutMs ?? 8_000, maxBytes: 1024 * 1024,
      signal: options.signal, input: options.input,
    });
  }

  async call<T>(args: readonly string[], schema: z.ZodType<T>, options?: CliOptions): Promise<T> {
    const environment = environmentSchema.parse(options?.environment ?? 'local');
    const response = await this.run([...args, '--environment', environment, '--json'], options);
    if (response.stdout.truncated) {
      throw new ToolError('orca_output_truncated', 'Orca JSON exceeded the response limit. Request fewer rows.');
    }
    const parsed = envelope.safeParse(parseJson(response.stdout.text));
    if (!parsed.success) throw new ToolError('invalid_orca_response', 'Orca returned an unexpected response envelope.');
    if (!parsed.data.ok) {
      const { code, message } = parsed.data.error;
      throw new OrcaCliError(code, message.slice(0, 1000));
    }
    if (response.exitCode === null || !(options?.exitCodes ?? [0]).includes(response.exitCode)) {
      throw new ToolError('orca_process_error', 'Orca exited with status ' + response.exitCode + '.');
    }
    const result = schema.safeParse(parsed.data.result);
    if (!result.success) throw new ToolError('invalid_orca_response', 'Orca returned an unexpected result for ' + args.slice(0, 2).join(' ') + '.');
    return result.data;
  }

  async status(signal?: AbortSignal, environment = 'local') {
    return await this.call(['status'], statusSchema, { signal, environment, timeoutMs: 6_000 });
  }

  async discover(signal: AbortSignal) {
    const [version, context] = await Promise.all([
      this.run(['--version'], { signal, timeoutMs: 4_000 }),
      this.run(['agent-context', '--json'], { signal, timeoutMs: 4_000 }),
    ]);
    if (version.exitCode !== 0 || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version.stdout.text.trim())) {
      throw new ToolError('orca_version_unavailable', 'Orca CLI version could not be read.');
    }
    if (context.stdout.truncated) throw new ToolError('orca_output_truncated', 'Orca command discovery exceeded the response limit.');
    if (context.exitCode !== 0) throw new ToolError('orca_discovery_unavailable', 'Orca command discovery is unavailable.');
    const result = contextSchema.safeParse(parseJson(context.stdout.text));
    if (!result.success) throw new ToolError('invalid_orca_response', 'Orca returned an unexpected command registry.');
    return { version: version.stdout.text.trim(), ...result.data };
  }
}
