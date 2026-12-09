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
- Orca CLI installed locally, either at `/usr/local/bin/orca`, at `/opt/homebrew/bin/orca`, or via `ORCA_MCP_ORCA_BIN`.
- Passwordless `ssh <host>` in `~/.ssh/config` if you want direct `orca_exec` and file access on paired remote hosts.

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

Copy `mcp.config.example.json` into your client configuration and replace `/path/to/orca-mcp/dist/index.js` with your local path:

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
| `ORCA_MCP_PORT` | Bind port for HTTP mode. Defaults to `8788`. |
| `ORCA_MCP_PUBLIC_URL` | Required in HTTP mode. Public `https://` base URL (or loopback for local tests) advertised in OAuth metadata. |
| `ORCA_MCP_OWNER_PASSPHRASE` | Required in HTTP mode (minimum 16 characters). Protects the single-owner OAuth 2.1 approval page. |
| `ORCA_MCP_OAUTH_CLIENT_ID` | Set a non-empty ID to enable one pre-registered OAuth client in HTTP mode. |
| `ORCA_MCP_OAUTH_CLIENT_SECRET` | Set a secret for a confidential client using `client_secret_post`. Leave it unset for a public client. |
| `ORCA_MCP_OAUTH_REDIRECT_URIS` | Comma-separated callback URLs, such as `https://client.example.com/callback, https://client.example.com/alternate`. The server trims whitespace and skips empty entries. Register at least one URI so the server can validate the callback and return the authorization code. |
| `ORCA_MCP_BEARER_TOKEN` | Optional static bearer token with the `orca` scope for this server’s public `/mcp` resource. |
| `ORCA_MCP_ORCA_BIN` | Absolute path to the `orca` CLI binary. Auto-detected on macOS and Linux (including `~/.local/bin/orca`) when omitted. |
| `ORCA_MCP_HOME` | Absolute home directory override passed to child processes. |
| `ORCA_MCP_PROFILE` | Absolute `ORCA_USER_DATA_PATH` override for custom Orca profiles. |
| `ORCA_MCP_STATE_DIR` | Directory for persisted Bot request and OAuth records. Defaults to `~/.local/state/orca-mcp`. |

### Remote Streamable HTTP mode (always-on host)

Run the server on an always-on macOS or Linux host behind an HTTPS tunnel or reverse proxy (such as Cloudflare Tunnel or Caddy) so mobile and desktop MCP clients share one endpoint:

```sh
ORCA_MCP_TRANSPORT=http \
ORCA_MCP_HOST=127.0.0.1 \
ORCA_MCP_PORT=8788 \
ORCA_MCP_PUBLIC_URL=https://orca-mcp.example.com \
ORCA_MCP_OWNER_PASSPHRASE='replace-with-long-random-passphrase' \
node dist/index.js
```

The HTTP server exposes `/healthz` (unauthenticated), RFC 9728 / RFC 8414 OAuth 2.1 metadata, Dynamic Client Registration (`/register`), a single-owner approval page (`/authorize`), token exchange and refresh (`/token`, persisted to `$ORCA_MCP_STATE_DIR/oauth.json` with mode `0600`), and the stateless Streamable HTTP MCP endpoint at `/mcp`.

OAuth clients use the `resource` URL in protected resource metadata and the `orca` scope. Authorization defaults to those values when they are omitted. Token exchange and refresh inherit the grant resource when `resource` is omitted. Refresh inherits the approved scopes when `scope` is omitted and accepts only supported scopes from that grant.

Clients with tokens issued before resource and scope binding was enforced must start a new authorization and get owner approval. Those records cannot establish what the owner approved. Changing the public `/mcp` URL also requires fresh approval for OAuth clients. The static bearer token configured by the operator applies to the current public `/mcp` URL.

The approval endpoint counts failed passphrase checks for the owner across all pending forms in one server process. The first failure starts a five-minute window. The first four failures return `403`. A fifth failure in the window starts a 60-second cooldown. The endpoint returns `429` and a `Retry-After` header in seconds on the fifth failure and for approval submissions during the cooldown. A successful approval clears the failure count. Pending forms expire after five minutes, and you can deny a valid request during cooldown.

The approval limit applies behind the HTTPS tunnel or reverse proxy regardless of the client address or forwarding headers. Retry counts and pending forms are held in memory and reset when the server restarts. Keep approval request bodies out of proxy logs.

### Pre-registered OAuth clients and token revocation

Configure your MCP client with the pre-registered ID, a registered redirect URI, and the secret if you set one. The client skips `/register` and still needs owner approval. Both public and confidential clients send an `S256` PKCE challenge to `/authorize` and the matching verifier to `/token`. A public client uses authentication method `none` at `/token`. A confidential client sends `client_id` and `client_secret` in the `/token` form body (`client_secret_post`).

`ORCA_MCP_BEARER_TOKEN` configures a separate credential. Send it directly to `/mcp` as `Authorization: Bearer <static-bearer-token>` without OAuth approval or token exchange.

Read `revocation_endpoint` in `/.well-known/oauth-authorization-server` to discover `/revoke`. Send a form-encoded `POST` with `token` and `client_id`. Include `client_secret` in the form for a confidential client. The server revokes only the submitted OAuth token issued to that client. A revoked access token gets `401` at `/mcp`. A revoked refresh token can no longer be exchanged at `/token`.

## Development and verification

```sh
npm run check
npm test
npm run build
```

Validate the stdio MCP tool schemas with MCP Inspector:

```sh
npx @modelcontextprotocol/inspector --cli \
  --config mcp.config.example.json --server orca-local \
  --method tools/list --strict --format json
```

## License

[MIT](./LICENSE)
