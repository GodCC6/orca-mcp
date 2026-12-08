import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { runCommand } from '../src/execution.js';

const runNode = (args: string[], cwd: string, timeoutMs = 4_000) => runCommand({
  executable: process.execPath, args, cwd, env: {}, timeoutMs, maxBytes: 1024,
});

test('bounds both output streams and preserves the exit status', async () => {
  const result = await runNode(['-e', 'process.stdout.write("x".repeat(500_000)); process.stderr.write("y".repeat(220_000)); process.exitCode = 7'], tmpdir());
  expect(result.exitCode).toBe(7);
  expect(result.stdout).toEqual({ bytes: 500_000, truncated: true, text: 'x'.repeat(1024) });
  expect(result.stderr).toEqual({ bytes: 220_000, truncated: true, text: 'y'.repeat(1024) });
});

test('a timeout kills a grandchild that ignores SIGTERM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-mcp-process-'));
  try {
    const program = join(dir, 'parent.cjs');
    const grandchild = [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      'fs.writeFileSync("ready", "yes");',
      'setTimeout(() => fs.writeFileSync("survived", "yes"), 1500);',
    ].join(' ');
    await writeFile(program, [
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["-e", ' + JSON.stringify(grandchild) + '], { stdio: "ignore" });',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    await expect(runNode([program], dir, 700)).rejects.toMatchObject({ code: 'timeout' });
    expect(await readFile(join(dir, 'ready'), 'utf8')).toBe('yes');
    await delay(900);
    await expect(readFile(join(dir, 'survived'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects immediately with executable_unavailable when spawn fails', async () => {
  const started = performance.now();
  await expect(runCommand({
    executable: join(tmpdir(), 'nonexistent-orca-binary-' + Date.now()),
    args: [],
    cwd: tmpdir(),
    env: {},
    timeoutMs: 5_000,
    maxBytes: 1024,
  })).rejects.toMatchObject({ code: 'executable_unavailable' });
  expect(performance.now() - started).toBeLessThan(1_000);
});
