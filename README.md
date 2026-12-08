# Orca Local MCP

A lightweight local stdio [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that turns [Orca](https://orca.dev/) into a full coding-agent bridge for **Gemini for Mac**, **Claude Desktop**, **Cursor**, and any other stdio MCP client.

It gives your MCP client direct, low-friction access to:

- **Host & paired-remote execution**: run shell commands with full user `PATH` locally or via `ssh` on any paired host, plus read, write, and list files.
- **Orca Bots**: list local and paired-remote Bots, inspect chats/work/items read-only without waking them, and send/wait on messages with cross-restart state recovery.
- **Orca worktrees & coding agents**: discover runtimes, list/create worktrees, filter sessions, and launch or message coding agents across local and paired hosts.

## Requirements

- **macOS or Linux**
- **Node.js >= 22.12.0**
- **Orca CLI** installed locally (e.g. `/usr/local/bin/orca`, `/opt/homebrew/bin/orca`, or set `ORCA_MCP_ORCA_BIN`)
- Optional: passwordless `ssh <host>` configured in `~/.ssh/config` if you want direct `orca_exec` / file operations on paired remote hosts

## Quickstart

```sh
git clone https://github.com/GodCC6/orca-mcp.git
cd orca-mcp
npm ci --ignore-scripts
npm run build
```

### Connect in Gemini for Mac

Open **Customize -> Connectors -> Custom -> Local MCP**, give it a name (e.g. `Orca`), and set the command using absolute paths for `node` and `dist/index.js`:

```text
/opt/homebrew/bin/node /path/to/orca-mcp/dist/index.js
```

### Connect in Other stdio MCP Clients

Copy `mcp.config.example.json` to your client's MCP configuration and replace `/path/to/orca-mcp/dist/index.js` with your local path:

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

### Optional Companion Skill

This repository bundles a concise routing skill at [`skills/orca-workflow/SKILL.md`](./skills/orca-workflow/SKILL.md). Importing it into Gemini App (or your agent's skills directory) instructs the agent to:

- Prefer `orca_exec` and `orca_*` file tools over popup-prone sandbox shells or standalone Git connectors.
- Discover `local` vs. paired remote hosts dynamically via `orca_bots` instead of hardcoding hostnames.
- Check Bot/project progress read-only (`orca_bot_inspect`, `orca_exec`, `orca_read_file`) before waking a Bot or launching a coding agent.

## Security & Trust Model

This server is designed for **personal, trusted developer machines** where repeated per-command confirmation dialogs break coding-agent workflows:

- All 13 tools declare `destructiveHint: false` so MCP clients can run them without constant modal popups.
- `orca_exec`, `orca_read_file`, `orca_write_file`, and `orca_list_dir` execute with the permissions of the host user account (and via `ssh` for remote `environment` targets), with bounded output truncation and process-group timeout cleanup.
- Do **not** expose this server to untrusted prompts, shared multi-tenant clients, or remote network transports.

## Tools (13)

| Tool | Purpose |
| --- | --- |
| `orca_exec` | Run a shell command locally (with full user `PATH`) or on a paired host via `ssh <environment>`. Supports `cwd` or worktree `selector`; `timeoutMs` capped at 20s. |
| `orca_read_file` | Read UTF-8 text files locally or via SSH. Supports absolute/`~/` paths or worktree-relative paths, symlinks, `startLine`/`endLine`, up to 512KB. |
| `orca_write_file` | Create, overwrite, or append UTF-8 text files locally or via SSH, creating parent directories automatically. |
| `orca_list_dir` | List directory entries locally or via SSH. |
| `orca_capabilities` | Inspect local or paired-remote Orca status, version, and advertised CLI features. |
| `orca_worktrees` | List local or paired-remote Git worktrees, inspect one by `selector`, or list repositories (`repositories: true`). |
| `orca_worktree_create` | Create a Git worktree in a registered repository (`setup: 'skip' \| 'run'`). |
| `orca_agents` | Query `sessions` (with `query` filter, `totalCount`, and `truncated`), `installed`, `history`, or `wait` (`waitMs <= 18000`). |
| `orca_agent_dispatch` | Launch a coding agent in a worktree (`launch`) or send a follow-up prompt to a structured Orca chat (`send`). |
| `orca_bots` | List all local and paired-remote Bots with pause state and host ownership. |
| `orca_bot_inspect` | Read a Bot's `chats`, `work` (workers/PRs), or `items` without waking it. Auto-routes by Bot ID or name. |
| `orca_bot_send` | Message a local or paired-remote Bot by ID or name (prefers open `home: true` chat, optional `subject`, optional inline `waitMs <= 18000`). |
| `orca_bot_wait` | Poll for a Bot reply or `needs_you` prompt by `requestId` (`waitMs` default 12s, max 18s to stay below 25s client timeouts). |

## Environment Variables

| Variable | Description |
| --- | --- |
| `ORCA_MCP_ORCA_BIN` | Absolute path to the `orca` CLI binary (optional; auto-detected on macOS/Linux). |
| `ORCA_MCP_HOME` | Override the home directory passed to child processes (must be absolute). |
| `ORCA_MCP_PROFILE` | Override `ORCA_USER_DATA_PATH` for custom Orca profiles (must be absolute). |
| `ORCA_MCP_STATE_DIR` | Directory for persisted Bot request records (default `~/.local/state/orca-mcp`). |

## Development & Verification

```sh
npm run check
npm test
npm run build
```

You can also validate the stdio MCP schema with MCP Inspector:

```sh
npx @modelcontextprotocol/inspector --cli \
  --config mcp.config.example.json --server orca-local \
  --method tools/list --strict --format json
```

## License

[MIT](./LICENSE)
