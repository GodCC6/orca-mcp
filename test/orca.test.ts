import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { configFromEnvironment, Orca } from '../src/orca.js';

let home: string;
const hostPlatform = process.platform;

function fixturePath(path: string) {
  return path.startsWith(home + '/') ? path : join(home, 'system', path);
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, access: (path: string, mode: number) => fs.access(fixturePath(path), mode) };
});

vi.mock('../src/execution.js', async (importOriginal) => {
  const execution = await importOriginal<typeof import('../src/execution.js')>();
  return {
    ...execution,
    runCommand: (command: Parameters<typeof execution.runCommand>[0]) =>
      execution.runCommand({ ...command, executable: fixturePath(command.executable) }),
  };
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'orca-mcp-discovery-'));
  vi.stubEnv('ORCA_MCP_HOME', home);
  vi.stubEnv('ORCA_MCP_STATE_DIR', join(home, 'state'));
  vi.stubEnv('ORCA_MCP_PROFILE', undefined);
  vi.stubEnv('ORCA_MCP_ORCA_BIN', undefined);
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: hostPlatform });
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function install(path: string, version: string) {
  const executable = fixturePath(path);
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, [
    '#!/bin/sh',
    'case "$*" in',
    `  --version) echo '${version}' ;;`,
    '  "agent-context --json") echo \'{"schemaVersion":1,"commands":[]}\' ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
}

function discover() {
  const config = configFromEnvironment();
  const env = { HOME: home, USER: 'test', PATH: '/usr/bin:/bin', TMPDIR: home };
  return new Orca({ ...config, env }).discover(new AbortController().signal);
}

const macLocal = '/usr/local/bin/orca';
const macHomebrew = '/opt/homebrew/bin/orca';
const macBundle = '/Applications/Orca.app/Contents/Resources/bin/orca';
const linuxLocal = '/usr/local/bin/orca-ide';
const linuxSystem = '/usr/bin/orca-ide';

test.each([
  { name: 'macOS uses /usr/local/bin first', platform: 'darwin', candidates: [macLocal, macHomebrew, macBundle] },
  { name: 'macOS uses Homebrew before the bundle', platform: 'darwin', candidates: [macHomebrew, macBundle] },
  { name: 'macOS uses the bundle before user-bin', platform: 'darwin', candidates: [macBundle] },
  { name: 'macOS falls back to user-bin', platform: 'darwin', candidates: [] },
  { name: 'Linux uses /usr/local/bin before /usr/bin', platform: 'linux', candidates: [linuxLocal, linuxSystem] },
  { name: 'Linux uses /usr/bin before user-bin', platform: 'linux', candidates: [linuxSystem] },
  { name: 'Linux falls back to user-bin', platform: 'linux', candidates: [] },
])('$name', async ({ platform, candidates }) => {
  Object.defineProperty(process, 'platform', { value: platform });
  for (const [index, path] of [...candidates, join(home, '.local', 'bin', 'orca')].entries()) {
    await install(path, '1.0.' + index);
  }
  await expect(discover()).resolves.toMatchObject({ version: '1.0.0' });
});

test('uses only the absolute ORCA_MCP_ORCA_BIN override when set', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const override = join(home, 'custom', 'orca');
  await install(macLocal, '1.0.0');
  await install(override, '2.0.0');
  vi.stubEnv('ORCA_MCP_ORCA_BIN', override);
  await expect(discover()).resolves.toMatchObject({ version: '2.0.0' });

  await rm(override);
  await expect(discover()).rejects.toMatchObject({ code: 'executable_unavailable' });
});
