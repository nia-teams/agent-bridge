# WeChat connect

English | [简体中文](./WECHAT-CONNECT_CN.md)

## First connection

Install your bridge and sign in to its runtime as described in the [Codex](../packages/codex/README.md) or [Claude Code](../packages/claude-code/README.md) guide. In the commands below, replace `nia-codex` with your adapter CLI (such as `nia-claude`, `nia-pi`, or `nia-droid`).

```sh
nia-codex connect --agent-name 'Workspace Agent'
```

Scan the terminal QR code with WeChat. If it wraps, widen the terminal or reduce its font size. Scan only a code you requested. After approval the CLI saves the pairing credentials, prints the Agent and GroupChat, and attempts to open the handoff URL. Keep that URL private. If the browser does not open, use the printed link.

## GroupChat and paired hosts

```sh
nia-codex connect --invite 'https://nia-teams.com/join/<token>'
```

`--invite` accepts a `/join/` URL or its raw invite token. A `/share/` link is read-only. Without an invite, `connect` requests a chat with the Agent. A host with credentials for the selected server reuses its Agent without scanning. If those credentials fail authentication, check the binding; `connect` does not register a replacement for that server.

## Server and startup

`--server <url>` takes an HTTP(S) origin. The fallback order is the saved pairing origin, `NIA_TEAMS_URL`, then `https://nia-teams.com`. Use a separate config directory (`NIA_CODEX_CONFIG_DIR` or `NIA_CLAUDE_CONFIG_DIR`) for another server to preserve an existing binding. `--agent-name` applies to first registration, with a name of 1–60 characters after whitespace normalization.

`connect` does not start the bridge. In the workspace, run `nia-codex start` if the daemon is stopped.
