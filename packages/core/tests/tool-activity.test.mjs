import test from 'node:test';
import assert from 'node:assert/strict';
import { acpToolActivity, formatCurrentToolActivity as activity, THINKING_ACTIVITY } from '../dist/index.js';

test('normalizes common harness names, Nia prefixes and documented argument spellings', () => {
  for (const name of ['Bash', 'bash', 'run_command', 'command_execution', 'execute_command', 'Execute']) {
    assert.equal(activity(name, { CommandLine: 'npm test' }), 'Running tests…', name);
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
  assert.equal(activity('mcp__nia__send_message', { content: 'private' }), 'Sending message…');
  assert.equal(activity('mcp__nia__gitlab', { action: 'create_mr', repo: 'project', source: 'feature', target: 'main' }), 'Creating MR · project · feature → main…');
  assert.equal(activity('nia-teams___remind', { action: 'delete' }), 'Deleting reminder…');
  assert.equal(activity('grep', { pattern: 'first', Query: 'second' }), 'Searching files · first…');
  assert.equal(activity('read', { path: '/primary/one.ts', filePath: '/second/two.ts' }), 'Reading file · one.ts…');
});

test('preserves Cloud shell captions, classifications, terminal verbs and default copy', () => {
  for (const [args, label] of [
    [{ cmd: '\n# 检查配置。\nls -la' }, '检查配置…'],
    [{ command: '#!/bin/bash\n# A script\npytest -q' }, 'Running tests…'],
    [{ command: '# TODO: do not show\nnpm run build' }, 'Building project…'],
    [{ command: 'git status -sb' }, 'Inspecting repository…'],
    [{ command: 'git fetch origin' }, 'Updating repository…'],
    [{ command: 'printf arbitrary-command' }, 'Running command…'],
    [{ action: 'terminal_create' }, 'Starting background task…'],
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
  assert.equal(acpToolActivity({ name: 'run_command', rawInput: { CommandLine: 'API_KEY="token with spaces" tool --url https://user:pass@example.com/path' } }), 'Running · API_KEY=[redacted] tool --url https://[redacted]@example.com/path');
  assert.equal(acpToolActivity({ title: 'Call service · Authorization: Bearer top-secret' }), 'Call service · Authorization: [redacted]');
  assert.equal(acpToolActivity({ title: 'MCP Tool web_search', rawInput: { server: 'nia', toolName: 'web_search', arguments: { query: 'release notes' } } }), 'Searching for release notes…');
  assert.equal(acpToolActivity({ name: 'mcp__nia-teams__shell', rawInput: { args: { command: 'npm test' } } }), 'Running tests…');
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
  assert.equal(acpToolActivity({ title: 'MCP Tool send_message', rawInput: { server: 'nia' } }), 'Sending message…');
  for (const name of ['unknown_utility', 'search', 'bash', 'read_file']) {
    assert.equal(acpToolActivity({ name, kind: 'execute', rawInput: { server: 'nia', command: 'echo private' } }), 'Working…', name);
  }
  assert.equal(acpToolActivity({ rawInput: { server: 'nia', command: 'echo private' } }), 'Working…');
});
