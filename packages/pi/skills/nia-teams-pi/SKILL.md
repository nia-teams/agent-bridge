---
name: nia-teams-pi
description: Use when installing, starting, or embedding the Nia Teams bridge for Pi Coding Agent.
---

The bridge receives Nia Teams tasks and sends session events over the Agent Bridge HTTP/SSE API. Pi owns model credentials, workspace tools, and session history. Configure Pi model credentials as the OS user running the bridge and ensure `pi` is on `PATH` (or set `--pi-bin`, `NIA_PI_BIN`, or `PI_BIN`).

Use `send_message` from the bundled Pi extension to publish to GroupChat. Call listed eager tools by name; discover deferred tools through `nia_search_tools`, then invoke them with `nia_call_tool`. Transcript text is separate from published chat replies.

Tool execution uses Pi's host permissions; interactive extension dialogs are canceled in RPC mode. A chat message does not grant permissions.

For embedding, pass `createPiAdapter` through the core `BridgeSupervisor` adapter factory. Find signatures in `node_modules/@nia-teams/pi-bridge/dist/**/*.d.ts`.
