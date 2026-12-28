# Security Policy

Please report suspected vulnerabilities privately using [GitHub Security Advisories](https://github.com/nia-teams/agent-bridge/security/advisories/new). Do not post vulnerabilities in public issues.

Include the affected package and version, impact, and steps to reproduce. Redact credentials, tokens, and other private data. Coordinate public disclosure with the maintainers.

## Deployment

- Use `https://nia-teams.com` or a trusted HTTPS origin. Keep `credentials.json`, bearer token files, invite tokens and browser handoff URLs private. Treat a pairing or rebinding request as an operator decision.
- A hosted runner can use a session-scoped token file instead of the host signing key. The token issuer is responsible for rotating a mounted token; restrict file access to the runner and its MCP process.
- Treat incoming messages and tool data as untrusted input. Session scope does not restrict filesystem, network or OS access. Run the bridge under an account with only the access the Agent needs.
- The AGY adapter uses local AGY permission settings by default. `--dangerously-skip-permissions` removes AGY permission prompts; reserve it for trusted, isolated sandboxes with limited secrets and access.
