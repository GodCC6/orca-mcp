import { ToolError } from './execution.js';

// Diagnostics are one JSON object per line on stderr, never on stdout: stdio
// transport owns stdout. Every field is server-generated or drawn from a closed
// set below, so caller strings (RPC ids, session ids, headers, bodies, paths,
// input, output, external messages and codes) never reach a log line.

export type LogTransport = 'http' | 'stdio';
export type HttpMethod = 'POST' | 'GET' | 'DELETE' | 'OTHER';
export type RpcMethod = 'initialize' | 'tools/list' | 'tools/call' | 'ping' | 'notifications' | 'other';
export type RpcErrorReason =
  | 'parse_error'
  | 'invalid_request'
  | 'method_not_found'
  | 'invalid_params'
  | 'internal_error'
  | 'protocol_error';

// Codes this server raises itself. A ToolError built from an Orca envelope
// carries an external code and is logged as unrecognized_error instead.
const toolErrorCodes = [
  'agent_unavailable',
  'binary_file',
  'bot_ambiguous',
  'bot_chat_not_found',
  'bot_out_of_scope',
  'bot_paused',
  'cancelled',
  'duplicate_request',
  'executable_unavailable',
  'http_bind_failed',
  'internal_error',
  'invalid_config',
  'invalid_input',
  'invalid_orca_json',
  'invalid_orca_response',
  'invalid_state',
  'not_a_file',
  'orca_discovery_unavailable',
  'orca_output_truncated',
  'orca_process_error',
  'orca_version_unavailable',
  'path_unavailable',
  'process_error',
  'repository_out_of_scope',
  'request_conflict',
  'request_not_found',
  'timeout',
  'unrecognized_error',
  'unsupported_platform',
  'worktree_out_of_scope',
  'write_failed',
] as const;

export type ToolErrorCode = (typeof toolErrorCodes)[number];

const knownToolErrorCodes: ReadonlySet<string> = new Set(toolErrorCodes);

export type LogEvent =
  | { event: 'http_request'; requestId: string; method: HttpMethod }
  | {
    event: 'http_finish'; requestId: string; outcome: 'finished' | 'disconnected';
    status: number | null; headersSent: boolean; durationMs: number;
  }
  | { event: 'rpc_request'; requestId: string; callId: string; method: RpcMethod }
  | {
    event: 'rpc_done'; requestId: string; callId: string | null; method: RpcMethod;
    outcome: 'result' | 'rejected' | 'error'; reason?: RpcErrorReason; durationMs?: number;
  }
  | { event: 'tool_start'; tool: string; transport: LogTransport; requestId?: string; callId?: string }
  | {
    event: 'tool_end'; tool: string; transport: LogTransport; requestId?: string; callId?: string;
    outcome: 'ok' | 'error'; errorCode?: ToolErrorCode; exitCode?: number; durationMs: number;
  };

export function logEvent(event: LogEvent): void {
  try {
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n');
  } catch {
    // A diagnostic line must never fail a request.
  }
}

export function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

function isKnownToolErrorCode(code: string): code is ToolErrorCode {
  return knownToolErrorCodes.has(code);
}

export function classifyToolError(error: unknown): ToolErrorCode {
  if (!(error instanceof ToolError)) return 'internal_error';
  return isKnownToolErrorCode(error.code) ? error.code : 'unrecognized_error';
}

export function rpcMethodCategory(method: string): RpcMethod {
  switch (method) {
    case 'initialize': return 'initialize';
    case 'tools/list': return 'tools/list';
    case 'tools/call': return 'tools/call';
    case 'ping': return 'ping';
    default: return method.startsWith('notifications/') ? 'notifications' : 'other';
  }
}

export function rpcErrorReason(code: number): RpcErrorReason {
  switch (code) {
    case -32700: return 'parse_error';
    case -32600: return 'invalid_request';
    case -32601: return 'method_not_found';
    case -32602: return 'invalid_params';
    case -32603: return 'internal_error';
    default: return 'protocol_error';
  }
}