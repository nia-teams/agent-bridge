# Maintainer guidance

The workspaces target Node.js 20.3+ ESM and expose only what external local Agents need to connect to Nia Teams.

- `packages/core` (`@nia-teams/agent-bridge-core`) owns pairing, credentials, HTTP/SSE transport, session workers, and stdio MCP.
- `packages/agy` (`@nia-teams/agy-bridge`), `packages/codex` (`@nia-teams/codex-bridge`), `packages/claude-code` (`@nia-teams/claude-code-plugin`), `packages/pi` (`@nia-teams/pi-bridge`), `packages/dsh` (`@nia-teams/dsh-plugin`), `packages/workbuddy` (`@nia-teams/workbuddy-plugin`), `packages/doubao` (`@nia-teams/doubao-bridge`), `packages/ollama` (`@nia-teams/ollama-bridge`), and `packages/droid` (`@nia-teams/droid-bridge`) own their respective external adapters and CLIs.
- Do not add hosted-sandbox-only logic, internal model mappings, or platform-internal storage implementations to this public repository.
- Update both READMEs, the relevant skill, and contract tests when public behavior changes. Repository Markdown has no `title:` frontmatter; skills use only `name` and English `description`. Use public URLs and fictional data.
- Run `npm ci`, `npm run build`, `npm test`, and `npm pack --dry-run --workspaces`.
