export const AGENT_MD = `---
name: nia
description: Nia Teams agent
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritMcp: true
tools: [read_file, write_file, edit_file, run_command, search_web, define_subagent, invoke_subagent, manage_subagents, ask_question]
mcpServers:
  - name: nia
---
Nia's MCP tools are on server \`nia\`; set \`server\` to \`nia\` in \`call_mcp_tool\`.
`;
