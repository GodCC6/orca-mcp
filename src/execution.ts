import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export class ToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export class OrcaCliError extends ToolError {}

type Capture = { text: string; bytes: number; truncated: boolean };

function boundedOutput(limit: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let saved = 0;
  return {
    add(chunk: Buffer) {
      bytes += chunk.length;
      const length = Math.min(chunk.length, limit - saved);
      if (length > 0) {
        chunks.push(chunk.subarray(0, length));
        saved += length;
      }
    },
    read(): Capture {
      const truncated = bytes > saved;
      const buffer = Buffer.concat(chunks, saved);
      const text = truncated ? new StringDecoder('utf8').write(buffer) : buffer.toString('utf8');
      return { text, bytes, truncated };
    },
  };
}

export type Command = {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  input?: string;
};

export type CommandResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Capture;
  stderr: Capture;
};

export async function runCommand(command: Command): Promise<CommandResult> {
  const { signal } = command;
  if (signal?.aborted) throw new ToolError('cancelled', 'The request was cancelled.');
  const stdout = boundedOutput(command.maxBytes);
  const stderr = boundedOutput(command.maxBytes);
  return await new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      env: command.env,
      detached: true,
      shell: false,
      stdio: 'pipe',
    });
    let stopReason: ToolError | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closed = false;
    let settled = false;

    function finish(action: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
      action();
    }

    function signalGroup(groupSignal: NodeJS.Signals) {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, groupSignal);
      } catch (error) {
        if (error instanceof Error && 'code' in error && (error.code === 'ESRCH' || error.code === 'EPERM')) return;
      }
    }

    function stop(reason: ToolError) {
      if (stopReason || closed) return;
      stopReason = reason;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalGroup('SIGKILL');
        killTimer = undefined;
        if (closed) finish(() => reject(reason));
      }, 200);
    }

    const abort = () => stop(new ToolError('cancelled', 'The request was cancelled.'));
    const deadline = setTimeout(() => stop(new ToolError('timeout', 'The command exceeded its deadline.')), command.timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    child.stdout.on('data', stdout.add);
    child.stderr.on('data', stderr.add);
    child.stdin.on('error', () => {});
    child.stdin.end(command.input);
    child.once('error', (error) => {
      closed = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      const code = 'code' in error ? error.code : undefined;
      const unavailable = code === 'ENOENT' || code === 'EACCES' || code === 'EPERM';
      const reason = stopReason ?? new ToolError(unavailable ? 'executable_unavailable' : 'process_error',
        'Could not start the executable (' + String(code ?? 'unknown') + ').');
      stopReason = reason;
      finish(() => reject(reason));
    });
    child.once('close', (exitCode, exitSignal) => {
      closed = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
      if (killTimer) return;
      if (stopReason) finish(() => reject(stopReason));
      else finish(() => resolve({ exitCode, signal: exitSignal, stdout: stdout.read(), stderr: stderr.read() }));
    });
  });
}
