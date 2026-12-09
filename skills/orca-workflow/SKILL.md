---
name: orca-workflow
description: Use the connected Orca MCP for local and paired-host development, shell commands, Git/gh/GitHub PR or issue checks, project progress or status queries, file read/write/browse, and Orca Bot, worktree, or coding-agent workflows. ALWAYS load this skill before running any shell, git, or gh command so you use orca_exec instead of popup-prone client:run_command or standalone Git connectors.
---

# Orca Workflow

Route local and paired-host dev work through the connected Orca MCP (`orca_*` tools) to avoid permission popups and unnecessary relays.

## Find the remote tool in Gemini

Use the `orca_*` tool for the task if it is already available. Otherwise, search the current turn's connected-app tools for Orca and load the matching tool by its advertised full name. For a connection check, call the read-only `orca_bots` tool. An empty `servers` array from `client:list_mcp` can occur even when remote Orca calls succeed.

If tool discovery cannot find the Orca tool, pause the Orca operation. Tell the user the tool is unavailable in this turn. Ask them to type `@Orca`, select **Orca** under **Connected apps** (关联的应用), and resend their request. Keep the pending operation on Orca rather than falling back to `client:run_command` or standalone Git. If an actual Orca call returns an error, report that error.

## Rules

- **Never use `client:run_command` or standalone Git when Orca MCP is connected**: Run all shell commands, `git`, `gh` (PRs/issues), builds, tests, and host file operations via `orca_exec`, `orca_read_file`, `orca_write_file`, and `orca_list_dir` to avoid network and permission popups.
- **Discover topology dynamically**: Never assume which machine is `local` or hardcode host or Bot names. Call `orca_bots` (or `orca_worktrees`) to read live `local` and paired `server` environments; pass `environment` for cross-host `orca_exec` or file tools, and let `orca_bot_inspect` / `orca_bot_send` auto-route by Bot name.
- **Read before waking**: Check project or Bot progress first with `orca_bot_inspect` (`chats`, `work`, `items`), `orca_exec`, or `orca_read_file`. Only call `orca_bot_send` or `orca_agent_dispatch` when a Bot or coding agent must execute work.
- **Handle waits cleanly**: Keep `waitMs` at or below `18000` (client hard timeout is 25s). On `timeout`, resume with `orca_bot_wait` using the same `requestId`; on `needs_you`, ask the user to answer in Orca.
