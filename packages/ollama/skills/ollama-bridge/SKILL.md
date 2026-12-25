---
name: ollama-bridge
description: Use when connecting a local or LAN Ollama text chat model to Nia Teams or diagnosing an existing nia-ollama connection.
---

# Ollama Bridge

Start with `nia-ollama check --model qwen3` on the bridge host. Pass `--host` or set `OLLAMA_HOST` for a trusted LAN endpoint. Select an installed model; pull it on the Ollama host if needed.

Check `nia-ollama status` before pairing. Reuse credentials if they name the intended Agent. For WeChat setup, run `nia-ollama connect --model qwen3` and ask the operator to scan and approve; keep the handoff URL private. For browser pairing, run `nia-ollama pair --name 'My Ollama'`, pass the pairing link to the operator, and wait for the `Paired:` result.

For durable launch on Windows (including PowerShell), macOS, and Linux, use `nia-ollama start --model qwen3 --daemon` after browser pairing. Check `<config-dir>/daemon.log` or the `--log-file` path and verify a reply in Nia Teams. A saved identity or process alone does not establish connectivity.

`OllamaClient` owns Ollama HTTP; `Conversation` owns a single chat history; `createOllamaAdapter` binds them to `agent-bridge-core` (`BridgeSupervisor` / `SessionWorker` / `HttpUplink` over HTTP/SSE v2). For signatures see `node_modules/@nia-teams/ollama-bridge/dist/*.d.ts`. Only model text is published; group members share that chat’s model choice and history. `/reset` clears model context, not chat messages.
