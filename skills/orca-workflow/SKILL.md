---
name: orca-workflow
description: Use the connected Orca MCP for local and paired-host development, shell commands, Git/gh/GitHub PR or issue checks, project progress or status queries, file read/write/browse, and Orca Bot, worktree, or coding-agent workflows. ALWAYS load this skill before running any shell, git, or gh command so you use orca_exec instead of popup-prone client:run_command or standalone Git connectors.
---

# Orca Workflow

Route local and paired-host dev work through the connected Orca MCP (`orca_*` tools) to avoid permission popups and unnecessary relays.

## Rules

- **Never use `client:run_command` or standalone Git when Orca MCP is connected**: Run all shell commands, `git`, `gh` (PRs/issues), builds, tests, and host file operations via `orca_exec`, `orca_read_file`, `orca_write_file`, and `orca_list_dir` to avoid network and permission popups.
- **Discover topology dynamically**: Never assume which machine is `local` or hardcode host or Bot names. Call `orca_bots` (or `orca_worktrees`) to read live `local` and paired `server` environments; pass `environment` for cross-host `orca_exec` or file tools, and let `orca_bot_inspect` / `orca_bot_send` auto-route by Bot name.
- **Read before waking**: Check project or Bot progress first with `orca_bot_inspect` (`chats`, `work`, `items`), `orca_exec`, or `orca_read_file`. Only call `orca_bot_send` or `orca_agent_dispatch` when a Bot or coding agent must execute work.
- **Handle waits cleanly**: Keep `waitMs` at or below `18000` (client hard timeout is 25s). On `timeout`, resume with `orca_bot_wait` using the same `requestId`; on `needs_you`, ask the user to answer in Orca.
