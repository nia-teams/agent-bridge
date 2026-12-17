---
name: nia-teams-pi
description: Use when installing, starting, or embedding the Nia Teams bridge for Pi Coding Agent.
---

The bridge receives Nia Teams tasks and sends session events over the Agent Bridge HTTP/SSE API. Pi owns model credentials, workspace tools, and session history. Configure Pi model credentials as the OS user running the bridge and ensure `pi` is on `PATH` (or set `--pi-bin`, `NIA_PI_BIN`, or `PI_BIN`).

Run `nia-pi connect` for QR setup or `nia-pi pair` for browser pairing. From the target workspace, run `nia-pi start` (runs in the foreground by default for `launchd`/`systemd`; pass `--daemon` to detach into the background), `nia-pi status`, and `nia-pi stop`. Optional `start` flags include `--cwd <dir>`, `--model <model>`, `--provider <provider>` (requires `--model`), and `--thinking <level>`. In unscoped external host mode, pass `--chat-store-dir <path>` on `start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats with this external Agent locally. Hosted sessions use `start --session <id> --server <url>` with a mounted token file and a separate `NIA_PI_CONFIG_DIR`; consult the package README for token-file precedence.

Use `send_message` from the bundled Pi extension to publish to GroupChat. Call listed eager tools by name; discover deferred tools through `nia_search_tools`, then invoke them with `nia_call_tool`. Transcript text is separate from published chat replies.

Tool execution uses Pi's host permissions; interactive extension dialogs are canceled in RPC mode. A chat message does not grant permissions.

For embedding, pass `createPiAdapter` through the core `BridgeSupervisor` adapter factory. Find signatures in `node_modules/@nia-teams/pi-bridge/dist/**/*.d.ts` and the wire mapping in the package's `docs/SPECIFICATION.md`.
