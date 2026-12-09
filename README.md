# Orca Local MCP

> Turn your idle Gemini App quota into an Antigravity-grade coding agent, powered by Orca.

Google AI subscriptions meter Gemini App and Antigravity separately. Many developers burn through Antigravity while leaving their Gemini App quota unused, because Gemini App runs shell commands in a restricted sandbox that prompts on network access and cannot reach host credentials or paired machines.

Orca Local MCP uses stdio by default and supports Streamable HTTP for single-owner remote access. Both transports use the [Model Context Protocol](https://modelcontextprotocol.io/).

It connects clients such as Gemini App, Claude Desktop, and Cursor to your host shell and files. Those clients can also reach paired hosts over SSH and use your worktrees and Bots in [Orca](https://orca.dev/).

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

### Automatic tool selection in the Gemini web app and Gemini for Mac

Tests with Orca MCP 0.3.0 on 2026-12-09 showed the same limitation in both clients. Even with the remote server connected, Gemini can load `orca-workflow` automatically and skip the Orca tools. For example, it may answer a question about open pull requests from memory.

To request the routing instructions, invoke `@orca-workflow`. If the remote tool is missing in Gemini for Mac, type `@Orca` in the message box, select **Orca** under **Connected apps** (关联的应用), and resend your request. The skill and the connected app appear as separate suggestions.

To verify the connection, ask Gemini to call `orca_bots`. In the 2026-12-09 Mac test, `client:list_mcp` returned `servers: []` in the same turn that `orca_bots` succeeded. You can confirm a call in the [MCP request log](#diagnose-a-missing-tool-call).

## Security and trust model

In stdio mode, a trusted local MCP client starts Orca MCP and exchanges messages over the process's standard input and output. The MCP connection stays on the local machine.

Remote Streamable HTTP supports one owner and the clients they control. The owner controls the reverse proxy or tunnel that terminates TLS and forwards plain HTTP to Orca MCP on the same host's loopback interface. The owner approves trusted clients on the OAuth approval page. Anyone with the passphrase can approve a client, so keep it private.

A trusted stdio client or an authorized HTTP client can run commands and read or write files with the permissions of the account running Orca MCP. On paired hosts, those tools use the configured SSH account's permissions. Sharing access lets others act with those permissions and read any credentials those accounts can access. The tools declare `destructiveHint: false`, so your client can invoke them without a confirmation prompt.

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
| `ORCA_MCP_OAUTH_CLIENT_ID` | Set a non-empty ID to enable one pre-registered OAuth client in HTTP mode. |
| `ORCA_MCP_OAUTH_CLIENT_SECRET` | Set a secret for a confidential client using `client_secret_post`. Leave it unset for a public client. |
| `ORCA_MCP_OAUTH_REDIRECT_URIS` | Comma-separated callback URLs, such as `https://client.example.com/callback, https://client.example.com/alternate`. The server trims whitespace and skips empty entries. Register at least one URI so the server can validate the callback and return the authorization code. |
| `ORCA_MCP_BEARER_TOKEN` | Optional static bearer token with the `orca` scope for this server’s public `/mcp` resource. |
| `ORCA_MCP_ORCA_BIN` | Absolute path to the Orca CLI executable. If unset, the server uses the platform search order in [Requirements](#requirements). |
| `ORCA_MCP_HOME` | Absolute home directory override passed to child processes. |
| `ORCA_MCP_PROFILE` | Absolute `ORCA_USER_DATA_PATH` override for custom Orca profiles. |
| `ORCA_MCP_STATE_DIR` | Directory for persisted Bot request and OAuth records. Defaults to `~/.local/state/orca-mcp`. |

## Deploy remote Streamable HTTP

Run Orca MCP on a macOS or Linux host you control. Limit access to your trusted clients because their tool calls run with the host account's permissions.

Terminate TLS at a reverse proxy or tunnel you control. Forward plain HTTP to `127.0.0.1:8788` on the same host. Dedicate an HTTPS origin to Orca MCP and preserve all request paths so MCP and OAuth routes are reachable.

Build Orca MCP using the [quickstart](#quickstart).

In the built checkout, set `ORCA_MCP_PUBLIC_URL` to the root of the public HTTPS origin. A trailing slash is optional. Replace the placeholder with a private, random passphrase of at least 16 characters.

```sh
ORCA_MCP_TRANSPORT=http \
ORCA_MCP_HOST=127.0.0.1 \
ORCA_MCP_PORT=8788 \
ORCA_MCP_PUBLIC_URL=https://orca-mcp.example.com \
ORCA_MCP_OWNER_PASSPHRASE='replace-with-long-random-passphrase' \
node dist/index.js
```

This Caddyfile terminates TLS and forwards the entire public origin to the loopback listener. Replace `orca-mcp.example.com` in both examples with your hostname.

```caddyfile
orca-mcp.example.com {
	reverse_proxy 127.0.0.1:8788
}
```

On the host, check that the backend is running with `curl -fsS http://127.0.0.1:8788/healthz`.

### Verify OAuth discovery

From a machine that can reach the public origin, run these requests without credentials. Use your hostname in place of `orca-mcp.example.com`.

```sh
curl -sS -i https://orca-mcp.example.com/mcp
curl -fsS https://orca-mcp.example.com/.well-known/oauth-protected-resource/mcp
curl -fsS https://orca-mcp.example.com/.well-known/oauth-authorization-server
```

- `/mcp` returns `401 Unauthorized`. Its `WWW-Authenticate` header advertises the protected resource metadata URL ending in `/.well-known/oauth-protected-resource/mcp`.
- The protected resource metadata returns `https://orca-mcp.example.com/mcp` as `resource` and lists `https://orca-mcp.example.com/` in `authorization_servers`.
- The authorization server metadata returns `https://orca-mcp.example.com/` as `issuer` and advertises `/authorize`, `/token`, and `/register` URLs on that origin.

Configure your MCP client with `https://orca-mcp.example.com/mcp`. Enter the owner passphrase on the OAuth approval page only for a client you intend to authorize. Orca MCP stores OAuth state in `oauth.json` under `ORCA_MCP_STATE_DIR` with file mode `0600`.

OAuth clients use the `resource` URL in protected resource metadata and the `orca` scope. Authorization defaults to those values when they are omitted. Token exchange and refresh inherit the grant resource when `resource` is omitted. Refresh inherits the approved scopes when `scope` is omitted and accepts only supported scopes from that grant.

When upgrading from 0.3.0 tokens issued before resource and scope binding, authorize each connected OAuth client again once. Those records cannot establish what the owner approved. Changing the public `/mcp` URL also requires fresh approval for OAuth clients. The static bearer token configured by the operator applies to the current public `/mcp` URL.

The approval endpoint counts failed passphrase checks for the owner across all pending forms in one server process. The first failure starts a five-minute window. The first four failures return `403`. A fifth failure in the window starts a 60-second cooldown. The endpoint returns `429` and a `Retry-After` header in seconds on the fifth failure and for approval submissions during the cooldown. A successful approval clears the failure count. Pending forms expire after five minutes, and you can deny a valid request during cooldown.

The approval limit applies behind the HTTPS tunnel or reverse proxy regardless of the client address or forwarding headers. Retry counts and pending forms are held in memory and reset when the server restarts. Keep approval request bodies out of proxy logs.

### Diagnose a missing tool call

Orca MCP writes one JSON record per diagnostic event to stderr. With launchd, read the file configured as `StandardErrorPath`. Look up the server-generated `X-Request-Id` from the HTTP response, or use the UTC timestamp and tool name if your client hides headers. For a log file named `orca-mcp.log`, this command shows all events for one request:

```sh
jq -Rc --arg id 'REQUEST_ID' 'fromjson? | select(.requestId == $id)' orca-mcp.log
```

Within a batch, use `callId` to follow one RPC. For stdio, match `tool_start` and `tool_end` by `callId` in the MCP client's stderr capture.

| Log evidence | What the server observed |
| --- | --- |
| `http_request` followed by `http_finish` with status `401` | The request reached `/mcp` and failed bearer authentication before a tool ran. |
| `rpc_done` with `rejected` or `error` and no `tool_start` | The SDK answered before the tool handler ran. Check the requested tool and its arguments. |
| `tool_end` with `errorSource: "orca_cli"` | The Orca CLI returned an error. Known codes such as `POLICY_DECISION_DENY` are preserved. Unrecognized codes are grouped as `unrecognized_error`. |
| `tool_end` for `orca_exec` with `outcome: "ok"` and a nonzero `exitCode` | The MCP tool returned the command result. The command failed even if the HTTP status was `200`. |
| `http_finish` with `outcome: "disconnected"` | The connection closed before the HTTP response finished. Check the tool result separately before retrying a write. |

An HTTP completion records what the server sent. Only the client can confirm it used the result. If there is no arrival record in the time window, check the client, tunnel and log coverage. Arguments, file contents, command output and credentials stay out of these records.

### Pre-registered OAuth clients and token revocation

Configure your MCP client with the pre-registered ID, a registered redirect URI, and the secret if you set one. The client skips `/register` and still needs owner approval. Both public and confidential clients send an `S256` PKCE challenge to `/authorize` and the matching verifier to `/token`. A public client uses authentication method `none` at `/token`. A confidential client sends `client_id` and `client_secret` in the `/token` form body (`client_secret_post`).

`ORCA_MCP_BEARER_TOKEN` configures a separate credential. Send it directly to `/mcp` as `Authorization: Bearer <static-bearer-token>` without OAuth approval or token exchange.

Read `revocation_endpoint` in `/.well-known/oauth-authorization-server` to discover `/revoke`. Send a form-encoded `POST` with `token` and `client_id`. Include `client_secret` in the form for a confidential client. The server revokes only the submitted OAuth token issued to that client. A revoked access token gets `401` at `/mcp`. A revoked refresh token can no longer be exchanged at `/token`.

#### Browser and native client support

Use a native Streamable HTTP client and connect to `/mcp` on the origin set by `ORCA_MCP_PUBLIC_URL`. Send `Authorization: Bearer <token>` with an OAuth access token or the static token set by `ORCA_MCP_BEARER_TOKEN`.

A native client can open the `/authorize` page in your browser for owner approval. The native client sends the MCP requests using the access token it obtains after approval. A web app served from another origin cannot call `/mcp` directly. The server has no setting to enable cross-origin requests to `/mcp`.

The server returns `Mcp-Session-Id` during initialization. The MCP SDK's Streamable HTTP client sends it with later requests. If you implement the transport yourself, send the same session ID on tool calls and their cancellation requests so the server can match them.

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
