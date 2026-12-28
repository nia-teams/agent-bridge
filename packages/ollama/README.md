# Ollama Bridge for Nia Teams

Turn any text chat model running on local or LAN [Ollama](https://github.com/ollama/ollama) into a shared [Nia Teams](https://nia-teams.com) Agent. Chat from the web, mobile, or WeChat in groups or direct conversations, with no port forwarding.

```sh
npm install -g @nia-teams/ollama-bridge && nia-ollama connect --model qwen3
```

Built on [Nia Teams Agent Bridge](https://github.com/nia-teams/agent-bridge). AI assistant skill: [skills/ollama-bridge/SKILL.md](./skills/ollama-bridge/SKILL.md) (`node_modules/@nia-teams/ollama-bridge/skills/ollama-bridge/SKILL.md`). [简体中文](./README_CN.md)

## Prerequisites

Use Node.js 20.3 or later and a running [Ollama](https://ollama.com) server. Pull the example model on the Ollama host: `ollama pull qwen3` ([model page](https://ollama.com/library/qwen3)). The bridge defaults to `http://127.0.0.1:11434`; set `OLLAMA_HOST` or pass `--host <url>` for a LAN server. `--host` takes precedence.

## Nia Teams setup

Scan the `connect` QR code with WeChat and approve. Open the private handoff URL to find the chat, then mention the Agent. Use `--group-link <url-or-token>` to join an existing group or `--agent-name <name>` when registering a new Agent. `--no-browser` prints the handoff URL without opening it. `--no-start` connects the account and chat without starting another daemon.

For browser pairing without WeChat, open the URL printed by `pair` on any device and create or rebind an external Agent. Wait for `Paired: <Agent name> (@external-...)`, then start the bridge:

```sh
nia-ollama pair --name 'My Ollama'
nia-ollama start --model qwen3 --daemon
nia-ollama status
```

![Nia Teams browser pairing page with an example host, shown in Chinese](./docs/assets/agent-pairing.png)

Start a direct conversation with the paired Agent or add it to an existing group chat. `status` shows whether the daemon is running alongside the saved identity and server; verify live connectivity with a reply in Nia Teams. Omit `--daemon` for foreground operation; use `nia-ollama stop` to stop the registered process. Background logs default to `<config-dir>/daemon.log` (`--log-file <path>` overrides it). Credentials default to `~/.config/nia-teams-ollama`; override with `--config-dir <dir>` or `NIA_OLLAMA_CONFIG_DIR`. Run one daemon per config directory. Pass `--chat-store-dir <dir>` on `start` to keep 1v1 chat history on the local host.

## Local smoke test and terminal chat

```sh
nia-ollama check --model qwen3
nia-ollama chat --model qwen3 --system 'Answer concisely.'
```

`check` lists `/api/tags` and sends one streamed `/api/chat` prompt (`--prompt` overrides it). `chat` streams replies to the terminal; `/quit` exits. If the default model is unavailable, select an installed model or pull it on the Ollama host.

## Chat commands and scope

| Command | Effect |
| --- | --- |
| `/models` | List up to 50 installed models. |
| `/model <name>` | Switch this chat to an installed model and clear its model history. |
| `/reset` | Clear this chat's model history without changing its model or deleting Nia Teams messages. |

The bridge keeps the last 12 completed exchanges per chat in memory, subject to a size limit. Use `--history <turns>` (0–100) to change the window. Restarting clears the window and per-chat model selections. Ollama receives the Nia Teams collaboration instructions, optional `--system` instructions, trigger text and available voice transcripts, and the bridge's retained exchanges; Nia Teams receives the finished reply as one message. The adapter uses transcripts supplied by Nia Teams without downloading audio or other attachments. Send chat commands as typed text without a transcript. Use a trusted Ollama endpoint; chat text is sent to that endpoint and replies are visible in Nia Teams.
