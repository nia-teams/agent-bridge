import test from 'node:test';
import assert from 'node:assert/strict';
import { acpToolActivity, formatCurrentToolActivity as activity, SdkToolActivity, THINKING_ACTIVITY } from '../dist/index.js';

test('normalizes common harness names, Nia prefixes and documented argument spellings', () => {
  for (const name of ['Bash', 'bash', 'run_command', 'command_execution', 'execute_command', 'Execute']) {
    assert.equal(activity(name, { CommandLine: 'npm test' }), 'npm test', name);
  }
  for (const name of ['Read', 'read_file', 'view_file']) assert.equal(activity(name, { AbsolutePath: 'C:\\repo\\main.ts' }), 'Reading file · main.ts…', name);
  for (const name of ['Edit', 'MultiEdit', 'edit_file', 'replace_file_content', 'multi_replace_file_content']) assert.equal(activity(name, { filePath: '/src/main.ts' }), 'Editing file · main.ts…', name);
  for (const name of ['Write', 'write_file', 'write_to_file', 'create_file']) assert.equal(activity(name, { target_file: '/src/main.ts' }), 'Writing file · main.ts…', name);
  for (const name of ['Grep', 'Glob', 'grep_search', 'find_by_name', 'search_files']) assert.equal(activity(name, { Pattern: '*.ts' }), 'Searching files · *.ts…', name);
  for (const name of ['LS', 'list_dir', 'list_files']) assert.equal(activity(name, { DirectoryPath: '/work/src' }), 'Listing directory · src…', name);
  for (const name of ['WebSearch', 'web_search', 'search_web']) assert.equal(activity(name, { Query: 'new releases' }), 'Searching for new releases…', name);
  for (const name of ['WebFetch', 'web_fetch', 'read_url_content']) assert.equal(activity(name, { Url: 'https://example.com/a' }), 'Fetching example.com / a…', name);
  for (const name of ['Agent', 'Task', 'Subagent']) assert.equal(activity(name, { prompt: '# Review copy\nprivate notes' }), 'Starting subtask · Review copy…', name);
  for (const name of ['chat_history', 'mcp__nia__chat_history', 'mcp__nia_deferred__chat_history', 'mcp__nia-teams__chat_history', 'nia___chat_history', 'nia:chat_history']) assert.equal(activity(name), 'Reading chat history…', name);
  assert.equal(activity('tool_search', { query: 'chat' }), 'Searching tools…');
  assert.equal(activity('mcp__nia__gitlab', { action: 'create_mr', repo: 'project', source: 'feature', target: 'main' }), 'Creating MR · project · feature → main…');
  assert.equal(activity('nia-teams___remind', { action: 'delete' }), 'Deleting reminder…');
  assert.equal(activity('grep', { pattern: 'first', Query: 'second' }), 'Searching files · first…');
  assert.equal(activity('find', { pattern: '*.ts' }), 'Searching files · *.ts…');
  assert.equal(activity('find'), 'Searching files…');
  assert.equal(activity('read', { path: '/primary/one.ts', filePath: '/second/two.ts' }), 'Reading file · one.ts…');
});

test('uses the same credential-redacted, bounded shell preview for current and ACP activity', () => {
  for (const [name, args, label] of [
    ['bash', { command: 'ls -la /tmp' }, 'ls -la /tmp'],
    ['Bash', { command: 'git status\ngit diff' }, 'git status'],
    ['shell', { command: '\n  python3 run.py --port 8080\r\necho later' }, 'python3 run.py --port 8080'],
    ['bash', { description: '  Inspect\n project files!?  ', command: '# Alternate caption\nls' }, 'Inspect project files…'],
    ['bash', { description: 'Check TOKEN=secret.' }, 'Check TOKEN=[redacted]…'],
    ['bash', { description: '   ', cmd: '\n# 检查配置。\nls -la' }, '检查配置…'],
    ['bash', { command: '# Check https://user:pass@host\ncurl https://host' }, 'Check https://[redacted]@host…'],
    ['bash', { command: '#!/bin/bash\n# A script\npytest -q' }, '#!/bin/bash'],
    ['bash', { command: '# TODO: do not show as a caption\nnpm run build' }, '# TODO: do not show as a caption'],
    ['bash', { command: 'TOKEN=secret curl https://user:pass@host' }, 'TOKEN=[redacted] curl https://[redacted]@host'],
    ['bash', { command: 'curl -H "Authorization: Bearer top-secret" https://host' }, 'curl -H "Authorization: [redacted]'],
    ['bash', { command: `TOKEN=${'x'.repeat(120)} echo safe` }, 'TOKEN=[redacted] echo safe'],
    ['bash', { command: `echo ${'x'.repeat(120)}` }, `echo ${'x'.repeat(90)}…`],
    ['bash', { description: 'x'.repeat(120) }, `${'x'.repeat(95)}…`],
    ['bash', undefined, 'Running command…'],
  ]) {
    assert.equal(activity(name, args), label, name);
    assert.equal(acpToolActivity({ name, rawInput: args }), label, name);
  }
});

test('preserves terminal verbs and desktop shell presentation', () => {
  for (const [args, label] of [
    [{ action: 'terminal_create', description: 'Ignored', command: 'pwd' }, 'Starting background task…'],
    [{ action: 'terminal_list' }, 'Listing background tasks…'],
    [{ action: 'terminal_read' }, 'Reading background output…'],
    [{ action: 'terminal_write' }, 'Sending background input…'],
    [{ action: 'terminal_signal' }, 'Signaling background task…'],
    [{ action: 'terminal_destroy' }, 'Stopping background task…'],
    [{ action: 'constructor' }, 'Running command…'],
    [null, 'Running command…'],
  ]) assert.equal(activity('shell', args), label);
  assert.equal(activity('mac_shell', { command: '# Check file\nls' }), 'Running Mac command · Check file…');
  assert.equal(activity('win_shell', { command: 'git status' }), 'Running Windows command…');
  assert.equal(activity('mac_shell', { command: '# TOKEN=secret\necho' }), 'Running Mac command · TOKEN=[redacted]…');
  assert.equal(activity('win_shell', { command: `# TOKEN=${'x'.repeat(120)}\necho` }), 'Running Windows command · TOKEN=[redacted]…');
});

test('preserves Cloud summaries, bounded details and safe unknown/malformed fallbacks', () => {
  assert.equal(THINKING_ACTIVITY, 'Thinking…');
  assert.equal(activity('Read', { path: '/managed-skills/ops/SKILL.md' }), 'Loading skill · ops…');
  assert.equal(activity('Edit', { path: '/workspace/MEMORY.md' }), 'Updating memory…');
  assert.equal(activity('read', { path: 'TEAM.md' }), 'Reading team context…');
  assert.equal(activity('fetch_file', { from: 'https://example.com/files/My%20Guide.md?secret=hidden' }), 'Copying cross-team file · My Guide.md…');
  assert.equal(activity('WebFetch', { url: 'https://u:pw@www.example.com/a/b/c/d?q=secret#private' }), 'Fetching example.com / a/b/c…');
  assert.equal(activity('web_fetch', { url: 'not a URL' }), 'Fetching web page…');
  assert.equal(activity('browser', { action: 'navigate', params: { action: 'goto', url: 'https://www.example.com/a/b?token=hidden' } }), 'Opening example.com / a/b…');
  assert.equal(activity('browser', { action: 'interact', params: { action: 'type', text: 'private' } }), 'Typing…');
  assert.equal(activity('web_search', { query: '\x1b[31m hello\n\tworld \x1b[0m' }), 'Searching for hello world…');
  assert.equal(activity('chat_search', { query: 'one two three four five six seven eight nine' }), 'Searching chats for one two three four five six seven…');
  assert.equal(activity('search_web', { query: 'q'.repeat(100) }), `Searching for ${'q'.repeat(64)}…`);
  assert.equal(activity('Read', ['malformed']), 'Reading file…');
  for (const name of [undefined, 'toString', 'mcp__private__read', 'unknown_utility']) assert.equal(activity(name, { command: 'private' }), 'Working…');
});

test('ACP native and Nia tools follow hosted title selection and redact credential-bearing previews', () => {
  assert.equal(acpToolActivity({ name: 'read_file', title: 'Read project', rawInput: { AbsolutePath: '/project/index.ts' } }), 'Reading file · index.ts…');
  assert.equal(acpToolActivity({ kind: 'search', rawInput: { Query: 'project' } }), 'Searching files · project…');
  assert.equal(acpToolActivity({ kind: 'execute', title: 'Run command', rawInput: { CommandLine: '# Check the configuration\necho hello' } }), 'Check the configuration…');
  assert.equal(acpToolActivity({ name: 'run_command', rawInput: { CommandLine: 'API_KEY="token with spaces" tool --url https://user:pass@example.com/path' } }), 'API_KEY=[redacted] tool --url https://[redacted]@example.com/path');
  assert.equal(acpToolActivity({ title: 'Call service · Authorization: Bearer top-secret' }), 'Call service · Authorization: [redacted]');
  assert.equal(acpToolActivity({ title: 'MCP Tool web_search', rawInput: { server: 'nia', toolName: 'web_search', arguments: { query: 'release notes' } } }), 'Searching for release notes…');
  assert.equal(acpToolActivity({ kind: 'execute', title: 'Check the runtime' }), 'Check the runtime');
  assert.equal(acpToolActivity({ name: 'mcp__nia-teams__shell', rawInput: { args: { command: 'npm test\ngit status' } } }), 'npm test');
  for (const status of ['completed', 'failed', 'cancelled']) assert.equal(acpToolActivity({ status, kind: 'read' }), undefined);
  assert.equal(acpToolActivity({}), undefined);
});

test('ACP third-party MCP tools never use native names, kinds, or command previews', () => {
  for (const [name, fields] of [
    ['read', { AbsolutePath: '/project/index.ts' }],
    ['search', { Query: 'project' }],
    ['bash', { command: 'echo private' }],
  ]) {
    assert.equal(acpToolActivity({ title: `MCP Tool ${name}`, kind: name, rawInput: fields }), 'Working…', name);
    assert.equal(acpToolActivity({ title: name, kind: name, rawInput: { ...fields, server: 'third-party', tool: name } }), 'Working…', name);
    assert.equal(acpToolActivity({ name: `mcp__third_party__${name}`, rawInput: fields }), 'Working…', name);
  }
  assert.equal(acpToolActivity({ server: 'third-party', name: 'mcp__nia__send_message' }), 'Working…');
});

test('ACP Nia MCP tools require exact catalog names', () => {
  assert.equal(acpToolActivity({ title: 'MCP Tool send_message', rawInput: { server: 'nia' } }), undefined);
  for (const name of ['unknown_utility', 'search', 'bash', 'read_file']) {
    assert.equal(acpToolActivity({ name, kind: 'execute', rawInput: { server: 'nia', command: 'echo private' } }), 'Working…', name);
  }
  assert.equal(acpToolActivity({ rawInput: { server: 'nia', command: 'echo private' } }), 'Working…');
});


test('send_message is invisible and does not replace SDK tool progress', () => {
  const sdk = new SdkToolActivity();
  const bash = { name: 'Bash', id: 'command', input: { command: 'pwd' } };
  const names = ['send_message', 'mcp__nia__send_message', 'mcp__nia-teams__send_message', 'nia___send_message'];
  assert.equal(sdk.startBatch([{ name: names[1] }, bash]), 'pwd');
  for (const name of names) {
    assert.equal(activity(name, { content: 'private' }), undefined, name);
    assert.equal(acpToolActivity({ name }), undefined, name);
    assert.equal(sdk.start({ name }), undefined, name);
    assert.equal(sdk.progress(name), undefined, name);
    assert.equal(sdk.progress('bash', 'command'), 'pwd', name);
  }
});
