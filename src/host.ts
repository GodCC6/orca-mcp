import { mkdir, open, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { runCommand, ToolError } from './execution.js';
import { checkNoNul, environmentSchema } from './orca.js';

const sshBin = '/usr/bin/ssh';
const shellBin = '/bin/bash';

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function expandLocalPath(rawPath: string, home: string): string {
  checkNoNul(rawPath);
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/')) return join(home, rawPath.slice(2));
  return isAbsolute(rawPath) ? rawPath : resolve(home, rawPath);
}

function sshArgs(environment: string, remoteCommand: string): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    environment,
    '--',
    remoteCommand,
  ];
}

export const execOutput = z.object({
  environment: environmentSchema,
  cwd: z.string().optional(),
  exitCode: z.number().int().optional(),
  signal: z.string().optional(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
});

export async function execHostCommand(input: {
  command: string;
  cwd?: string;
  environment: string;
  timeoutMs: number;
  maxBytes: number;
  env: NodeJS.ProcessEnv;
  home: string;
  signal: AbortSignal;
}) {
  const command = checkNoNul(input.command);
  if (!command.trim()) throw new ToolError('invalid_input', 'Command cannot be blank.');
  const environment = environmentSchema.parse(input.environment);

  if (environment === 'local') {
    const cwd = input.cwd ? expandLocalPath(input.cwd, input.home) : input.home;
    const result = await runCommand({
      executable: shellBin,
      args: ['-c', command],
      cwd,
      env: input.env,
      timeoutMs: input.timeoutMs,
      maxBytes: input.maxBytes,
      signal: input.signal,
    });
    return {
      environment,
      cwd,
      exitCode: result.exitCode ?? undefined,
      signal: result.signal ?? undefined,
      stdout: result.stdout.text,
      stderr: result.stderr.text,
      truncated: result.stdout.truncated || result.stderr.truncated,
    };
  }

  const remoteCmd = input.cwd
    ? 'cd ' + shellQuote(checkNoNul(input.cwd)) + ' && ' + command
    : command;
  const result = await runCommand({
    executable: sshBin,
    args: sshArgs(environment, remoteCmd),
    cwd: input.home,
    env: input.env,
    timeoutMs: input.timeoutMs,
    maxBytes: input.maxBytes,
    signal: input.signal,
  });
  return {
    environment,
    cwd: input.cwd,
    exitCode: result.exitCode ?? undefined,
    signal: result.signal ?? undefined,
    stdout: result.stdout.text,
    stderr: result.stderr.text,
    truncated: result.stdout.truncated || result.stderr.truncated,
  };
}

export const readFileOutput = z.object({
  environment: environmentSchema,
  path: z.string(),
  text: z.string(),
  truncated: z.boolean(),
});

export async function readHostFile(input: {
  filePath: string;
  basePath?: string;
  environment: string;
  maxBytes: number;
  startLine?: number;
  endLine?: number;
  env: NodeJS.ProcessEnv;
  home: string;
  signal: AbortSignal;
}) {
  checkNoNul(input.filePath);
  const environment = environmentSchema.parse(input.environment);
  if (input.startLine !== undefined && input.endLine !== undefined && input.endLine < input.startLine) {
    throw new ToolError('invalid_input', 'endLine must be greater than or equal to startLine.');
  }

  if (environment !== 'local') {
    const target = input.basePath && !isAbsolute(input.filePath)
      ? input.basePath.replace(/\/+$/, '') + '/' + input.filePath
      : input.filePath;
    const remoteScript = input.startLine !== undefined || input.endLine !== undefined
      ? `sed -n '${input.startLine ?? 1},${input.endLine ?? '$'}p' < ${shellQuote(target)}`
      : `cat < ${shellQuote(target)}`;
    const result = await runCommand({
      executable: sshBin,
      args: sshArgs(environment, remoteScript),
      cwd: input.home,
      env: input.env,
      timeoutMs: 12_000,
      maxBytes: input.maxBytes,
      signal: input.signal,
    });
    if (result.exitCode !== 0) {
      throw new ToolError('path_unavailable', result.stderr.text.trim() || 'Could not read remote file.');
    }
    return { environment, path: target, text: result.stdout.text, truncated: result.stdout.truncated };
  }

  const target = input.basePath && !isAbsolute(input.filePath) && !input.filePath.startsWith('~')
    ? resolve(input.basePath, input.filePath)
    : expandLocalPath(input.filePath, input.home);

  const file = await open(target, 'r').catch(() => {
    throw new ToolError('path_unavailable', 'File is missing or inaccessible: ' + target);
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new ToolError('not_a_file', 'Only regular files can be read.');
    if (input.startLine !== undefined || input.endLine !== undefined) {
      const fullCap = Math.max(input.maxBytes * 4, 2 * 1024 * 1024);
      const buffer = Buffer.alloc(Math.min(info.size, fullCap));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const slice = buffer.subarray(0, offset);
      if (slice.includes(0)) throw new ToolError('binary_file', 'The file is binary.');
      const lines = slice.toString('utf8').split('\n');
      const start = Math.max(1, input.startLine ?? 1);
      const end = input.endLine ?? lines.length;
      const selected = lines.slice(start - 1, end).join('\n');
      const encoded = Buffer.from(selected, 'utf8');
      const truncated = encoded.length > input.maxBytes || info.size > fullCap;
      const text = truncated ? new StringDecoder('utf8').write(encoded.subarray(0, input.maxBytes)) : selected;
      return { environment, path: target, text, truncated };
    }

    const buffer = Buffer.alloc(input.maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const bytes = buffer.subarray(0, Math.min(offset, input.maxBytes));
    if (bytes.includes(0)) throw new ToolError('binary_file', 'The file is binary.');
    const truncated = offset > input.maxBytes;
    const text = truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
    return { environment, path: target, text, truncated };
  } finally {
    await file.close();
  }
}

export const writeFileOutput = z.object({
  environment: environmentSchema,
  path: z.string(),
  bytesWritten: z.number().int(),
  appended: z.boolean(),
});

export async function writeHostFile(input: {
  filePath: string;
  basePath?: string;
  content: string;
  append: boolean;
  environment: string;
  env: NodeJS.ProcessEnv;
  home: string;
  signal: AbortSignal;
}) {
  checkNoNul(input.filePath);
  const environment = environmentSchema.parse(input.environment);
  const bytesWritten = Buffer.byteLength(input.content, 'utf8');

  if (environment !== 'local') {
    const target = input.basePath && !isAbsolute(input.filePath)
      ? input.basePath.replace(/\/+$/, '') + '/' + input.filePath
      : input.filePath;
    const op = input.append ? '>>' : '>';
    const remoteScript = `mkdir -p -- $(dirname -- ${shellQuote(target)}) && cat ${op} ${shellQuote(target)}`;
    const result = await runCommand({
      executable: sshBin,
      args: sshArgs(environment, remoteScript),
      cwd: input.home,
      env: input.env,
      timeoutMs: 12_000,
      maxBytes: 16_384,
      signal: input.signal,
      input: input.content,
    });
    if (result.exitCode !== 0) {
      throw new ToolError('write_failed', result.stderr.text.trim() || 'Could not write remote file.');
    }
    return { environment, path: target, bytesWritten, appended: input.append };
  }

  const target = input.basePath && !isAbsolute(input.filePath) && !input.filePath.startsWith('~')
    ? resolve(input.basePath, input.filePath)
    : expandLocalPath(input.filePath, input.home);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, input.content, { encoding: 'utf8', flag: input.append ? 'a' : 'w' });
  return { environment, path: target, bytesWritten, appended: input.append };
}

export const listDirOutput = z.object({
  environment: environmentSchema,
  path: z.string(),
  entries: z.array(z.object({
    name: z.string(),
    type: z.enum(['file', 'directory', 'symlink', 'other']),
    size: z.number().int().optional(),
  })),
  truncated: z.boolean(),
});

export async function listHostDir(input: {
  dirPath?: string;
  basePath?: string;
  environment: string;
  limit: number;
  env: NodeJS.ProcessEnv;
  home: string;
  signal: AbortSignal;
}) {
  const environment = environmentSchema.parse(input.environment);
  if (input.dirPath) checkNoNul(input.dirPath);

  if (environment !== 'local') {
    const target = input.dirPath
      ? (input.basePath && !isAbsolute(input.dirPath) ? input.basePath.replace(/\/+$/, '') + '/' + input.dirPath : input.dirPath)
      : (input.basePath ?? '.');
    const remoteScript = `ls -1Ap -- ${shellQuote(target)}`;
    const result = await runCommand({
      executable: sshBin,
      args: sshArgs(environment, remoteScript),
      cwd: input.home,
      env: input.env,
      timeoutMs: 10_000,
      maxBytes: 65_536,
      signal: input.signal,
    });
    if (result.exitCode !== 0) {
      throw new ToolError('path_unavailable', result.stderr.text.trim() || 'Could not list remote directory.');
    }
    const rawNames = result.stdout.text.split('\n').filter(Boolean);
    const truncated = rawNames.length > input.limit || result.stdout.truncated;
    const entries = rawNames.slice(0, input.limit).map(name => ({
      name: name.endsWith('/') ? name.slice(0, -1) : name,
      type: (name.endsWith('/') ? 'directory' : 'file') as 'file' | 'directory',
    }));
    return { environment, path: target, entries, truncated };
  }

  const target = input.dirPath
    ? (input.basePath && !isAbsolute(input.dirPath) && !input.dirPath.startsWith('~')
      ? resolve(input.basePath, input.dirPath)
      : expandLocalPath(input.dirPath, input.home))
    : (input.basePath ?? input.home);

  const dirents = await readdir(target, { withFileTypes: true }).catch(() => {
    throw new ToolError('path_unavailable', 'Directory is missing or inaccessible: ' + target);
  });
  const truncated = dirents.length > input.limit;
  const entries = await Promise.all(dirents.slice(0, input.limit).map(async entry => {
    const type: 'file' | 'directory' | 'symlink' | 'other' = entry.isDirectory()
      ? 'directory'
      : entry.isFile()
        ? 'file'
        : entry.isSymbolicLink()
          ? 'symlink'
          : 'other';
    let size: number | undefined;
    if (type === 'file') {
      size = await stat(join(target, entry.name)).then(info => info.size).catch(() => undefined);
    }
    return { name: entry.name, type, size };
  }));
  return { environment, path: target, entries, truncated };
}
