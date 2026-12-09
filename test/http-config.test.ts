import { expect, test } from 'vitest';
import { httpConfigFromEnvironment } from '../src/http.js';

const env = {
  ORCA_MCP_PUBLIC_URL: 'https://mcp.example.test',
  ORCA_MCP_OWNER_PASSPHRASE: 'test-owner-passphrase',
};

test.each(['8788.5', '8788x', '0', '65536', '+8788', '0x22', '1e3'])('rejects port %s', port => {
  expect(() => httpConfigFromEnvironment({ ...env, ORCA_MCP_PORT: port })).toThrow('ORCA_MCP_PORT');
});

test.each([
  ['1', 1],
  ['8788', 8788],
  ['65535', 65535],
  ['  8080	', 8080],
  [undefined, 8788],
  ['   ', 8788],
])('parses port %j as %i', (port, expected) => {
  expect(httpConfigFromEnvironment({ ...env, ORCA_MCP_PORT: port }).port).toBe(expected);
});

test.each(['/orca', '/orca/'])('rejects a public URL with path %s', path => {
  expect(() => httpConfigFromEnvironment({ ...env, ORCA_MCP_PUBLIC_URL: env.ORCA_MCP_PUBLIC_URL + path }))
    .toThrow(/ORCA_MCP_PUBLIC_URL.*root path/);
});

test.each(['https://mcp.example.test', 'https://mcp.example.test/'])('normalizes public origin %s', url => {
  expect(httpConfigFromEnvironment({ ...env, ORCA_MCP_PUBLIC_URL: url }).publicUrl.href)
    .toBe('https://mcp.example.test/');
});

test.each(['http://127.0.0.1:8080', 'http://localhost:8080'])('allows HTTP loopback origin %s', url => {
  const config = httpConfigFromEnvironment({ ...env, ORCA_MCP_PUBLIC_URL: url });
  expect(config.host).toBe('127.0.0.1');
  expect(config.publicUrl.href).toBe(url + '/');
});
