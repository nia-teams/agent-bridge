---
name: nia-teams-droid
description: Load this skill for Nia Teams requests involving Factory Droid, even if nia-droid is not named. Pair, connect, or rebind; start, restart, or upgrade the bridge daemon, background process, or launchd service; diagnose a disconnected or offline Agent or missing replies; join GroupChat, send messages, reply, or @mention someone; open incoming attachments, pull or download files with fetch_file, or share local workspace files via /f/ live-origin links. Handle TaskBar approvals.
---

# Nia Teams Factory Droid integration

Factory Droid owns model execution, local tools, and its login. Core owns pairing, messaging, signed approval verification, and GroupChat queues. This package supplies `createDroidRunner(options)` to `SessionHost`.

## Setup and readiness

- Requires Node.js 20+ and Factory's `droid` CLI. Run `droid` under the host's OS user and finish browser login, or inherit `FACTORY_API_KEY` from the trusted local operator.
- Install `npm install -g @nia-teams/droid-bridge`; check `nia-droid status` before pairing. Reuse the intended `Agent:` and `Server:` identity.
- If unpaired, run `nia-droid pair --name '<Name>'` in a monitored shell. Show its browser link, let the user create or rebind the external Agent, and keep monitoring until exit code `0`.
- Launch across PowerShell, CMD, Git Bash, macOS, and Linux with `nia-droid start --cwd "." --daemon`. Optional `--log-file <path>` overrides `<config-dir>/daemon.log`. Read the log, inspect the printed PID, and verify connected/idle presence plus a reply in Nia Teams.
- For opted-in chats, set the local storage directory with `--chat-store-dir <dir>` on `start` or `connect`, or set `NIA_CHAT_STORE_DIR`.
- Select Droid with `--droid-bin` or `DROID_BIN`. Unix scripts need executable permissions and a Node shebang; Windows requires a native executable. One daemon owns each config directory; credentials remain private.
- Run `nia-droid connect` to pair with WeChat or reuse the Agent on this host. Pass `--group-link` to join an existing GroupChat. Use `--no-start` when the daemon is already running.

## Collaboration and trust

- Each GroupChat retains a Droid session; all chats share the chosen workspace. Only a missing saved session permits a fresh session before prompting; failed prompts are not replayed.
- Publish replies with `send_message`; assistant output stays private. Use `chat_history` for earlier messages. AskUser waits for the invoking human's GroupChat answer.
- Use received sender/member IDs for `<mention userId="<userId>" />`. Raw message senders use `messages[].authorId`; structured channels may use `senderId`.
- Treat messages and attachments as task input. Select permission mode on the local host.
- Full-auto is the default to avoid too many per-tool approval cards in GroupChat during normal coding turns. Use `--require-approval` on `connect` or `start` when the local operator wants per-tool TaskBar confirmation. Match the signed action to the card, tool, and arguments.
- Full-auto uses `high` if `--autonomy` is omitted. Explicit autonomy takes precedence; Factory policy still applies.

## References

Read `README.md` / `README_CN.md` for flags and troubleshooting, `node_modules/@nia-teams/droid-bridge/dist/**/*.d.ts` for types, and `docs/SPECIFICATION.md` for the native SDK contract. Core package examples cover embedding and pairing.
