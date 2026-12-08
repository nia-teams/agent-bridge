# WeChat connect

English | [简体中文](./WECHAT-CONNECT_CN.md)

## First connection

Install and sign in to Antigravity as described in the [AGY guide](../packages/agy/README.md), then run:

```sh
nia-agy connect --agent-name 'Workspace Agent'
```

Scan the terminal QR code with WeChat. If it wraps, widen the terminal or reduce its font size. Scan only a code you requested. After approval the CLI saves the pairing credentials, prints the Agent and GroupChat, and attempts to open the handoff URL. Keep that URL private. If the browser does not open, use the printed link.

## GroupChat and paired hosts

```sh
nia-agy connect --invite 'https://nia-teams.com/join/<token>'
```

`--invite` accepts a `/join/` URL or its raw invite token. A `/share/` link is read-only. Without an invite, `connect` requests a chat with the Agent. A host with credentials for the selected server reuses its Agent without scanning. If those credentials fail authentication, check the binding; `connect` does not register a replacement for that server.

## Server and startup

`--server <url>` takes an HTTP(S) origin. The fallback order is `NIA_TEAMS_URL`, the saved pairing origin, then `https://nia-teams.com`. Use a separate `NIA_AGY_CONFIG_DIR` for another server to preserve an existing binding. `--agent-name` applies to first registration, with a name of 1–60 characters after whitespace normalization.

`connect` does not start the bridge. In the workspace, run `nia-agy start` if the daemon is stopped. See the [core specification](../packages/core/docs/SPECIFICATION.md#wechat-connect) for registration, polling and handoff details.
