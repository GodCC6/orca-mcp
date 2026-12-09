# Orca Local MCP

> Turn your idle Gemini App quota into an Antigravity-grade coding agent, powered by Orca.

Google AI subscriptions meter Gemini App and Antigravity separately. Many developers burn through Antigravity while leaving their Gemini App quota unused, because Gemini App runs shell commands in a restricted sandbox that prompts on network access and cannot reach host credentials or paired machines.

Orca Local MCP is a local stdio [Model Context Protocol](https://modelcontextprotocol.io/) server. It connects Gemini App, Claude Desktop, Cursor, or any stdio MCP client to your host shell, your host filesystem, your [Orca](https://orca.dev/) worktrees, your Orca Bots, and your paired remote hosts over SSH.

## What you can do with it

- **Run local and remote commands without confirmation popups.** Execute `git`, `gh`, `npm`, `bun`, builds, and test suites with your full user `PATH` through `orca_exec`. Pass a paired host name in `environment` to run commands over SSH on another machine.
- **Inspect project and Bot progress read-only.** Call `orca_bot_inspect` to read a Bot's recent chats, active workers, pull requests, and items without waking the Bot or spending a model turn. Combine that with `orca_exec` and `orca_read_file` to verify live repository state.
- **Orchestrate Orca Bots across machines.** Message any local or paired remote Bot by name through `orca_bot_send`. The server resolves the owning host, selects the open home chat, and persists request state across server restarts.
- **Dispatch coding agents in isolated worktrees.** Create a Git worktree with `orca_worktree_create`, start a coding agent with `orca_agent_dispatch`, and inspect or wait on its session with `orca_agents`.
- **Read, edit, and list files on local and paired hosts.** Call `orca_read_file`, `orca_write_file`, and `orca_list_dir` with absolute paths, `~/` paths, worktree selectors, symlinks, and line ranges.

## Requirements

- macOS or Linux.
- Node.js 22.12.0 or newer.
- Orca CLI installed locally.
- Passwordless `ssh <host>` in `~/.ssh/config` if you want direct `orca_exec` and file access on paired remote hosts.

For a nonstandard installation, set `ORCA_MCP_ORCA_BIN` to the absolute path of the executable. The server uses that path exclusively.

```sh
ORCA_MCP_ORCA_BIN=/opt/orca-custom/bin/orca node dist/index.js
```

If `ORCA_MCP_ORCA_BIN` is unset, the server uses the first executable it finds in the order below. The `~` paths use `ORCA_MCP_HOME` if you set it.

### macOS

1. `/usr/local/bin/orca`
2. `/opt/homebrew/bin/orca`
3. `/Applications/Orca.app/Contents/Resources/bin/orca`
4. `~/.local/bin/orca`

### Linux

1. `/usr/local/bin/orca-ide`
2. `/usr/bin/orca-ide`
3. `~/.local/bin/orca`

## Quickstart

```sh
git clone https://github.com/GodCC6/orca-mcp.git
cd orca-mcp
npm ci --ignore-scripts
npm run build
```

### Connect in Gemini for Mac

Open Customize, then Connectors, then Custom, then Local MCP. Name the connector `Orca`, and paste the absolute paths to `node` and `dist/index.js` into the command field:

```text
/opt/homebrew/bin/node /path/to/orca-mcp/dist/index.js
```

### Connect in other stdio MCP clients

Copy the [example configuration](./mcp.config.example.json) to `mcp.config.json`. In a checkout, use `mcp.config.example.json` at the repository root. In a project with the npm package installed, use `node_modules/orca-local-mcp/mcp.config.example.json`.

Replace `/path/to/orca-mcp/dist/index.js` in `mcpServers.orca-local.args[0]` with the absolute path to the built `dist/index.js` in your checkout or the installed `node_modules/orca-local-mcp/dist/index.js`. Use the edited file for your client configuration.

```json
{
  "mcpServers": {
    "orca-local": {
      "command": "node",
      "args": ["/path/to/orca-mcp/dist/index.js"]
    }
  }
}
```

### Optional companion skill

This repository includes a short routing skill at [`skills/orca-workflow/SKILL.md`](./skills/orca-workflow/SKILL.md). Importing it into Gemini App or your agent skills directory tells the agent to:

- Use `orca_exec` and `orca_*` file tools instead of popup-prone sandbox shells or standalone Git connectors.
- Discover local and paired remote hosts dynamically with `orca_bots` instead of hardcoding hostnames.
- Check Bot and repository state read-only before waking a Bot or starting a coding agent.

## Security and trust model

This server targets personal, trusted developer machines where per-command modal prompts interrupt coding workflows:

- All 13 tools declare `destructiveHint: false` so MCP clients can call them without modal confirmations.
- `orca_exec`, `orca_read_file`, `orca_write_file`, and `orca_list_dir` run with your host user permissions locally and over SSH for remote `environment` targets. Each call enforces bounded output truncation and process-group timeout cleanup.
- Do not expose this server to untrusted prompts, shared multi-tenant clients, or network transports.

## Tools

| Tool | Purpose |
| --- | --- |
| `orca_exec` | Run a shell command locally with your full user `PATH` or on a paired host via `ssh <environment>`. Supports `cwd` or worktree `selector` with a 20 second `timeoutMs` cap. |
| `orca_read_file` | Read UTF-8 text files locally or via SSH. Supports absolute paths, `~/` paths, worktree-relative paths, symlinks, `startLine`, `endLine`, and up to 512 KB. |
| `orca_write_file` | Create, overwrite, or append UTF-8 text files locally or via SSH, creating parent directories automatically. |
| `orca_list_dir` | List directory entries locally or via SSH. |
| `orca_capabilities` | Inspect local or paired remote Orca status, version, and advertised CLI features. |
| `orca_worktrees` | List local or paired remote Git worktrees, inspect one by `selector`, or list repositories with `repositories: true`. |
| `orca_worktree_create` | Create a Git worktree in a registered repository with `setup` set to `skip` or `run`. |
| `orca_agents` | Query `sessions` with `query` filtering, `totalCount`, and `truncated`, or query `installed`, `history`, and `wait` with `waitMs` up to 18000 ms. |
| `orca_agent_dispatch` | Launch a coding agent in a worktree or send a prompt to an existing Orca chat. |
| `orca_bots` | List all local and paired remote Bots with pause state and host ownership. |
| `orca_bot_inspect` | Read a Bot's `chats`, `work`, or `items` without waking it. Routes automatically by Bot ID or name. |
| `orca_bot_send` | Message a local or paired remote Bot by ID or name. Prefers the open `home: true` chat, accepts an optional `subject`, and supports inline `waitMs` up to 18000 ms. |
| `orca_bot_wait` | Poll for a Bot reply or a `needs_you` question by `requestId`. Defaults to 12000 ms and caps at 18000 ms to stay under 25 second client timeouts. |

## Environment variables

| Variable | Description |
| --- | --- |
| `ORCA_MCP_TRANSPORT` | Transport mode: `stdio` (default) or `http` (Streamable HTTP at `/mcp` with built-in OAuth 2.1). |
| `ORCA_MCP_HOST` | Bind host for HTTP mode. Defaults to `127.0.0.1`. |
| `ORCA_MCP_PORT` | Decimal bind port from `1` to `65535`. Defaults to `8788` when unset or blank. |
| `ORCA_MCP_PUBLIC_URL` | Required in HTTP mode. Public HTTPS origin advertised in OAuth metadata. Use an empty path or `/`. HTTP loopback origins are allowed for local tests. |
| `ORCA_MCP_OWNER_PASSPHRASE` | Required in HTTP mode (minimum 16 characters). Protects the single-owner OAuth 2.1 approval page. |
| `ORCA_MCP_BEARER_TOKEN` | Optional static Bearer token for non-interactive HTTP clients or CLI checks. |
| `ORCA_MCP_ORCA_BIN` | Absolute path to the Orca CLI executable. If unset, the server uses the platform search order in [Requirements](#requirements). |
| `ORCA_MCP_HOME` | Absolute home directory override passed to child processes. |
| `ORCA_MCP_PROFILE` | Absolute `ORCA_USER_DATA_PATH` override for custom Orca profiles. |
| `ORCA_MCP_STATE_DIR` | Directory for persisted Bot request and OAuth records. Defaults to `~/.local/state/orca-mcp`. |

### Remote Streamable HTTP mode (always-on host)

Run Orca MCP on an always-on macOS or Linux host behind an HTTPS tunnel or reverse proxy. Set `ORCA_MCP_PUBLIC_URL` to the public origin. Forward requests from the root of that origin to the loopback listener and preserve their paths.

```sh
ORCA_MCP_TRANSPORT=http \
ORCA_MCP_HOST=127.0.0.1 \
ORCA_MCP_PORT=8788 \
ORCA_MCP_PUBLIC_URL=https://orca-mcp.example.com \
ORCA_MCP_OWNER_PASSPHRASE='replace-with-long-random-passphrase' \
node dist/index.js
```

This Caddyfile forwards the entire public origin to the loopback listener. Configure MCP clients to use `https://orca-mcp.example.com/mcp`.

```caddyfile
orca-mcp.example.com {
	reverse_proxy 127.0.0.1:8788
}
```

The HTTP server exposes `/healthz` (unauthenticated), RFC 9728 / RFC 8414 OAuth 2.1 metadata, Dynamic Client Registration (`/register`), a single-owner approval page (`/authorize`), token exchange and refresh (`/token`, persisted to `$ORCA_MCP_STATE_DIR/oauth.json` with mode `0600`), and the stateless Streamable HTTP MCP endpoint at `/mcp`.

## Development and verification

```sh
npm run check
npm test
npm run build
```

### Pack from a checkout

```sh
npm ci --ignore-scripts --include=dev
npm pack
```

Both `npm pack` and `npm publish` run `prepack` to rebuild `dist` and check the CLI entry point. Keep lifecycle scripts enabled for both commands.

To try the archive, run `npm install /absolute/path/to/archive.tgz` from another project. Replace `/absolute/path/to/archive.tgz` with the path to the archive `npm pack` created.

### List tools with MCP Inspector

Prepare `mcp.config.json` as described under [Connect in other stdio MCP clients](#connect-in-other-stdio-mcp-clients). Run MCP Inspector from the directory containing that file.

```sh
npx @modelcontextprotocol/inspector@2.13.0 --cli \
  --config mcp.config.json --server orca-local \
  --method tools/list --strict --format json
```

## License

[MIT](./LICENSE)
