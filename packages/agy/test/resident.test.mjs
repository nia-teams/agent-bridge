import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createResidentRunner, formatErrorDetail, isModelNotFoundError, resolveHostedAgyModelKey } from '../dist/resident.mjs';

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.ok(predicate(), 'condition was never observed');
}

test('only opts in to skipping AGY permissions when explicitly enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-permissions-'));
  const sessionId = 'a'.repeat(24);
  const stop = new Error('stop at spawn');
  try {
    for (const skipPermissions of [undefined, false, true]) {
      const calls = [];
      const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
        ...(skipPermissions !== undefined ? { dangerouslySkipPermissions: skipPermissions } : {}),
        spawnAgy(args) { calls.push(args); throw stop; },
      });
      try {
        await assert.rejects(runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'one', text: 'Task' }] }), stop);
        assert.deepEqual(calls, [['acp', ...(skipPermissions ? ['--dangerously-skip-permissions'] : [])]]);
        assert.equal(existsSync(join(dir, 'agents')), false);
        assert.equal(existsSync(join(dir, 'agents', 'nia.md')), false);
      } finally { await runner.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('retries a delivery after initialization or pre-admission prompt failures without acknowledging it', async () => {
  const sessionId = 'a'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-admission-'));
  const events = [], prompts = [];
  let acp, modelAttempts = 0;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readConversationStates: async () => new Map(), readUsagePage: async () => [] },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompts.push(rpc);
        else if (rpc.method === 'session/set_model' && ++modelAttempts === 1) send({ id: rpc.id, error: { message: 'Model unavailable' } });
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  const command = { type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'one', text: 'Task' }] };
  const acknowledgements = () => events.filter(({ type, data }) => ['turn_start', 'ack'].includes(type) || data.deliveryIds);
  try {
    await assert.rejects(runner.accept(command), /Model unavailable/);
    assert.deepEqual(acknowledgements(), []);
    assert.equal(prompts.length, 0);
    const rejected = assert.rejects(runner.accept(command), /Prompt rejected/);
    await waitFor(() => prompts.length === 1);
    assert.deepEqual(acknowledgements(), []);
    send({ id: prompts[0].id, error: { message: 'Prompt rejected' } });
    await rejected;
    assert.deepEqual(acknowledgements(), []);

    const admitted = runner.accept(command);
    const replay = runner.accept(command);
    await waitFor(() => prompts.length === 2);
    assert.deepEqual(acknowledgements(), []);
    assert.equal(prompts[1].params.prompt[0].text, 'Task');
    send({ method: 'session/update', params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply' } } } });
    await Promise.all([admitted, replay]);
    assert.equal(prompts.length, 2);
    assert.deepEqual(acknowledgements().map(({ type }) => type), ['turn_start', 'ack']);
    assert.deepEqual(acknowledgements()[1].data, { turnId: 'turn1', deliveryId: 'one' });
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('normalizes ACP tool names and arguments before publishing Bridge events', async () => {
  const sessionId = 'a'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-native-tools-'));
  const events = [];
  let acp, prompt;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    uplink: { emit: (type, data) => events.push({ type, ...JSON.parse(JSON.stringify(data)) }) },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompt = rpc;
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
  });
  const update = (toolCallId, fields, sessionUpdate = 'tool_call') => send({ method: 'session/update',
    params: { sessionId: cascadeId, update: { sessionUpdate, toolCallId, ...fields } } });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model',
      deliveries: [{ id: 'one', text: 'Task' }] });
    await waitFor(() => prompt);
    const longCommand = `printf '%s\\n' ${'a'.repeat(850)}\nprintf '%s\\n' done`;
    const cases = [
      [{ kind: 'execute', title: longCommand }, 'shell', { command: longCommand }],
      [{ kind: 'execute', title: 'ls' }, 'shell', { command: 'ls' }],
      [{ title: 'Run run_command', rawInput: { CommandLine: 'pwd', Description: 'Check directory' } }, 'shell',
        { CommandLine: 'pwd', Description: 'Check directory', command: 'pwd', description: 'Check directory' }],
      [{ title: 'File /workspace/example.txt' }, 'read', { path: '/workspace/example.txt' }],
      [{ title: 'File ../example.txt', rawInput: { Path: '/workspace/example.txt' } }, 'read',
        { Path: '/workspace/example.txt', path: '/workspace/example.txt' }],
      [{ kind: 'edit', title: 'File /workspace/example.txt', rawInput: { TargetFile: '/workspace/actual.txt' } }, 'edit',
        { TargetFile: '/workspace/actual.txt', path: '/workspace/actual.txt' }],
      [{ kind: 'edit', tool: 'write_to_file', rawInput: { AbsolutePath: '/workspace/new.txt' } }, 'write',
        { AbsolutePath: '/workspace/new.txt', path: '/workspace/new.txt' }],
      [{ title: 'list_dir', rawInput: { DirectoryPath: '/workspace' } }, 'ls', { DirectoryPath: '/workspace', path: '/workspace' }],
      [{ kind: 'search', title: 'Finding files', rawInput: { Pattern: '*.txt', Query: 'hello', SearchPath: '/workspace' } }, 'grep',
        { Pattern: '*.txt', Query: 'hello', SearchPath: '/workspace', pattern: '*.txt', query: 'hello', path: '/workspace' }],
      [{ kind: 'search', title: 'search_web', rawInput: { Query: 'example' } }, 'web_search', { Query: 'example', query: 'example' }],
      [{ kind: 'fetch', rawInput: { URL: 'https://example.test' } }, 'web_fetch', { URL: 'https://example.test', url: 'https://example.test' }],
      [{ kind: 'execute', title: 'MCP Tool send_message', rawInput: { content: 'hello' } }, 'send_message', { content: 'hello' }],
      [{ title: 'Search tools', rawInput: { ServerName: 'nia', ToolName: 'nia_search_tools', Arguments: '{"query":"chat"}' } },
        'nia_search_tools', { query: 'chat' }],
      [{ title: 'MCP Tool nia_call_tool', rawInput: { name: 'chat_list', arguments: {} } }, 'nia_call_tool',
        { name: 'chat_list', arguments: {} }],
      [{ title: 'Calling tool', rawInput: { server: 'nia', tool: 'nia_call_tool', arguments: { name: 'send_message', arguments: { content: 'hi' } } } },
        'nia_call_tool', { name: 'send_message', arguments: { content: 'hi' } }],
      [{ kind: 'search', title: 'mcp__nia__nia_search_tools', rawInput: { query: 'chat' } }, 'nia_search_tools', { query: 'chat' }],
      [{ kind: 'execute', title: 'Run mcp_nia_send_message', rawInput: { content: 'hi' } }, 'send_message', { content: 'hi' }],
      [{ name: 'mcp_nia_send_message', kind: 'execute', rawInput: { content: 'legacy-1523' } }, 'send_message', { content: 'legacy-1523' }],
      [{ name: 'call_mcp_tool', kind: 'execute', status: 'in_progress', title: 'MCP Tool send_message',
        args: { Arguments: { content: 'hi' }, ServerName: 'nia', ToolName: 'send_message' },
        rawInput: { Arguments: { content: 'hi' }, ServerName: 'nia', ToolName: 'send_message' } },
        'send_message', { content: 'hi' }],
      [{ name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool nia_call_tool',
        rawInput: { ServerName: 'nia', ToolName: 'nia_call_tool', Arguments: { name: 'chat_list', arguments: { limit: 10 } } } },
        'nia_call_tool', { name: 'chat_list', arguments: { limit: 10 } }],
      [{ name: 'call_mcp_tool', kind: 'execute',
        args: { serverName: 'nia', tool_name: 'nia/send_message', Arguments: { content: 'via-args' } } },
        'send_message', { content: 'via-args' }],
      [{ name: 'call_mcp_tool', kind: 'execute',
        rawInput: { ServerName: 'nia', name: 'chat_history', Arguments: { limit: 5 } } },
        'chat_history', { limit: 5 }],
      [{ serverName: 'nia', name: 'nia/send_message', rawInput: { content: 'slashed' } }, 'send_message', { content: 'slashed' }],
      [{ serverName: 'nia', name: 'nia_call_tool', rawInput: { name: 'chat_list', arguments: {} } },
        'nia_call_tool', { name: 'chat_list', arguments: {} }],
      [{ name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool send_message',
        rawInput: { ServerName: 'nia', ToolName: 'send_message' } }, 'send_message', undefined],
      [{ name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool list_prs',
        args: { ServerName: 'github', ToolName: 'list_prs', Arguments: { repository: 'example' } },
        rawInput: { ServerName: 'github', ToolName: 'list_prs', Arguments: { repository: 'example' } } },
        'mcp__github__list_prs', { repository: 'example' }],
      [{ name: 'call_mcp_tool', kind: 'execute',
        rawInput: { ServerName: 'github', ToolName: 'github/list_prs', Arguments: { repository: 'example' } } },
        'mcp__github__list_prs', { repository: 'example' }],
      [{ name: 'call_mcp_tool', kind: 'execute',
        rawInput: { server: 'linear', toolName: 'get_issue', parameters: { id: 'ENG-1' } } },
        'mcp__linear__get_issue', { id: 'ENG-1' }],
      [{ name: 'mcp_nia_restart_service', rawInput: { server: 'prod-01', force: true } },
        'restart_service', { server: 'prod-01', force: true }],
      [{ title: 'MCP Tool restart_service', rawInput: { server: 'prod-01', force: true } },
        'restart_service', { server: 'prod-01', force: true }],
      [{ kind: 'execute', title: 'deploy', rawInput: { server: 'prod-01', name: 'api' } },
        'shell', { server: 'prod-01', name: 'api', command: 'deploy' }],
      [{ tool: 'mcp__nia__nia_call_tool', rawInput: { name: 'chat_list', arguments: {} } }, 'nia_call_tool',
        { name: 'chat_list', arguments: {} }],
      [{ title: 'mcp__github__list_prs', rawInput: { repository: 'example' } }, 'mcp__github__list_prs', { repository: 'example' }],
      [{ title: `Run mcp__github__${'x'.repeat(550)}` }, `mcp__github__${'x'.repeat(499)}`, undefined],
      [{ title: 'MCP Tool chat_history' }, 'chat_history', undefined],
      [{ title: 'Run invoke_subagent', rawInput: { Prompt: 'Review imports' } }, 'subagent', { task: 'Review imports' }],
      [{ title: `Custom tool\n${'x'.repeat(850)}`, kind: 'other' }, 'other', undefined, `Custom tool ${'x'.repeat(148)}`],
      [{ title: 'x'.repeat(850) }, 'x'.repeat(128), undefined, 'x'.repeat(160)],
      [{ title: 'unknown\n' }, 'tool', undefined, 'unknown'],
    ];
    for (const [i, [fields, name, input, label]] of cases.entries()) {
      update(`tool-${i}`, fields);
      assert.deepEqual(events.filter(e => e.type === 'tool_call_start').at(-1),
        { type: 'tool_call_start', turnId: 'turn1', toolCallId: `tool-${i}`, name, input: input ?? {} });
      assert.deepEqual(events.filter(e => e.type === 'activity').at(-1),
        { type: 'activity', turnId: 'turn1', toolName: name, ...(input && { arguments: input }), ...(label && { label }) });
    }
    await admitted;
    update('incremental', { status: 'pending' });
    update('incremental', { kind: 'edit', rawInput: { file_path: '/workspace/updated.txt' } }, 'tool_call_update');
    assert.deepEqual(events.filter(e => e.type === 'activity').at(-1), { type: 'activity', turnId: 'turn1', toolName: 'edit',
      arguments: { file_path: '/workspace/updated.txt', path: '/workspace/updated.txt' } });
    const starts = id => events.filter(e => e.type === 'tool_call_start' && e.toolCallId === id);
    const patch = (id, fields) => update(id, fields, 'tool_call_update');
    const partialCases = [
      ['keep-path', { title: 'File /original.txt', rawInput: { path: '/original.txt' } }, 'File /ambiguous.txt', { path: '/original.txt' }],
      ['keep-command', { kind: 'execute', title: 'pwd' }, 'Running command', { command: 'pwd' }],
      ['keep-search', { kind: 'search', rawInput: { pattern: '*.txt', query: 'hello', path: '/workspace' } }, 'Searching',
        { pattern: '*.txt', query: 'hello', path: '/workspace' }],
      ['keep-url', { kind: 'fetch', rawInput: { url: 'https://example.test' } }, 'Fetching', { url: 'https://example.test' }],
    ];
    for (const [id, fields, title, args] of partialCases) {
      update(id, fields);
      patch(id, { status: 'in_progress', title, rawInput: {} });
      assert.equal(starts(id).length, 1);
      patch(id, { rawInput: { details: true } });
      assert.deepEqual(starts(id).at(-1).input, { ...args, details: true });
      assert.deepEqual(events.filter(e => e.type === 'activity').at(-1).arguments, { ...args, details: true });
    }

    const mcpId = 'keep-mcp-args';
    update(mcpId, { title: 'Run mcp__nia__nia_call_tool', rawInput: { name: 'chat_list', arguments: { filters: { unread: true } } } });
    patch(mcpId, { rawInput: {} });
    assert.equal(starts(mcpId).length, 1);
    patch(mcpId, { rawInput: { arguments: { filters: { archived: false } } } });
    assert.deepEqual(starts(mcpId).at(-1).input, { name: 'chat_list', arguments: { filters: { unread: true, archived: false } } });

    const deferredWrapperId = 'wrapper-partial-first-frame';
    update(deferredWrapperId, { name: 'call_mcp_tool', kind: 'execute', status: 'pending' });
    assert.equal(starts(deferredWrapperId).at(-1).name, 'call_mcp_tool');
    patch(deferredWrapperId, { kind: 'execute', status: 'in_progress' });
    assert.equal(starts(deferredWrapperId).length, 1);
    assert.equal(starts(deferredWrapperId).at(-1).name, 'call_mcp_tool');
    patch(deferredWrapperId, { rawInput: { ServerName: 'nia', ToolName: 'send_message', Arguments: { content: 'late' } } });
    assert.deepEqual(starts(deferredWrapperId).at(-1),
      { type: 'tool_call_start', turnId: 'turn1', toolCallId: deferredWrapperId, name: 'send_message', input: { content: 'late' } });
    patch(deferredWrapperId, { status: 'completed', rawOutput: 'sent' });
    assert.equal(starts(deferredWrapperId).length, 2);
    assert.deepEqual(events.filter(e => e.type === 'tool_call_end').at(-1),
      { type: 'tool_call_end', turnId: 'turn1', toolCallId: deferredWrapperId, output: 'sent' });

    const thirdPartyUpgradeId = 'wrapper-third-party-upgrade';
    update(thirdPartyUpgradeId, { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool list_prs', status: 'in_progress' });
    assert.equal(starts(thirdPartyUpgradeId).at(-1).name, 'list_prs');
    patch(thirdPartyUpgradeId, { rawInput: { ServerName: 'github', ToolName: 'list_prs', Arguments: { repository: 'example' } } });
    assert.deepEqual(starts(thirdPartyUpgradeId).at(-1),
      { type: 'tool_call_start', turnId: 'turn1', toolCallId: thirdPartyUpgradeId, name: 'mcp__github__list_prs', input: { repository: 'example' } });
    patch(thirdPartyUpgradeId, { title: 'MCP Tool list_prs', status: 'completed', rawOutput: 'ok' });
    assert.equal(starts(thirdPartyUpgradeId).length, 2);
    assert.equal(starts(thirdPartyUpgradeId).at(-1).name, 'mcp__github__list_prs');
    assert.deepEqual(events.filter(e => e.type === 'tool_call_end').at(-1),
      { type: 'tool_call_end', turnId: 'turn1', toolCallId: thirdPartyUpgradeId, output: 'ok' });

    for (const [id, firstFrame] of [
      ['wrapper-via-tool-field', { tool: 'call_mcp_tool', kind: 'execute', title: 'Calling', status: 'pending' }],
      ['wrapper-via-prefixed-name', { name: 'MCP Tool call_mcp_tool', kind: 'execute', title: 'Pending', status: 'pending' }],
    ]) {
      update(id, firstFrame);
      assert.equal(starts(id).at(-1).name, 'call_mcp_tool');
      patch(id, { kind: 'execute', status: 'in_progress' });
      assert.equal(starts(id).length, 1);
      assert.equal(starts(id).at(-1).name, 'call_mcp_tool');
      patch(id, { rawInput: { ServerName: 'nia', name: 'send_message', Arguments: { content: id } } });
      assert.deepEqual(starts(id).at(-1),
        { type: 'tool_call_start', turnId: 'turn1', toolCallId: id, name: 'send_message', input: { content: id } });
    }

    const oversizedNiaId = 'wrapper-oversized-nia';
    const hugePayload = 'x'.repeat(270 * 1024);
    update(oversizedNiaId, {
      name: 'call_mcp_tool',
      kind: 'execute',
      status: 'in_progress',
      title: 'Calling tool',
      args: { ServerName: 'nia', ToolName: 'send_message', Arguments: { content: hugePayload } },
      rawInput: { ServerName: 'nia', ToolName: 'send_message', Arguments: { content: hugePayload } },
    });
    assert.deepEqual(starts(oversizedNiaId).at(-1),
      { type: 'tool_call_start', turnId: 'turn1', toolCallId: oversizedNiaId, name: 'send_message', input: {} });
    patch(oversizedNiaId, { status: 'completed', rawOutput: hugePayload });
    assert.deepEqual(events.filter(e => e.type === 'tool_call_end').at(-1),
      { type: 'tool_call_end', turnId: 'turn1', toolCallId: oversizedNiaId, output: '[AGY content exceeds recording limit]' });

    const oversizedThirdPartyId = 'wrapper-oversized-third-party';
    update(oversizedThirdPartyId, {
      name: 'call_mcp_tool',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { ServerName: 'github', ToolName: 'create_issue', Arguments: { body: hugePayload } },
    });
    assert.deepEqual(starts(oversizedThirdPartyId).at(-1),
      { type: 'tool_call_start', turnId: 'turn1', toolCallId: oversizedThirdPartyId, name: 'mcp__github__create_issue', input: {} });

    const oversizedNativeId = 'native-oversized-server-field';
    update(oversizedNativeId, {
      kind: 'execute',
      title: 'deploy',
      rawInput: { server: 'prod-01', name: 'api', body: hugePayload },
    });
    assert.deepEqual(starts(oversizedNativeId).at(-1),
      { type: 'tool_call_start', turnId: 'turn1', toolCallId: oversizedNativeId, name: 'shell', input: { command: 'deploy' } });

    const oversizedDirectMcpId = 'direct-mcp-oversized-server-field';
    update(oversizedDirectMcpId, {
      name: 'mcp_nia_restart_service',
      rawInput: { server: 'prod-01', body: hugePayload },
    });
    assert.deepEqual(starts(oversizedDirectMcpId).at(-1),
      { type: 'tool_call_start', turnId: 'turn1', toolCallId: oversizedDirectMcpId, name: 'restart_service', input: {} });

    const invocationId = 'keep-invocation';
    update(invocationId, { title: 'Run invoke_subagent', rawInput: { Prompt: 'Review imports' } });
    patch(invocationId, { kind: 'execute', rawInput: {} });
    assert.equal(starts(invocationId).length, 1);
    patch(invocationId, { rawInput: { Arguments: { Title: 'Reviewer' } } });
    assert.deepEqual(starts(invocationId).at(-1).input, { task: 'Review imports', title: 'Reviewer' });
    patch(invocationId, { status: 'completed', title: 'Finished', rawOutput: { status: 'done' } });
    assert.deepEqual(starts(invocationId).map(event => event.name), ['subagent', 'subagent']);
    assert.deepEqual(events.filter(e => e.type === 'tool_call_end').at(-1),
      { type: 'tool_call_end', turnId: 'turn1', toolCallId: invocationId, output: '' });

    update('tool-0', { status: 'completed', rawOutput: 'done' }, 'tool_call_update');
    assert.equal(events.filter(e => e.type === 'tool_call_start' && e.toolCallId === 'tool-0').length, 1);
    assert.equal(events.filter(e => e.type === 'tool_call_end').at(-1).output, 'done');
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('streams steers, late tool receipts and child activity; gates MCP access on event ACK', async () => {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const foreign = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', sid = 'a'.repeat(24);
  const dir = mkdtempSync(join(tmpdir(), 'agy-resident-'));
  const methods = [], events = [], acks = [];
  let acp, subIdle = false;
  const runner = createResidentRunner({ sessionId: sid, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    uplink: { emit: (type, data) => events.push({ type, data }), waitForAck: async seq => { acks.push(seq); } },
    heartbeatMs: 20, scanMs: 35,
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [],
      readRootConversation: async path => basename(path) === `${sub}.db` ? root : foreign,
      readConversationStates: async () => new Map([[sub, subIdle]]),
    },
    spawnAgy: () => {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      const send = value => acp.stdout.write(JSON.stringify(value) + '\n');
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  try {
    const deferred = { name: 'mcp__gitlab__lookup', namespace: 'gitlab', description: 'Look up a merge request', deferLoading: true,
      inputSchema: { type: 'object', required: ['iid'], properties: { iid: { type: 'number' } } } };
    const core = { name: 'send_message', namespace: 'nia-core', deferLoading: false, inputSchema: { type: 'object' } };
    const command = { type: 'dispatch', sessionId: sid, turnId: 'turn1', model: 'agy-model', tools: [core, deferred],
      deliveries: [{ id: 'one', text: 'Task' }] };
    const update = (sessionId, update) => acp.stdout.write(JSON.stringify({ method: 'session/update', params: { sessionId, update } }) + '\n');
    const text = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const prompts = () => methods.filter(rpc => rpc.method === 'session/prompt');
    const first = runner.accept(command);
    await waitFor(() => prompts().length === 1);
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'early', title: 'Read early file' });
    text(root, 'Before steer');
    await first;
    const steer = { ...command, deliveries: [{ id: 'two', text: 'Steer', messageId: 'msg-2' }] };
    const steering = runner.accept(steer);
    const duplicate = runner.accept(steer);
    await waitFor(() => prompts().length === 2);
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'early', status: 'completed', rawOutput: 'Late result' });
    assert.ok(!events.some(event => event.type === 'interleave_start'));
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent',
      rawInput: { Subagents: [{ SubagentName: 'Researcher', Prompt: 'Review imports' }] } });
    await Promise.all([steering, duplicate]);
    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    writeFileSync(join(dir, 'conversations', `${foreign}.db`), '');
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    assert.equal(methods.filter(rpc => rpc.method === 'session/load').length, 1);
    update(sub, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    text(sub, 'Child reply');
    text(root, 'Root reply');
    assert.equal(await runner.getTurnId(), 'turn1');
    assert.equal(acks.length, 1);
    for (const prompt of prompts().toReversed()) {
      acp.stdout.write(JSON.stringify({ id: prompt.id, result: { stopReason: 'end_turn' } }) + '\n');
    }
    await waitFor(() => events.some(event => event.type === 'turn_end' && !event.data.subagentToolCallId));
    await waitFor(() => events.some(event => event.type === 'heartbeat'));
    await waitFor(() => events.some(event => event.type === 'idle'));
    assert.ok(runner.isActive());
    assert.ok(!events.some(event => event.type === 'turn_end' && event.data.subagentToolCallId));
    text(sub, 'After root idle');
    await waitFor(() => events.some(event => event.data.delta === 'After root idle'));
    subIdle = true;
    await waitFor(() => !runner.isActive());
    const childEvents = events.filter(event => event.data.subagentToolCallId === 'invoke-1' && event.type !== 'heartbeat');
    assert.ok(events.some(event => event.type === 'heartbeat' && event.data.subagentToolCallId === 'invoke-1'));
    assert.deepEqual(childEvents.map(event => event.type), ['turn_start', 'thinking_start', 'thinking_delta', 'thinking_end', 'text_delta', 'text_delta', 'turn_end']);
    assert.equal(childEvents[0].data.meta.task, 'Review imports');
    assert.equal(childEvents[4].data.delta, 'Child reply');
    assert.equal(childEvents[5].data.delta, 'After root idle');
    assert.equal(childEvents[6].data.stopReason, 'end_turn');
    assert.deepEqual(events.filter(event => event.type === 'text_delta' && !event.data.subagentToolCallId).map(event => event.data.delta), ['Before steer', 'Root reply']);
    assert.deepEqual(events.find(event => event.type === 'interleave_start').data.messageIds, ['msg-2']);
    assert.ok(events.some(event => event.type === 'tool_call_end' && event.data.output === 'Late result'));
    assert.ok(events.every(event => !/cascadeId|waitingForChild|segment/.test(JSON.stringify(event.data))));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('admits a fresh resident dispatch before canceled ACP initialization returns', async () => {
  const sessionId = 'a'.repeat(24), staleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', freshId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-cancel-detach-'));
  let acp;
  const methods = [], events = [];
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readConversationStates: async () => new Map(), readUsagePage: async () => [] },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const request = JSON.parse(line);
        methods.push(request);
        if (request.method !== 'session/new' && request.method !== 'session/prompt') send({ id: request.id, result: {} });
      });
      return acp;
    }, logger: { warn() {} },
  });
  const dispatch = deliveryId => runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model',
    deliveries: [{ id: deliveryId, text: deliveryId }] });
  const inits = () => methods.filter(rpc => rpc.method === 'session/new');
  const prompts = () => methods.filter(rpc => rpc.method === 'session/prompt');
  try {
    const canceled = assert.rejects(dispatch('stale'), /AGY dispatch cancelled/);
    await waitFor(() => inits().length === 1);
    runner.accept({ type: 'cancel', sessionId });
    const fresh = dispatch('fresh');
    await waitFor(() => inits().length === 2);
    send({ id: inits()[1].id, result: { sessionId: freshId } });
    await waitFor(() => prompts().length === 1);
    assert.equal(prompts()[0].params.sessionId, freshId);
    assert.equal(prompts()[0].params.prompt[0].text, 'fresh');
    send({ id: prompts()[0].id, result: { stopReason: 'end_turn' } });
    await fresh;
    // A late response from the detached request cannot overwrite the fresh
    // session's cursor, submit a prompt, or acknowledge the old delivery.
    send({ id: inits()[0].id, result: { sessionId: staleId } });
    await canceled;
    assert.equal(readFileSync(join(dir, 'sessions', sessionId), 'utf8'), freshId);
    assert.equal(prompts().length, 1);
    assert.deepEqual(events.filter(({ type }) => type === 'ack').map(({ data }) => data.deliveryId), ['fresh']);
  } finally {
    await runner.close();
    acp?.emit('exit'); acp?.stdin.end(); acp?.stdout.end();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const { name, order, action, stop = 'end_turn', failureAt = 0 } of [
  { name: 'a steer replies immediately before the original finishes', order: [1, 0], action: 'early' },
  { name: 'the original replies first and rapid steers drain out of order', order: [0, 3, 1, 2] },
  { name: 'batched replies drain together', order: [2, 0, 1], action: 'batch' },
  { name: 'a rejected steer leaves the original running', order: [1, 0], action: 'reject', stop: 'error' },
  { name: 'an admitted prompt failure survives a bare final end_turn', order: [0, 1], action: 'admitted-error', stop: 'error' },
  { name: 'an earlier ACP cancellation survives a bare final end_turn', order: [0, 1], action: 'ACP-cancelled', stop: 'cancelled' },
  { name: 'a later admitted error preserves earlier usage', order: [0, 1], action: 'admitted-error', stop: 'error', failureAt: 1 },
  { name: 'a later ACP cancellation preserves earlier usage', order: [0, 1], action: 'ACP-cancelled', stop: 'cancelled', failureAt: 1 },
  { name: 'cancel fences rolling replies and prevents duplicate settlement', order: [2, 0, 1], action: 'cancel', stop: 'cancelled' },
]) {
  test(`settles concurrent AGY prompts: ${name}`, { timeout: 8_000 }, async () => {
    const sessionId = 'a'.repeat(24), root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const dir = mkdtempSync(join(tmpdir(), 'agy-concurrent-prompts-'));
    const events = [], prompts = [];
    let acp;
    const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
    const progress = () => send({ method: 'session/update', params: { sessionId: root,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } } } });
    const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: { readUsagePage: async () => [], readConversationStates: async () => new Map() },
      spawnAgy() {
        acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          if (rpc.method === 'session/prompt') prompts.push(rpc);
          else if (rpc.id) send({ id: rpc.id, result: { sessionId: root } });
        });
        return acp;
      },
    });
    const dispatch = i => runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model',
      deliveries: [{ id: `delivery-${i}`, text: `input ${i}` }] });
    const terminal = () => events.filter(e => ['turn_end', 'idle'].includes(e.type));
    const reply = i => {
      const stopReason = action === 'ACP-cancelled' && i === failureAt ? 'cancelled' : 'end_turn';
      const result = { stopReason, ...(i === 0 && { usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, thoughtTokens: 0 } }) };
      const message = action === 'reject' && i === 1 ? 'Steer rejected'
        : action === 'admitted-error' && i === failureAt ? 'Too many requests' : undefined;
      send({ id: prompts[i].id, ...(message ? { error: { message } } : { result }) });
    };
    try {
      let admission;
      for (let i = 0; i < order.length; i++) {
        const admitted = dispatch(i);
        admission = action === 'reject' && i === 1 ? assert.rejects(admitted, /Steer rejected/) : admitted;
        await waitFor(() => prompts.length === i + 1);
        if (i === 1 && ['early', 'reject'].includes(action)) break;
        progress();
        await admission;
      }
      if (action === 'cancel') runner.accept({ type: 'cancel', sessionId });
      for (const i of order.slice(0, -1)) {
        reply(i);
        if (action !== 'batch') {
          await runner.scan();
          await sleep(0);
          assert.deepEqual(terminal(), []);
          assert.ok(runner.isActive());
        }
      }
      // In the early reply cases, admission/rejection itself must not wait
      // for the initial RPC to finish.
      await admission;
      reply(order.at(-1));
      await waitFor(() => terminal().some(e => e.type === 'idle'));
      reply(order.at(-1)); // Duplicate response from the completed RPC.
      await runner.scan();
      assert.deepEqual(terminal().map(e => [e.type, e.data.stopReason]), [['turn_end', stop], ['idle', undefined]]);
      const errors = events.filter(e => e.type === 'error');
      assert.equal(errors.length, stop === 'error' ? 1 : 0);
      if (action === 'admitted-error') {
        assert.equal(errors[0].data.errorCode, 'quota_exhausted');
        assert.equal(errors[0].data.deliveryIds, undefined);
      }
      assert.equal(events.filter(e => e.type === 'ack').length, action === 'reject' ? order.length - 1 : order.length);
      if (action !== 'admitted-error' || failureAt !== 0) assert.equal(terminal()[0].data.meta.reconciliation.matches, true);
      assert.ok(!runner.isActive());
    } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
  });
}

function childUsageRecord(root, sub) {
  // Small gen_metadata protobuf with one model request belonging to the child.
  const bytes = (tag, value) => {
    const data = Buffer.from(value);
    const length = data.length < 128 ? [data.length] : [0x80 | (data.length & 0x7f), data.length >> 7];
    return Buffer.concat([Buffer.from([...tag, ...length]), data]);
  };
  const custom = (key, value) => bytes([0xa2, 1], Buffer.concat([bytes([0x0a], key), bytes([0x12], value)]));
  const chat = Buffer.concat([bytes([0x22], Buffer.from([0x18, 7])), bytes([0x9a, 1], 'agy-model'),
    custom('cascade_id', sub), custom('root_cascade_id', root), custom('request_id', 'child-request')]);
  return Buffer.concat([bytes([0x0a], chat), bytes([0x22], sub)]);
}

for (const [termination, expected] of [
  ['prompt-error', 'error'], ['cancel-command', 'cancelled'], ['ACP-cancelled', 'cancelled'],
  ['async-child-inactive', 'end_turn'], ['child-inactive-after-root-idle', 'end_turn'],
  ['invocation-failed', 'error'], ['invocation-cancelled', 'cancelled'],
  ['ACP-exit', 'error'], ['background-oauth-warning', 'error'], ['background-oauth-text', 'error'],
  ['background-quota-warning', 'error'], ['background-load-quota', 'error'],
]) {
  test(`settles child cascades on ${termination}`, { timeout: 8_000 }, async () => {
    const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const late = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', sid = 'a'.repeat(24);
    const dir = mkdtempSync(join(tmpdir(), 'agy-abort-'));
    const tokenPath = join(dir, 'antigravity-oauth-token');
    if (termination === 'ACP-exit') writeFileSync(tokenPath, JSON.stringify({
      token: { access_token: 'managed', expiry: new Date(Date.now() + 1_200_000).toISOString() },
    }));
    const methods = [], events = [];
    const idle = new Map(), usageScans = new Map();
    const completesAfterIdle = termination === 'child-inactive-after-root-idle';
    const completesNormally = termination === 'async-child-inactive' || completesAfterIdle;
    const backgroundAuth = termination.startsWith('background-');
    const completedDispatch = completesNormally || backgroundAuth || termination === 'ACP-exit';
    const scanMs = 20;
    const rejectedDispatch = ['invocation-failed', 'invocation-cancelled'].includes(termination);
    let acp, childUsage, missingUsage = false, missingSummary = false;
    const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
    const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } });
    const runner = createResidentRunner({ sessionId: sid, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
      uplink: { emit: (type, data) => events.push({ type, data }) }, scanMs,
      sqlite: { readUsageTail: async () => -1, readRootConversation: async () => root,
        readConversationStates: async () => { if (missingSummary) throw new Error('missing summary'); return idle; },
        readUsagePage: async (path, after) => {
          usageScans.set(basename(path), (usageScans.get(basename(path)) ?? 0) + 1);
          if (basename(path) === `${sub}.db`) {
            if (missingUsage) throw new Error('missing gen_metadata');
            if (childUsage && after < 0) return [childUsage];
          }
          return [];
        },
      },
      spawnAgy: () => {
        acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          methods.push(rpc);
          if (completedDispatch && rpc.method === 'session/load' && rpc.params.sessionId === sub) return;
          if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
        });
        return acp;
      }, logger: { warn() {} },
    });
    try {
      runner.accept({ type: 'dispatch', sessionId: sid, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'one', text: 'Task' }] });
      await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
      const prompt = methods.find(rpc => rpc.method === 'session/prompt');
      update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent' });
      if (completedDispatch) {
        update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed', rawOutput: { conversationId: sub } });
        await waitFor(() => events.some(event => event.type === 'tool_call_end' && event.data.toolCallId === 'invoke-1'));
      }
      writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
      const childEvents = () => events.filter(event => event.data.subagentToolCallId === 'invoke-1');
      const rootEnded = () => events.some(event => event.type === 'turn_end' && !event.data.subagentToolCallId);
      const idleEmitted = () => events.some(event => event.type === 'idle');
      const cancellations = () => methods.filter(rpc => rpc.method === 'session/cancel').map(rpc => rpc.params.sessionId);
      await waitFor(() => childEvents().some(event => event.type === 'turn_start'));
      if (completedDispatch) {
        // A completed dispatch must survive a scan even while session/load is pending.
        await runner.scan();
        assert.deepEqual(childEvents().map(event => event.type), ['turn_start']);
      }
      update(sub, { sessionUpdate: 'tool_call', toolCallId: 'pending', title: 'Read' });
      if (termination === 'prompt-error') send({ id: prompt.id, error: { code: -32603, message: 'Prompt failed' } });
      else if (termination === 'ACP-cancelled') send({ id: prompt.id, result: { stopReason: 'cancelled' } });
      else if (rejectedDispatch) {
        missingUsage = missingSummary = true;
        update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: termination.slice('invocation-'.length) });
      } else if (completesNormally) {
        const load = methods.find(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub);
        send({ id: load.id, result: { sessionId: sub } });
        update(sub, { sessionUpdate: 'tool_call_update', toolCallId: 'pending', status: 'completed', rawOutput: 'Child read result' });
        if (completesAfterIdle) {
          send({ id: prompt.id, result: { stopReason: 'end_turn' } });
          await waitFor(idleEmitted);
          assert.ok(runner.isActive());
          assert.deepEqual(cancellations(), []);
          writeFileSync(join(dir, 'conversations', `${late}.db`), '');
          await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === late));
          await waitFor(() => events.some(event => event.type === 'turn_start' && event.data.subagentToolCallId?.startsWith('agy-child-')));
          idle.set(late, true);
        }
        childUsage = { idx: 0, data: childUsageRecord(root, sub) };
        await waitFor(() => childEvents().some(event => event.type === 'usage'));
        update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Child final report' } });
        await waitFor(() => childEvents().some(event => event.type === 'text_delta'));
        assert.deepEqual(childEvents().map(event => event.type), [
          'turn_start', 'tool_call_start', 'activity', 'tool_call_end', 'usage', 'text_delta',
        ]);
        assert.equal(childEvents()[3].data.output, 'Child read result');
        assert.equal(childEvents()[4].data.output, 7);
        assert.equal(childEvents()[5].data.delta, 'Child final report');
        idle.set(sub, true);
      } else if (backgroundAuth) {
        send({ id: prompt.id, result: { stopReason: 'end_turn' } });
        await waitFor(idleEmitted);
        if (termination === 'background-load-quota') {
          const load = methods.find(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub);
          send({ id: load.id, error: { code: -32603, message: 'Internal error', data: { status: 429 } } });
        } else {
          const backgroundText = termination === 'background-oauth-warning'
            ? `${productionExpiryWarning}Final progress`
            : termination === 'background-quota-warning'
              ? '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h11m.\nFinal progress'
              : expiredMessage;
          update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking whether the token expired' } });
          update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: backgroundText } });
        }
      } else if (termination === 'ACP-exit') {
        missingUsage = missingSummary = true;
        rmSync(tokenPath);
        acp.emit('exit', 1);
      } else runner.accept({ type: 'cancel', sessionId: sid });
      const terminalFor = id => events.findLast(event => event.data.subagentToolCallId && event.type === 'turn_end'
        && (id === sub ? event.data.subagentToolCallId === 'invoke-1' : event.data.subagentToolCallId.startsWith('agy-child-')));
      await waitFor(() => terminalFor(sub));
      assert.equal(terminalFor(sub).data.stopReason, expected);
      if (!completesNormally) {
        assert.ok(childEvents().some(event => event.type === 'tool_call_end' && event.data.toolCallId === 'pending' && event.data.error));
      }

      if (backgroundAuth) {
        const [error] = childEvents().filter(event => event.type === 'error');
        assert.equal(error.data.errorCode, termination === 'background-load-quota' || termination === 'background-quota-warning' ? 'quota_exhausted' : 'auth_invalid');
        assert.equal(error.data.turnId, 'turn1');
        assert.equal(events.filter(event => event.type === 'error').length, 1);
        assert.deepEqual(childEvents().filter(event => event.type === 'text_delta').map(event => event.data.delta),
          termination === 'background-load-quota' ? [] : ['Checking whether the token expired',
            ...(termination === 'background-oauth-warning' || termination === 'background-quota-warning' ? ['\nFinal progress'] : [])]);
        idle.set(sub, true);
      }

      if (termination === 'async-child-inactive' || rejectedDispatch) {
        assert.ok(!rootEnded());
        send({ id: prompt.id, result: { stopReason: 'end_turn' } });
      }
      if (completedDispatch || rejectedDispatch) {
        assert.deepEqual(cancellations(), []);
        await waitFor(idleEmitted);
        await waitFor(() => !runner.isActive());
        return;
      }
      writeFileSync(join(dir, 'conversations', `${late}.db`), '');
      await waitFor(() => terminalFor(late));
      assert.equal(terminalFor(late).data.stopReason, expected);
      assert.deepEqual(methods.filter(rpc => rpc.method === 'session/cancel').map(rpc => rpc.params.sessionId),
        termination === 'cancel-command' ? [root, sub, late] : [sub, late]);
      const reads = usageScans.get(`${sub}.db`);
      await waitFor(() => usageScans.get(`${sub}.db`) > reads);

      if (termination === 'cancel-command') send({ id: prompt.id, result: { stopReason: 'cancelled' } });
      idle.set(sub, true);
      idle.set(late, true);
      await waitFor(() => events.some(event => event.type === 'idle'));
      assert.equal(terminalFor(sub).data.stopReason, expected);
      assert.equal(terminalFor(late).data.stopReason, expected);
    } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
  });
}

const expiredMessage = 'oauth2: token expired and refresh token is not set';
const productionExpiryWarning = '\n⚠ agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": oauth2: token expired and refresh token is not set\n';
const rpcAuthFailure = { error: { code: -32603, message: 'Internal error', data: { details: expiredMessage } } };
const errorProse = '⚠ 注意：error: foo\r\nerror: something\r\n⚠ error: something';
const isContinuation = text => /^\[System\].*resumed history.*continue unfinished work/.test(text);
for (const { name, expiryMs = 1_200_000, steer, preDispatch, response = rpcAuthFailure, warning, visibleText = '',
  zeroProgress, staleUpdates, backgroundChild, exit, missingCredential, cancel, failAfterRecovery, cancelOnResume, cancelOnStop, resumeError, loseTokenOnStop, earlierFailure, rotate = true } of [
  { name: 'zero-progress auth failure replays the original prompt', zeroProgress: true },
  { name: 'retiring and exited ACP text and tool updates cannot advance or admit a replacement prompt', zeroProgress: true, staleUpdates: true },
  { name: 'mid-turn auth failure stops on subsequent steer without a newer unseen token', failAfterRecovery: 'steer' },
  { name: 'process exit continues with the same valid token and stops after another exit', exit: true, failAfterRecovery: 'exit' },
  { name: 'process exit without credentials fails without replay', exit: true, missingCredential: true, zeroProgress: true, rotate: false },
  { name: 'user cancellation prevents continuation after process exit', exit: true, cancel: 'command', rotate: false },
  { name: 'aborted dispatch prevents continuation after auth failure', cancel: 'signal', rotate: false },
  { name: 'cancellation during resume drains a previously admitted turn', exit: true, cancelOnResume: 'command' },
  { name: 'signal abort during resume rejects an unadmitted dispatch', exit: true, zeroProgress: true, cancelOnResume: 'signal' },
  { name: 'missing session cannot send a continuation in a new conversation', exit: true, resumeError: 'Session not found: expired conversation' },
  { name: 'generic resume failure settles an unadmitted dispatch', exit: true, zeroProgress: true, resumeError: 'Resume unavailable' },
  { name: 'cancellation during process stop settles without a continuation', zeroProgress: true, cancelOnStop: true },
  { name: 'credential removed during process stop settles recovery failure', zeroProgress: true, loseTokenOnStop: true },
  { name: 'pre-dispatch rotation settles when cancelled during process stop', expiryMs: 45_000, steer: true, preDispatch: true, cancelOnStop: true },
  { name: 'pre-dispatch rotation fails when resume fails', expiryMs: 45_000, steer: true, preDispatch: true, resumeError: 'Resume unavailable' },
  { name: 'opaque JSON-RPC failure before nominal expiry', expiryMs: 40_000, response: { error: { code: -32603, message: 'Internal error' } } },
  { name: 'original prompt auth failure with admitted, unadmitted and queued steers', steer: true, earlierFailure: true },
  { name: 'an unadmitted steer settles when its transferred recovery fails', steer: true, earlierFailure: true, resumeError: 'Resume unavailable' },
  { name: 'an unadmitted steer and its queued duplicate settle when credentials disappear', steer: true, earlierFailure: true, loseTokenOnStop: true },
  { name: 'an unadmitted steer rejects when its transferred recovery is cancelled', steer: true, earlierFailure: true, cancelOnResume: 'command' },
  { name: 'opaque error stop reason during steer', expiryMs: 40_000, steer: true, response: { result: { stopReason: 'error' } } },
  { name: 'structured result error', response: { result: { stopReason: 'end_turn', error: { message: expiredMessage } } } },
  { name: 'streamed OAuth expiry with end_turn', warning: `\n⚠ ${expiredMessage}\n`, response: { result: { stopReason: 'end_turn' } } },
  { name: 'exact production executor warning with end_turn', warning: productionExpiryWarning, response: { result: { stopReason: 'end_turn' } } },
  { name: 'executor-only diagnostic does not admit the original prompt', warning: '⚠️ executor error: upstream failed', zeroProgress: true,
    response: { result: { stopReason: 'end_turn' } } },
  { name: 'RPC error diagnostic is classified for OAuth recovery', warning: '⚠ rpc error: HTTP 401 Unauthorized', response: { result: { stopReason: 'end_turn' } } },
  { name: 'embedded multiline diagnostics preserve surrounding model text and trigger continuation', zeroProgress: true,
    warning: `Before\r\n  ⚠️ executor error: upstream failure\r\n⚠ ${expiredMessage}\r\n⚠ 注意：token expired\r\nAfter`,
    visibleText: 'Before\r\n⚠ 注意：token expired\r\nAfter', response: { result: { stopReason: 'end_turn' } } },
  { name: 'opaque executor warning with end_turn and newer disk credential', warning: '\n⚠ request failed (code 500)\n', response: { result: { stopReason: 'end_turn' } } },
  { name: 'plain warning-symbol model text streams normally', warning: '\n⚠ 注意\n', visibleText: '\n⚠ 注意\n', rotate: false,
    response: { result: { stopReason: 'end_turn' } } },
  { name: 'ordinary caution mentioning token expiry stays visible', warning: '⚠ 注意：token expired', visibleText: '⚠ 注意：token expired',
    zeroProgress: true, rotate: false, response: { result: { stopReason: 'end_turn' } } },
  { name: 'ordinary caution mentioning quota reached stays visible', warning: '⚠ 注意：Individual quota reached', visibleText: '⚠ 注意：Individual quota reached',
    zeroProgress: true, rotate: false, response: { result: { stopReason: 'end_turn' } } },
  { name: 'generic and bare error prose pass through untouched', warning: errorProse, visibleText: errorProse,
    zeroProgress: true, rotate: false, response: { result: { stopReason: 'end_turn' } } },
  { name: 'near-expiry steer with newer disk token', expiryMs: 45_000, steer: true, preDispatch: true },
  { name: 'expired in-memory token is replaced before a steer', expiryMs: -1_000, steer: true, preDispatch: true },
  { name: 'healthy in-flight steer with newer disk token', steer: true, preDispatch: true, rotate: false },
  { name: 'between-turn dispatch with newer disk token', preDispatch: true },
  { name: 'between-turn rotation interrupts a background child', preDispatch: true, backgroundChild: true },
]) {
  test(`preserves the root conversation and settles killed children: ${name}`, { timeout: 8_000 }, async () => {
    const sessionId = 'b'.repeat(24), cascadeId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const dir = mkdtempSync(join(tmpdir(), 'agy-token-rotate-'));
    const tokenPath = join(dir, 'antigravity-oauth-token');
    const writeToken = (accessToken, expires) => writeFileSync(tokenPath, JSON.stringify({
      auth_method: 'consumer', token: { access_token: accessToken, token_type: 'Bearer', expiry: new Date(expires).toISOString() },
    }));
    writeToken('old-token', Date.now() + expiryMs);
    const writeFreshToken = () => writeToken('fresh-token', Date.now() + 3_600_000);
    const events = [], calls = [], processes = [], tokensAtSpawn = [], states = new Map();
    const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
    const update = (acp, update) => send(acp, { method: 'session/update', params: { sessionId: cascadeId, update } });
    const emitStaleUpdates = acp => {
      update(acp, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Stale ACP text' } });
      update(acp, { sessionUpdate: 'tool_call', toolCallId: 'stale-acp-tool', title: 'Read stale file' });
      update(acp, { sessionUpdate: 'tool_call_update', toolCallId: 'stale-acp-tool', status: 'completed', rawOutput: 'Stale ACP result' });
    };
    const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
      scanMs: 15,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: { readConversationStates: async () => states, readUsageTail: async () => -1, readUsagePage: async () => [], readRootConversation: async () => cascadeId },
      spawnAgy() {
        if (warning) tokensAtSpawn.push(JSON.parse(readFileSync(tokenPath, 'utf8')).token.access_token);
        const acp = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(),
          kill() {
            if (cancelOnStop && processes.length === 1) {
              runner.accept({ type: 'cancel', sessionId });
              return;
            }
            if (staleUpdates && processes.length === 1) emitStaleUpdates(acp);
            if (loseTokenOnStop && processes.length === 1) rmSync(tokenPath, { force: true });
            if (earlierFailure && processes.length === 1) {
              // The retiring process can emit progress and replies, but
              // neither admits the steer that recovery is about to resend.
              update(acp, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retiring process' } });
              send(acp, { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
            }
            queueMicrotask(() => acp.emit('exit', 0, 'SIGTERM'));
          },
        });
        processes.push(acp);
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          calls.push({ ...rpc, acp });
          if (rpc.method === 'session/resume' && cancelOnResume) {
            if (cancelOnResume === 'signal') controller.abort();
            else runner.accept({ type: 'cancel', sessionId });
            return; // Leave resume unanswered until the interrupted turn settles.
          }
          if (rpc.method === 'session/resume' && resumeError) {
            send(acp, { id: rpc.id, error: { code: -32603, message: resumeError } });
          } else if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
            send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
          }
        });
        return acp;
      }, logger: { warn() {} },
    });
    const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
    const controller = new AbortController();
    const deliver = (id, turnId = 'turn1') => runner.accept({ type: 'dispatch', sessionId, turnId, model: 'agy-model', deliveries: [{ id, text: id }] }, controller.signal);
    const promptText = rpc => rpc.params.prompt[0].text;
    const end = () => send(prompts().at(-1).acp, { id: prompts().at(-1).id, result: { stopReason: 'end_turn' } });
    try {
      const firstDispatch = deliver('first');
      const first = (cancelOnStop && !preDispatch) || cancelOnResume === 'signal'
        ? assert.rejects(firstDispatch, /AGY dispatch cancelled/) : firstDispatch;
      await waitFor(() => prompts().length === 1);
      const acp = processes[0];
      if (!zeroProgress && (steer || !preDispatch || backgroundChild)) {
        update(acp, { sessionUpdate: 'tool_call', toolCallId: 'child-call', title: 'Run invoke_subagent' });
        await first;
        writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
        await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'child-call'));
      }
      if (preDispatch && !steer) {
        end();
        await first;
        await waitFor(() => events.some(e => e.type === 'idle'));
        if (backgroundChild) {
          assert.ok(runner.isActive());
          assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId));
        }
      }
      if (earlierFailure) {
        const middle = deliver('middle');
        await waitFor(() => prompts().length === 2);
        update(acp, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Middle steer admitted' } });
        await middle;
      }
      if (preDispatch) writeFreshToken();
      const secondDispatch = steer || preDispatch ? deliver('second', !steer ? 'turn2' : 'turn1') : undefined;
      const second = (cancelOnStop && preDispatch) || (earlierFailure && cancelOnResume)
        ? assert.rejects(secondDispatch, /AGY dispatch cancelled/) : secondDispatch;
      const interrupted = cancelOnResume || cancelOnStop || resumeError || loseTokenOnStop;
      const originalCount = earlierFailure ? 3 : second && !interrupted ? 2 : 1;
      await waitFor(() => prompts().length === originalCount);
      // Queue a retry before failure as well as after it. Both must settle
      // once the transferred admission records its terminal delivery ID.
      const retryQueued = earlierFailure && (resumeError || loseTokenOnStop);
      let later = retryQueued ? deliver('second') : earlierFailure && !interrupted ? deliver('queued') : undefined;
      if (!preDispatch) {
        if (missingCredential) rmSync(tokenPath);
        else if (!exit) writeFreshToken();
        if (cancel === 'command') runner.accept({ type: 'cancel', sessionId });
        if (cancel === 'signal') controller.abort();
        if (warning) {
          update(acp, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: warning } });
          if (zeroProgress) {
            assert.equal(events.filter(e => e.type === 'text_delta').map(e => e.data.delta).join(''), visibleText);
            assert.equal(events.some(e => e.type === 'ack'), Boolean(visibleText));
          }
        }
        if (exit) acp.emit('exit', 1);
        else send(acp, { id: prompts()[earlierFailure ? 0 : originalCount - 1].id, ...response });
        if (rotate && !interrupted) {
          await waitFor(() => prompts().length >= originalCount + 1);
          if (staleUpdates) {
            emitStaleUpdates(acp); // Buffered output from the dead process, with the same cascade ID.
            assert.ok(!events.some(({ type }) => ['turn_start', 'ack', 'text_delta', 'activity', 'tool_call_start', 'tool_call_end'].includes(type)));
            update(processes[1], { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replacement ACP text' } });
            await first;
            assert.deepEqual(events.filter(({ type }) => type === 'text_delta').map(({ data }) => data.delta), ['Replacement ACP text']);
          }
          const continuation = promptText(prompts()[originalCount]);
          if (zeroProgress && !visibleText) assert.equal(continuation, promptText(prompts()[0]));
          else {
            assert.ok(isContinuation(continuation));
            assert.ok(!continuation.split('\n').includes('first'));
            if (steer) assert.ok(continuation.split('\n').includes('second'));
          }
          if (earlierFailure) {
            assert.ok(!continuation.split('\n').includes('middle'));
            // The old unadmitted prompt replies after restart. Keep its
            // delivery pending until the replacement prompt gets admitted.
            send(acp, { id: prompts()[2].id, result: { stopReason: 'end_turn' } });
            await sleep(0);
            assert.equal(prompts().length, originalCount + 1);
            assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.data.deliveryId), ['first', 'middle']);
            assert.ok(!events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
            update(processes[1], { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replacement prompt admitted' } });
            await waitFor(() => prompts().length === originalCount + 2);
            assert.equal(promptText(prompts().at(-1)), 'queued');
            const resumed = prompts()[originalCount];
            send(resumed.acp, { id: resumed.id, result: { stopReason: 'end_turn' } });
          }
          if (failAfterRecovery === 'exit') processes[1].emit('exit', 1);
          else if (failAfterRecovery === 'steer') {
            update(processes[1], { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed work' } });
            later = deliver('later');
            await waitFor(() => prompts().length === originalCount + 2);
            writeToken('old-token', Date.now() + 3_600_000);
            send(processes[1], { id: prompts().at(-1).id, ...rpcAuthFailure });
            const resumed = prompts().at(-2);
            send(resumed.acp, { id: resumed.id, result: { stopReason: 'end_turn' } });
          } else end();
        }
      } else if (!interrupted) {
        if (rotate && (steer || backgroundChild)) {
          assert.ok(isContinuation(promptText(prompts().at(-1))));
          assert.ok(promptText(prompts().at(-1)).split('\n').includes('second'));
        }
        if (steer && !rotate) send(acp, { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
        end();
      }
      let dispatchSettled = false;
      const dispatched = Promise.all([first, second, later]).finally(() => { dispatchSettled = true; });
      await Promise.all([dispatched, waitFor(() => dispatchSettled)]);
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === (!steer && preDispatch ? 'turn2' : 'turn1')));
      const restarted = rotate && !cancelOnStop && !loseTokenOnStop;
      assert.equal(processes.length, restarted ? 2 : 1);
      assert.equal(calls.filter(rpc => rpc.method === 'session/new').length, 1);
      assert.deepEqual(calls.filter(rpc => rpc.method === 'session/resume').map(rpc => rpc.params.sessionId), restarted ? [cascadeId] : []);
      assert.ok(prompts().every(rpc => rpc.params.sessionId === cascadeId));
      assert.equal(prompts().filter(rpc => isContinuation(promptText(rpc))).length,
        (!zeroProgress || visibleText) && !interrupted && rotate && (steer || !preDispatch || backgroundChild) ? 1 : 0);
      const acknowledged = zeroProgress && (missingCredential || interrupted) ? [] : ['first'];
      if (earlierFailure) acknowledged.push('middle');
      if (second && !interrupted) acknowledged.push('second');
      if (earlierFailure && !interrupted) {
        acknowledged.push('queued');
        const rootTerminal = events.filter(e => !e.data.subagentToolCallId && ['turn_end', 'idle'].includes(e.type));
        assert.deepEqual(rootTerminal.map(e => [e.type, e.data.stopReason]), [['turn_end', 'end_turn'], ['idle', undefined]]);
      }
      assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.data.deliveryId), acknowledged);
      if (rotate && !zeroProgress && (steer || !preDispatch || backgroundChild)) {
        const childEvents = events.filter(e => e.data.subagentToolCallId === 'child-call');
        const childCancelled = cancelOnStop || !exit;
        assert.deepEqual(childEvents.map(e => e.type), childCancelled ? ['turn_start', 'turn_end'] : ['turn_start', 'error', 'turn_end']);
        assert.equal(childEvents.at(-1).data.stopReason, childCancelled ? 'cancelled' : 'error');
      }
      const rootErrors = events.filter(e => e.type === 'error' && !e.data.subagentToolCallId);
      assert.equal(rootErrors.length, failAfterRecovery || missingCredential || resumeError || loseTokenOnStop ? 1 : 0);
      if (missingCredential || resumeError || loseTokenOnStop) {
        const unadmitted = preDispatch || earlierFailure ? 'second' : zeroProgress ? 'first' : undefined;
        assert.deepEqual(rootErrors[0].data.deliveryIds, unadmitted ? [unadmitted] : undefined);
        if (unadmitted) await deliver(unadmitted);
        assert.equal(prompts().length, originalCount);
      }
      if (interrupted || missingCredential) {
        assert.equal(prompts().length, originalCount);
        const rootTerminal = events.filter(e => !e.data.subagentToolCallId && ['error', 'turn_end', 'idle'].includes(e.type));
        const cancellation = cancelOnResume || cancelOnStop;
        assert.deepEqual(rootTerminal.map(e => [e.type, e.data.stopReason]), cancellation ? [
          ['turn_end', 'cancelled'], ['idle', undefined],
        ] : [
          ['error', undefined], ['turn_end', 'error'], ['idle', undefined],
        ]);
        assert.ok(rootTerminal.every(e => e.data.turnId === 'turn1'));
        if (earlierFailure) {
          send(acp, { id: prompts()[2].id, result: { stopReason: 'end_turn' } });
          await sleep(0);
          assert.deepEqual(events.filter(e => !e.data.subagentToolCallId && ['error', 'turn_end', 'idle'].includes(e.type)), rootTerminal);
        }
        if (cancelOnResume) {
          const resume = calls.find(rpc => rpc.method === 'session/resume');
          send(resume.acp, { id: resume.id, result: { sessionId: cascadeId } });
          await sleep(0);
          assert.equal(prompts().length, originalCount);
          assert.deepEqual(events.filter(e => !e.data.subagentToolCallId && ['error', 'turn_end', 'idle'].includes(e.type)), rootTerminal);
        }
      }
      if (cancel) {
        assert.equal(prompts().length, originalCount);
        assert.ok(events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId && e.data.stopReason === 'cancelled'));
      }
      if (warning) {
        const text = events.filter(e => e.type === 'text_delta').map(e => e.data.delta).join('');
        assert.equal(text, visibleText);
        assert.deepEqual(tokensAtSpawn, rotate ? ['old-token', 'fresh-token'] : ['old-token']);
      }
      states.set(sub, true);
      await waitFor(() => !runner.isActive());
    } finally {
      for (const acp of processes) acp.emit('exit', 0);
      await runner.close();
      for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const { name, ordering, calls, children: specs, identical } of [
  {
    name: 'distinct prompts (tool_call before scan)',
    ordering: 'tool-before-scan',
    calls: [
      { id: 'invoke-1', rawInput: { TypeName: 'coder', Role: 'Auth Auditor', Prompt: 'Audit auth middleware' } },
      { id: 'invoke-2', rawInput: { TypeName: 'coder', Role: 'DB Auditor', Prompt: 'Audit database indexes' } },
    ],
    children: [
      { sid: '11111111-1111-4111-8111-111111111111', expectedCall: 'invoke-1', meta: { typeName: 'coder', role: 'Auth Auditor', prompt: 'Audit auth middleware' }, text: 'Auth live chunk' },
      { sid: '22222222-2222-4222-8222-222222222222', expectedCall: 'invoke-2', meta: { typeName: 'coder', role: 'DB Auditor', prompt: 'Audit database indexes' }, text: 'DB live chunk' },
    ],
  },
  {
    name: 'distinct prompts (scan before tool_call)',
    ordering: 'scan-before-tool',
    calls: [
      { id: 'invoke-1', rawInput: { TypeName: 'coder', Role: 'Auth Auditor', Prompt: 'Audit auth middleware' } },
      { id: 'invoke-2', rawInput: { TypeName: 'coder', Role: 'DB Auditor', Prompt: 'Audit database indexes' } },
    ],
    children: [
      { sid: '11111111-1111-4111-8111-111111111111', expectedCall: 'invoke-1', meta: { typeName: 'coder', role: 'Auth Auditor', prompt: 'Audit auth middleware' }, text: 'Auth live chunk' },
      { sid: '22222222-2222-4222-8222-222222222222', expectedCall: 'invoke-2', meta: { typeName: 'coder', role: 'DB Auditor', prompt: 'Audit database indexes' }, text: 'DB live chunk' },
    ],
  },
  {
    name: 'distinct prompts (interleaved swapped arrival prevents cross-wiring)',
    ordering: 'interleaved-swapped',
    calls: [
      { id: 'invoke-1', rawInput: { TypeName: 'coder', Role: 'Auth Auditor', Prompt: 'Audit auth middleware' } },
      { id: 'invoke-2', rawInput: { TypeName: 'coder', Role: 'DB Auditor', Prompt: 'Audit database indexes' } },
    ],
    children: [
      { sid: '11111111-1111-4111-8111-111111111111', expectedCall: 'invoke-1', meta: { typeName: 'coder', role: 'Auth Auditor', prompt: 'Audit auth middleware' }, text: 'Auth live chunk' },
      { sid: '22222222-2222-4222-8222-222222222222', expectedCall: 'invoke-2', meta: { typeName: 'coder', role: 'DB Auditor', prompt: 'Audit database indexes' }, text: 'DB live chunk' },
    ],
  },
  {
    name: 'same prompt disambiguated by distinct roles (tool_call before scan)',
    ordering: 'tool-before-scan',
    calls: [
      { id: 'invoke-fe', rawInput: { TypeName: 'coder', Role: 'Frontend', Prompt: 'Inspect service health' } },
      { id: 'invoke-be', rawInput: { TypeName: 'coder', Role: 'Backend', Prompt: 'Inspect service health' } },
    ],
    children: [
      { sid: '11111111-1111-4111-8111-111111111111', expectedCall: 'invoke-fe', meta: { typeName: 'coder', role: 'Frontend', prompt: 'Inspect service health' }, text: 'Frontend live' },
      { sid: '22222222-2222-4222-8222-222222222222', expectedCall: 'invoke-be', meta: { typeName: 'coder', role: 'Backend', prompt: 'Inspect service health' }, text: 'Backend live' },
    ],
  },
  {
    name: 'same prompt disambiguated by distinct roles (scan before reversed tool_call)',
    ordering: 'scan-before-reversed-tool',
    calls: [
      { id: 'invoke-fe', rawInput: { TypeName: 'coder', Role: 'Frontend', Prompt: 'Inspect service health' } },
      { id: 'invoke-be', rawInput: { TypeName: 'coder', Role: 'Backend', Prompt: 'Inspect service health' } },
    ],
    children: [
      { sid: '11111111-1111-4111-8111-111111111111', expectedCall: 'invoke-fe', meta: { typeName: 'coder', role: 'Frontend', prompt: 'Inspect service health' }, text: 'Frontend live' },
      { sid: '22222222-2222-4222-8222-222222222222', expectedCall: 'invoke-be', meta: { typeName: 'coder', role: 'Backend', prompt: 'Inspect service health' }, text: 'Backend live' },
    ],
  },
  {
    name: 'identical prompt, role, and typeName still link cleanly without synthetic IDs',
    ordering: 'tool-before-scan',
    identical: true,
    calls: [
      { id: 'invoke-a', rawInput: { TypeName: 'coder', Role: 'Worker', Prompt: 'Run smoke checks' } },
      { id: 'invoke-b', rawInput: { TypeName: 'coder', Role: 'Worker', Prompt: 'Run smoke checks' } },
    ],
    children: [
      { sid: '11111111-1111-4111-8111-111111111111', meta: { typeName: 'coder', role: 'Worker', prompt: 'Run smoke checks' }, text: 'Worker 1 live' },
      { sid: '22222222-2222-4222-8222-222222222222', meta: { typeName: 'coder', role: 'Worker', prompt: 'Run smoke checks' }, text: 'Worker 2 live' },
    ],
  },
]) {
  test(`links parallel AGY 1.5.23 subagents live via SQLite trajectory metadata: ${name}`, { timeout: 8_000 }, async () => {
    const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionId = 'c'.repeat(24);
    const dir = mkdtempSync(join(tmpdir(), 'agy-parallel-subagents-'));
    const events = [], methods = [], states = new Map();
    const metaByFile = new Map(specs.map(spec => [`${spec.sid}.db`, { rootId: root, ...spec.meta }]));
    let acp;
    const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
    const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
    const emitInvoke = call => {
      // Exact AGY 1.5.23 invoke_subagent shape: no rawOutput, no content, no _meta.parentToolCallId.
      update(root, {
        sessionUpdate: 'tool_call', toolCallId: call.id, name: 'invoke_subagent', args: call.rawInput,
        status: 'in_progress', kind: 'other', title: 'Run invoke_subagent', rawInput: call.rawInput,
      });
      update(root, {
        sessionUpdate: 'tool_call_update', toolCallId: call.id, name: 'invoke_subagent', args: call.rawInput,
        status: 'completed', kind: 'other', title: 'Run invoke_subagent', rawInput: call.rawInput,
      });
    };
    const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
      scanMs: 30,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: {
        readUsageTail: async () => -1,
        readUsagePage: async () => [],
        readTrajectoryMetadata: async path => metaByFile.get(basename(path)),
        readConversationStates: async () => states,
      },
      spawnAgy: () => {
        acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          methods.push(rpc);
          if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
        });
        return acp;
      },
      logger: { warn() {}, info() {} },
    });
    try {
      const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model',
        deliveries: [{ id: 'one', text: 'Run parallel checks' }] });
      await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
      const prompt = methods.find(rpc => rpc.method === 'session/prompt');
      update(root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Dispatching subagents' } });
      await admitted;

      const createDb = spec => writeFileSync(join(dir, 'conversations', `${spec.sid}.db`), '');
      if (ordering === 'tool-before-scan') {
        for (const call of calls) emitInvoke(call);
        for (const spec of specs) createDb(spec);
        await runner.scan();
      } else if (ordering === 'scan-before-tool') {
        for (const spec of specs) createDb(spec);
        await runner.scan();
        for (const call of calls) emitInvoke(call);
      } else if (ordering === 'scan-before-reversed-tool') {
        for (const spec of specs) createDb(spec);
        await runner.scan();
        for (const call of calls.toReversed()) emitInvoke(call);
      } else if (ordering === 'interleaved-swapped') {
        emitInvoke(calls[0]);
        createDb(specs[1]);
        await runner.scan();
        assert.deepEqual(events.filter(e => e.data.subagentToolCallId), []);
        emitInvoke(calls[1]);
        createDb(specs[0]);
        await runner.scan();
      }

      for (const spec of specs) {
        await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === spec.sid));
        update(spec.sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: spec.text } });
      }

      // Both children must emit turn_start + live text_delta BEFORE completing.
      await waitFor(() => events.filter(e => e.type === 'text_delta' && e.data.subagentToolCallId).length === specs.length);
      assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));
      assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId));

      if (identical) {
        const starts = events.filter(e => e.type === 'turn_start' && e.data.subagentToolCallId);
        assert.deepEqual(starts.map(e => e.data.subagentToolCallId).sort(), calls.map(c => c.id).sort());
        const deltas = events.filter(e => e.type === 'text_delta' && e.data.subagentToolCallId);
        assert.deepEqual(deltas.map(e => e.data.delta).sort(), specs.map(s => s.text).sort());
      } else {
        for (const spec of specs) {
          const subEvents = events.filter(e => e.data.subagentToolCallId === spec.expectedCall);
          assert.deepEqual(subEvents.map(e => e.type), ['turn_start', 'text_delta']);
          assert.equal(subEvents[0].data.meta.task, spec.meta.prompt);
          assert.equal(subEvents[0].data.meta.title, spec.meta.role);
          assert.equal(subEvents[1].data.delta, spec.text);
        }
      }

      for (const spec of specs) states.set(spec.sid, true);
      send({ id: prompt.id, result: { stopReason: 'end_turn' } });
      await waitFor(() => events.some(e => e.type === 'idle'));
      await waitFor(() => !runner.isActive());
      assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));
      assert.equal(events.filter(e => e.type === 'turn_end' && e.data.subagentToolCallId).length, specs.length);
    } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
  });
}

test('extracts child conversation IDs from prose-prefixed JSON and key-value tool outputs', { timeout: 8_000 }, async () => {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub1 = '71ef8b52-1111-4111-8111-111111111111';
  const sub2 = '82ef8b52-2222-4222-8222-222222222222';
  const sessionId = 'd'.repeat(24);
  const dir = mkdtempSync(join(tmpdir(), 'agy-cascade-refs-'));
  const events = [], methods = [], states = new Map();
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 30,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readRootConversation: async () => root,
      readConversationStates: async () => states,
    },
    spawnAgy: () => {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model',
      deliveries: [{ id: 'one', text: 'Launch two subagents' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'call-json-prose', title: 'Run invoke_subagent' });
    update(root, {
      sessionUpdate: 'tool_call_update', toolCallId: 'call-json-prose', status: 'completed',
      rawOutput: `Created the following subagent:\n{\n  "conversationId": "${sub1}"\n}`,
    });
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'call-kv-prose', title: 'Run invoke_subagent' });
    update(root, {
      sessionUpdate: 'tool_call_update', toolCallId: 'call-kv-prose', status: 'completed',
      content: [{ type: 'text', text: `Launched worker with "cascade_id": "${sub2}"` }],
    });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub1}.db`), '');
    writeFileSync(join(dir, 'conversations', `${sub2}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub1));
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub2));
    update(sub1, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'From sub1' } });
    update(sub2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'From sub2' } });
    await waitFor(() => events.filter(e => e.type === 'text_delta' && e.data.subagentToolCallId).length === 2);

    assert.equal(events.find(e => e.type === 'text_delta' && e.data.delta === 'From sub1')?.data.subagentToolCallId, 'call-json-prose');
    assert.equal(events.find(e => e.type === 'text_delta' && e.data.delta === 'From sub2')?.data.subagentToolCallId, 'call-kv-prose');
    assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));

    states.set(sub1, true);
    states.set(sub2, true);
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => !runner.isActive());
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

async function withSubagentHarness(prefix, metaByFile, run) {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sessionId = 'e'.repeat(24);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const events = [], methods = [], states = new Map();
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({ sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 30,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => metaByFile.get(basename(path)),
      readConversationStates: async () => states,
    },
    spawnAgy: () => {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model',
      deliveries: [{ id: 'one', text: 'Run subagents' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } });
    await admitted;
    await run({ root, dir, events, methods, states, send, update, runner, prompt });
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
}

test('prefers live invoke_subagent over failed invocation on retry with identical inputs', { timeout: 8_000 }, async () => {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = '11111111-1111-4111-8111-111111111111';
  const rawInput = { TypeName: 'coder', Role: 'Auditor', Prompt: 'Audit auth' };
  const metaByFile = new Map([[`${sub}.db`, { rootId: root, typeName: 'coder', role: 'Auditor', prompt: 'Audit auth' }]]);
  await withSubagentHarness('agy-retry-live-', metaByFile, async ({ dir, events, methods, states, send, update, runner, prompt }) => {
    for (const [toolCallId, status] of [['invoke-failed', 'failed'], ['invoke-live', 'completed']]) {
      update(root, { sessionUpdate: 'tool_call', toolCallId, name: 'invoke_subagent', status: 'in_progress', title: 'Run invoke_subagent', rawInput });
      update(root, { sessionUpdate: 'tool_call_update', toolCallId, name: 'invoke_subagent', status, title: 'Run invoke_subagent', rawInput });
    }
    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First live chunk' } });
    await waitFor(() => events.some(e => e.type === 'text_delta' && e.data.delta === 'First live chunk'));
    // A subsequent scan must not kill the live child due to binding to the earlier failed invocation.
    await runner.scan();
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second live chunk' } });
    await waitFor(() => events.some(e => e.type === 'text_delta' && e.data.delta === 'Second live chunk'));

    const liveEvents = events.filter(e => e.data.subagentToolCallId === 'invoke-live');
    assert.deepEqual(liveEvents.map(e => e.type), ['turn_start', 'text_delta', 'text_delta']);
    assert.deepEqual(events.filter(e => e.data.subagentToolCallId === 'invoke-failed'), []);
    assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));

    states.set(sub, true);
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => !runner.isActive());
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-live')?.data.stopReason, 'end_turn');
  });
});

test('matches explicit Role even when Title coexists on invoke_subagent', { timeout: 8_000 }, async () => {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub1 = '11111111-1111-4111-8111-111111111111';
  const sub2 = '22222222-2222-4222-8222-222222222222';
  const metaByFile = new Map([
    [`${sub1}.db`, { rootId: root, typeName: 'coder', role: 'Security Auditor', prompt: 'Audit login flow' }],
    [`${sub2}.db`, { rootId: root, typeName: 'coder', role: 'DB Auditor', prompt: 'Audit login flow' }],
  ]);
  await withSubagentHarness('agy-title-role-', metaByFile, async ({ dir, events, methods, states, send, update, runner, prompt }) => {
    for (const [toolCallId, rawInput] of [
      ['invoke-sec', { TypeName: 'coder', Title: 'Auth check', Role: 'Security Auditor', Prompt: 'Audit login flow' }],
      ['invoke-db', { TypeName: 'coder', Title: 'DB check', Role: 'DB Auditor', Prompt: 'Audit login flow' }],
    ]) {
      update(root, { sessionUpdate: 'tool_call', toolCallId, name: 'invoke_subagent', status: 'in_progress', title: 'Run invoke_subagent', rawInput });
      update(root, { sessionUpdate: 'tool_call_update', toolCallId, name: 'invoke_subagent', status: 'completed', title: 'Run invoke_subagent', rawInput });
    }
    writeFileSync(join(dir, 'conversations', `${sub1}.db`), '');
    writeFileSync(join(dir, 'conversations', `${sub2}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub1));
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub2));
    update(sub1, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sec chunk' } });
    update(sub2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DB chunk' } });
    await waitFor(() => events.filter(e => e.type === 'text_delta' && e.data.subagentToolCallId).length === 2);

    const secEvents = events.filter(e => e.data.subagentToolCallId === 'invoke-sec');
    const dbEvents = events.filter(e => e.data.subagentToolCallId === 'invoke-db');
    assert.deepEqual(secEvents.map(e => e.type), ['turn_start', 'text_delta']);
    assert.equal(secEvents[0].data.meta.title, 'Auth check');
    assert.equal(secEvents[1].data.delta, 'Sec chunk');
    assert.deepEqual(dbEvents.map(e => e.type), ['turn_start', 'text_delta']);
    assert.equal(dbEvents[0].data.meta.title, 'DB check');
    assert.equal(dbEvents[1].data.delta, 'DB chunk');
    assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));

    states.set(sub1, true);
    states.set(sub2, true);
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => !runner.isActive());
  });
});

test('does not corrupt meta.prompt when session/load replays user_message_chunk', { timeout: 8_000 }, async () => {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = '11111111-1111-4111-8111-111111111111';
  const metaByFile = new Map([[`${sub}.db`, { rootId: root, typeName: 'coder', role: 'Auditor', prompt: 'Audit auth middleware' }]]);
  await withSubagentHarness('agy-prompt-replay-', metaByFile, async ({ dir, events, methods, states, send, update, runner, prompt }) => {
    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    // Replay user_message_chunk before the parent invoke_subagent arrives.
    update(sub, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Audit auth middleware' } });

    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', name: 'invoke_subagent', status: 'completed',
      title: 'Run invoke_subagent', rawInput: { TypeName: 'coder', Role: 'Auditor', Prompt: 'Audit auth middleware' } });
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-2', name: 'invoke_subagent', status: 'completed',
      title: 'Run invoke_subagent', rawInput: { TypeName: 'coder', Role: 'Other', Prompt: 'Other task' } });
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replayed safely' } });
    await waitFor(() => events.some(e => e.type === 'text_delta' && e.data.delta === 'Replayed safely'));

    const subEvents = events.filter(e => e.data.subagentToolCallId === 'invoke-1');
    assert.deepEqual(subEvents.map(e => e.type), ['turn_start', 'text_delta']);
    assert.equal(subEvents[0].data.meta.task, 'Audit auth middleware');
    assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));

    states.set(sub, true);
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => !runner.isActive());
  });
});

test('ignores root_conversation_id and session_id UUIDs in prose tool outputs', { timeout: 8_000 }, async () => {
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub1 = '11111111-1111-4111-8111-111111111111';
  const sub2 = '22222222-2222-4222-8222-222222222222';
  const foreign = '99999999-9999-4999-8999-999999999999';
  const metaByFile = new Map([
    [`${sub1}.db`, { rootId: root, prompt: 'Task one' }],
    [`${sub2}.db`, { rootId: root, prompt: 'Task two' }],
  ]);
  await withSubagentHarness('agy-cascade-refs-neg-', metaByFile, async ({ dir, events, methods, states, send, update, runner, prompt }) => {
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'call-root-prose', title: 'Run invoke_subagent', rawInput: { Prompt: 'Task one' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'call-root-prose', status: 'completed',
      rawOutput: `Context trace: "root_conversation_id": "${foreign}"` });
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'call-session-prose', title: 'Run invoke_subagent', rawInput: { Prompt: 'Task two' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'call-session-prose', status: 'completed',
      content: [{ type: 'text', text: `App log: "session_id": "${sub1}"` }] });

    writeFileSync(join(dir, 'conversations', `${sub1}.db`), '');
    writeFileSync(join(dir, 'conversations', `${sub2}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub1));
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub2));
    update(sub1, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sub1 ok' } });
    update(sub2, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sub2 ok' } });
    await waitFor(() => events.filter(e => e.type === 'text_delta' && e.data.subagentToolCallId).length === 2);

    assert.equal(events.find(e => e.type === 'text_delta' && e.data.delta === 'Sub1 ok')?.data.subagentToolCallId, 'call-root-prose');
    assert.equal(events.find(e => e.type === 'text_delta' && e.data.delta === 'Sub2 ok')?.data.subagentToolCallId, 'call-session-prose');
    assert.ok(!events.some(e => e.data.subagentToolCallId?.startsWith('agy-child-')));

    states.set(sub1, true);
    states.set(sub2, true);
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => !runner.isActive());
  });
});

test('formatErrorDetail extracts, sanitizes, normalizes and truncates error details', () => {
  const rpcError = Object.assign(new Error('Internal error'), {
    code: -32603,
    data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' },
  });
  assert.equal(formatErrorDetail(rpcError), 'Internal error: unknown model key MODEL_PLACEHOLDER_TEST: model not found');

  const withDataMessage = Object.assign(new Error('Internal error'), { data: { message: 'upstream unavailable' } });
  assert.equal(formatErrorDetail(withDataMessage), 'Internal error: upstream unavailable');

  const withStringData = Object.assign(new Error('Internal error'), { data: 'string error detail' });
  assert.equal(formatErrorDetail(withStringData), 'Internal error: string error detail');

  const duplicated = Object.assign(new Error('Internal error'), { data: { details: 'Internal error: bad request' } });
  assert.equal(formatErrorDetail(duplicated), 'Internal error: bad request');

  const combined = formatErrorDetail(
    new Error('Internal error'),
    new Error('⚠️ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_TEST: model not found'),
  );
  assert.equal(
    combined,
    'Internal error: ⚠️ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_TEST: model not found',
  );

  const leaky = new Error([
    'Request failed\twith\n  Bearer fake-bearer-token.123',
    'ya29.a0FakeOAuthToken_123-abc',
    'access_token=secret-access',
    'refresh_token=secret-refresh',
    'api_key=secret-api-key',
    'api-key=secret-hyphen-key',
    'key=secret-inline-key',
    'token=secret-generic-token',
    'https://example.test/v1:stream?key=secret-query&alt=sse',
    'unknown model key MODEL_PLACEHOLDER_TEST: model not found',
  ].join(' '));
  const sanitized = formatErrorDetail(leaky);
  assert.ok(!sanitized.includes('fake-bearer-token'), sanitized);
  assert.ok(!sanitized.includes('ya29.'), sanitized);
  assert.ok(!sanitized.includes('secret-'), sanitized);
  assert.ok(!sanitized.includes('[redacted]]'), sanitized);
  assert.ok(!/[\r\n\t]/.test(sanitized), sanitized);
  assert.ok(sanitized.includes('Bearer [redacted]'), sanitized);
  assert.ok(sanitized.includes('access_token=[redacted]'), sanitized);
  assert.ok(sanitized.includes('refresh_token=[redacted]'), sanitized);
  assert.ok(sanitized.includes('api_key=[redacted]'), sanitized);
  assert.ok(sanitized.includes('api-key=[redacted] '), sanitized);
  assert.ok(sanitized.includes('key=[redacted]'), sanitized);
  assert.ok(sanitized.includes('token=[redacted]'), sanitized);
  assert.ok(sanitized.includes('https://example.test/v1:stream '), sanitized);
  assert.ok(sanitized.includes('unknown model key MODEL_PLACEHOLDER_TEST: model not found'), sanitized);

  const oversized = formatErrorDetail(new Error('x'.repeat(1200)));
  assert.equal(oversized.length, 500);
  assert.ok(oversized.endsWith('…'));
});

test('isModelNotFoundError detects unknown model key errors across all ACP error shapes', () => {
  const detail = 'generating and executing: unknown model key MODEL_PLACEHOLDER_TEST: model not found';
  assert.equal(isModelNotFoundError(new Error(detail)), true);
  assert.equal(isModelNotFoundError(Object.assign(new Error('Internal error'), { data: { details: detail } })), true);
  assert.equal(isModelNotFoundError(Object.assign(new Error('Internal error'), { data: { message: detail } })), true);
  assert.equal(isModelNotFoundError(Object.assign(new Error('Internal error'), { data: detail })), true);
  assert.equal(isModelNotFoundError(undefined, { stopReason: 'error', error: { message: detail } }), true);
  assert.equal(isModelNotFoundError(undefined, { stopReason: 'error', error: detail }), true);
  assert.equal(isModelNotFoundError(new Error('Internal error'), undefined, new Error(`⚠️ agent executor error: ${detail}`)), true);

  assert.equal(isModelNotFoundError(new Error('Unknown model ID: gemini-4-neon-medium')), true);
  assert.equal(isModelNotFoundError(new Error('Invalid params: unknown model id: gemini-4-neon-medium')), true);
  assert.equal(isModelNotFoundError(Object.assign(new Error('Invalid params'), { data: { details: 'Unknown model ID: gemini-4-neon-medium' } })), true);
  assert.equal(isModelNotFoundError(undefined, { stopReason: 'error', error: { message: 'Unknown model ID: gemini-4-neon-medium' } }), true);
  assert.equal(isModelNotFoundError(new Error('Internal error'), undefined, new Error('⚠️ agent executor error: Unknown model ID: gemini-4-neon-medium')), true);

  assert.equal(isModelNotFoundError(new Error('Model unavailable')), false);
  assert.equal(isModelNotFoundError(new Error('Internal error')), false);
  assert.equal(isModelNotFoundError(new Error('HTTP 429')), false);
  assert.equal(isModelNotFoundError(new Error('Unknown model ID:   ')), false);
  assert.equal(isModelNotFoundError(new Error('Unknown model ID:\nnext line')), false);
  assert.equal(isModelNotFoundError(new Error('unknown model key foo\nbar: model not found')), false);
});

test('surfaces sanitized prompt, result.error and setup error details without stopping healthy ACP child', { timeout: 8_000 }, async () => {
  const sessionId = 'c'.repeat(24), cascadeId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const dir = mkdtempSync(join(tmpdir(), 'agy-error-detail-'));
  const events = [], warnings = [], processes = [], prompts = [];
  let failSetupAuth = false;
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') { prompts.push({ rpc, acp }); return; }
        if (rpc.method === 'session/set_model' && failSetupAuth) {
          send(acp, { id: rpc.id, error: { code: -32603, message: 'HTTP 401 Unauthorized', data: { details: 'Bearer secret-setup-token' } } });
          return;
        }
        send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
      });
      return acp;
    },
    logger: { warn: msg => warnings.push(msg), info() {} },
  });
  try {
    // 1. Setup auth failure emits sanitized setup detail and logs it.
    failSetupAuth = true;
    await runner.accept({ type: 'dispatch', sessionId, turnId: 'turn-setup', model: 'agy-model', deliveries: [{ id: 'd0', text: 'setup' }] });
    failSetupAuth = false;
    const setupError = events.find(e => e.type === 'error' && e.data.turnId === 'turn-setup');
    assert.ok(setupError);
    assert.equal(setupError.data.errorCode, 'auth_invalid');
    assert.equal(setupError.data.message, 'AGY session setup failed: HTTP 401 Unauthorized: Bearer [redacted]');
    assert.ok(warnings.includes(setupError.data.message));

    // 2. Prompt RPC error with credentials in data.details surfaces sanitized detail and keeps child alive.
    const d1 = assert.rejects(
      runner.accept({ type: 'dispatch', sessionId, turnId: 'turn-1', model: 'agy-model', deliveries: [{ id: 'd1', text: 'first' }] }),
      /Internal error/,
    );
    await waitFor(() => prompts.length === 1);
    send(prompts[0].acp, {
      id: prompts[0].rpc.id,
      error: { code: -32603, message: 'Internal error', data: { details: 'backend rejected ya29.secret_tok and api_key=sk-123' } },
    });
    await d1;
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
    const err1 = events.find(e => e.type === 'error' && e.data.turnId === 'turn-1');
    assert.equal(err1.data.message, 'AGY prompt failed: Internal error: backend rejected [redacted] and api_key=[redacted]');
    assert.ok(warnings.includes(err1.data.message));
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 0);

    // 3. result.error preserves its own message/data instead of overwriting with generic text.
    const d2 = assert.rejects(
      runner.accept({ type: 'dispatch', sessionId, turnId: 'turn-2', model: 'agy-model', deliveries: [{ id: 'd2', text: 'second' }] }),
      /Context limit reached/,
    );
    await waitFor(() => prompts.length === 2);
    send(prompts[1].acp, {
      id: prompts[1].rpc.id,
      result: { stopReason: 'end_turn', error: { message: 'Context limit reached', data: { details: 'max 200k tokens' } } },
    });
    await d2;
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-2'));
    const err2 = events.find(e => e.type === 'error' && e.data.turnId === 'turn-2');
    assert.equal(err2.data.message, 'AGY prompt failed: Context limit reached: max 200k tokens');
    assert.ok(warnings.includes(err2.data.message));
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 0);

    // 4. Oversized error detail is truncated safely.
    const d3 = assert.rejects(
      runner.accept({ type: 'dispatch', sessionId, turnId: 'turn-3', model: 'agy-model', deliveries: [{ id: 'd3', text: 'third' }] }),
      /z{100}/,
    );
    await waitFor(() => prompts.length === 3);
    send(prompts[2].acp, { id: prompts[2].rpc.id, error: { code: -32603, message: 'z'.repeat(900) } });
    await d3;
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-3'));
    const err3 = events.find(e => e.type === 'error' && e.data.turnId === 'turn-3');
    assert.ok(err3.data.message.startsWith('AGY prompt failed: '));
    assert.ok(err3.data.message.endsWith('…'));
    assert.ok(err3.data.message.length <= 525);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const scenario of [
  { name: 'promptWarning with end_turn', kind: 'warning' },
  { name: 'RPC error with data.details', kind: 'rpc' },
  { name: 'result.error object', kind: 'result-error' },
  { name: 'promptWarning + opaque RPC error with newer disk OAuth token (no auto-retry)', kind: 'warning-and-rpc-with-token' },
  { name: 'promptWarning after partial streamed progress', kind: 'after-progress' },
]) {
  test(`stops poisoned ACP child on session/prompt model-not-found without auto-retry: ${scenario.name}`, { timeout: 8_000 }, async () => {
    const sessionId = 'd'.repeat(24), cascadeId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const dir = mkdtempSync(join(tmpdir(), 'agy-stale-model-prompt-'));
    const tokenPath = join(dir, 'antigravity-oauth-token');
    if (scenario.kind === 'warning-and-rpc-with-token') {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'old-token', expiry: new Date(Date.now() + 3_600_000).toISOString() },
      }));
    }
    const events = [], warnings = [], processes = [], calls = [];
    const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
    const runner = createResidentRunner({
      sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
      spawnAgy() {
        const acp = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
          kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
        });
        processes.push(acp);
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          calls.push({ ...rpc, acp });
          if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
            send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
          }
        });
        return acp;
      },
      logger: { warn: msg => warnings.push(msg), info() {} },
    });
    const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
    const warningLine = '\n⚠️ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_TEST: model not found\n';
    try {
      const turn1 = runner.accept({
        type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
        deliveries: [{ id: 'd1', text: 'Run task' }],
      });
      await waitFor(() => prompts().length === 1);
      const firstChild = processes[0];
      const firstPrompt = prompts()[0];

      if (scenario.kind === 'after-progress') {
        send(firstChild, {
          method: 'session/update',
          params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial output' } } },
        });
        await turn1;
      }

      if (scenario.kind === 'warning-and-rpc-with-token') {
        writeFileSync(tokenPath, JSON.stringify({
          token: { access_token: 'fresh-token', expiry: new Date(Date.now() + 3_600_000).toISOString() },
        }));
      }

      if (scenario.kind === 'warning' || scenario.kind === 'warning-and-rpc-with-token' || scenario.kind === 'after-progress') {
        send(firstChild, {
          method: 'session/update',
          params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: warningLine } } },
        });
      }

      if (scenario.kind === 'rpc') {
        send(firstChild, {
          id: firstPrompt.id,
          error: { code: -32603, message: 'Internal error', data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' } },
        });
      } else if (scenario.kind === 'result-error') {
        send(firstChild, {
          id: firstPrompt.id,
          result: { stopReason: 'end_turn', error: { message: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' } },
        });
      } else if (scenario.kind === 'warning-and-rpc-with-token') {
        send(firstChild, { id: firstPrompt.id, error: { code: -32603, message: 'Internal error' } });
      } else {
        send(firstChild, { id: firstPrompt.id, result: { stopReason: 'end_turn' } });
      }

      await turn1;
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));

      // Emitted real error detail + turn_end(error), with zero auto-retry.
      const turn1Errors = events.filter(e => e.type === 'error' && e.data.turnId === 'turn-1');
      assert.equal(turn1Errors.length, 1);
      assert.match(turn1Errors[0].data.message, /^AGY prompt failed: .*MODEL_PLACEHOLDER_TEST.*model not found/i);
      assert.equal(turn1Errors[0].data.errorCode, 'auth_invalid');
      assert.deepEqual(turn1Errors[0].data.deliveryIds, scenario.kind === 'after-progress' ? undefined : ['d1']);
      assert.ok(warnings.some(msg => msg === turn1Errors[0].data.message));

      const turn1Ends = events.filter(e => e.type === 'turn_end' && e.data.turnId === 'turn-1');
      assert.deepEqual(turn1Ends.map(e => e.data.stopReason), ['error']);
      assert.equal(prompts().length, 1);

      // Poisoned child was stopped cleanly; no new child spawned yet.
      assert.equal(processes.length, 1);
      assert.equal(firstChild.killed, 1);

      // Replaying the failed delivery on SSE reconnect must not re-run it.
      if (scenario.kind !== 'after-progress') {
        await runner.accept({
          type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
          deliveries: [{ id: 'd1', text: 'Run task' }],
        });
        assert.equal(prompts().length, 1);
        assert.equal(processes.length, 1);
      }

      // Next manual retry / new user turn spawns a brand-new ACP child and resumes via session/resume.
      const turn2 = runner.accept({
        type: 'dispatch', sessionId, turnId: 'turn-2', model: 'MODEL_PLACEHOLDER_TEST',
        deliveries: [{ id: 'd2', text: 'Retry task' }],
      });
      await waitFor(() => prompts().length === 2);
      assert.equal(processes.length, 2);
      const secondChild = processes[1];
      assert.equal(prompts()[1].acp, secondChild);
      assert.deepEqual(calls.filter(rpc => rpc.method === 'session/new').map(rpc => rpc.acp), [firstChild]);
      assert.deepEqual(
        calls.filter(rpc => rpc.method === 'session/resume').map(rpc => [rpc.acp, rpc.params.sessionId]),
        [[secondChild, cascadeId]],
      );
      assert.equal(calls.filter(rpc => rpc.method === 'session/set_model' && rpc.acp === secondChild).length, 1);

      send(secondChild, {
        method: 'session/update',
        params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered on fresh child' } } },
      });
      send(secondChild, { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
      await turn2;
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-2'));
      assert.deepEqual(events.filter(e => e.type === 'turn_end' && e.data.turnId === 'turn-2').map(e => e.data.stopReason), ['end_turn']);
      assert.equal(events.filter(e => e.type === 'error' && e.data.turnId === 'turn-2').length, 0);
    } finally {
      for (const acp of processes) acp.emit('exit', 0);
      await runner.close();
      for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('stops poisoned ACP child when session/set_model fails with model-not-found without auto-retry', { timeout: 8_000 }, async () => {
  const sessionId = 'e'.repeat(24), cascadeId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const dir = mkdtempSync(join(tmpdir(), 'agy-stale-model-setup-'));
  const events = [], warnings = [], processes = [], calls = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  let seq = 0;
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => { events.push({ type, data }); return ++seq; } },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      const generation = processes.length;
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method === 'session/set_model' && generation === 1) {
          send(acp, {
            id: rpc.id,
            error: {
              code: -32603,
              message: 'Internal error',
              data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found (api-key=secret-value)' },
            },
          });
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn: msg => warnings.push(msg), info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  try {
    // Terminal setup failure must resolve (no rejection / no replay trigger).
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 1);
    assert.equal(prompts().length, 0);
    assert.equal(calls.filter(rpc => rpc.method === 'session/set_model').length, 1);
    assert.ok(warnings.some(msg => /session\/set_model.*MODEL_PLACEHOLDER_TEST/i.test(msg)));

    const turn1Events = events.filter(e => e.data.turnId === 'turn-1');
    assert.deepEqual(turn1Events.map(e => e.type), ['error', 'turn_end', 'idle']);
    assert.equal(
      turn1Events[0].data.message,
      'AGY session setup failed: Internal error: unknown model key MODEL_PLACEHOLDER_TEST: model not found (api-key=[redacted])',
    );
    assert.deepEqual(turn1Events[0].data.deliveryIds, ['d1']);
    assert.equal(turn1Events[0].data.errorCode, 'auth_invalid');
    assert.equal(turn1Events[1].data.stopReason, 'error');
    assert.equal(runner.isActive(), false);

    // Replaying the same deliveryId must be ignored without respawning.
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    assert.equal(processes.length, 1);
    assert.equal(calls.filter(rpc => rpc.method === 'session/set_model').length, 1);
    assert.equal(events.filter(e => e.data.turnId === 'turn-1').length, 3);

    // Subsequent dispatch spawns a brand-new child and resumes the persisted session.
    const turn2 = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-2', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'second' }],
    });
    await waitFor(() => prompts().length === 1);
    assert.equal(processes.length, 2);
    assert.equal(prompts()[0].acp, processes[1]);
    assert.deepEqual(
      calls.filter(rpc => rpc.method === 'session/resume').map(rpc => [rpc.acp, rpc.params.sessionId]),
      [[processes[1], cascadeId]],
    );
    send(processes[1], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
    await turn2;
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-2'));
    assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => [e.data.turnId, e.data.stopReason]), [
      ['turn-1', 'error'],
      ['turn-2', 'end_turn'],
    ]);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settles terminal session/set_model failure during prior turn drain window cleanly', { timeout: 8_000 }, async () => {
  const sessionId = 'e'.repeat(24), cascadeId = '11111111-1111-4111-8111-111111111111';
  const dir = mkdtempSync(join(tmpdir(), 'agy-drain-setup-'));
  const events = [], processes = [], calls = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  let seq = 0;
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 80,
    uplink: { emit: (type, data) => { events.push({ type, data }); return ++seq; } },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method === 'session/set_model' && rpc.params.modelId === 'MODEL_PLACEHOLDER_TEST') {
          send(acp, {
            id: rpc.id,
            error: { code: -32603, message: 'Internal error', data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' } },
          });
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  try {
    const turn1 = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'good-model',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    await waitFor(() => prompts().length === 1);
    send(processes[0], {
      method: 'session/update',
      params: { sessionId: cascadeId, update: { sessionUpdate: 'tool_call', toolCallId: 'open-call', title: 'Read' } },
    });
    await turn1;
    send(processes[0], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn-1'));
    // Still inside turn-1's post-turn drain window (no idle yet).
    assert.equal(events.some(e => e.type === 'idle'), false);

    // turn-2 arrives during turn-1's drain window and fails session/set_model with model-not-found.
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-2', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'second' }],
    });
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 1);
    assert.equal(runner.isActive(), false);
    assert.ok(events.some(e => e.type === 'tool_call_end' && e.data.turnId === 'turn-1' && e.data.toolCallId === 'open-call'));
    const turn2Events = events.filter(e => e.data.turnId === 'turn-2');
    assert.deepEqual(turn2Events.map(e => e.type), ['error', 'turn_end', 'idle']);
    assert.deepEqual(turn2Events[0].data.deliveryIds, ['d2']);
    assert.equal(turn2Events[1].data.stopReason, 'error');

    // Waiting past scanMs * 2 must not emit a stale idle for turn-1.
    await sleep(220);
    assert.deepEqual(events.filter(e => e.type === 'idle').map(e => e.data.turnId), ['turn-2']);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settles same-turnId follow-up hitting session/set_model model-not-found during post-turn drain window', { timeout: 8_000 }, async () => {
  const sessionId = 'e'.repeat(24), cascadeId = '12121212-1212-4121-8121-121212121212';
  const dir = mkdtempSync(join(tmpdir(), 'agy-drain-same-turn-setup-'));
  const events = [], warnings = [], processes = [], calls = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  let seq = 0;
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 80,
    uplink: { emit: (type, data) => { events.push({ type, data }); return ++seq; } },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      const generation = processes.length;
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method === 'session/set_model' && generation === 2) {
          send(acp, {
            id: rpc.id,
            error: {
              code: -32603,
              message: 'Internal error',
              data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found (Bearer secret-drain-token)' },
            },
          });
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn: msg => warnings.push(msg), info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  try {
    // 1. turn-1 hits model-not-found on session/prompt and stops the first poisoned child.
    const turn1 = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    await waitFor(() => prompts().length === 1);
    send(processes[0], {
      id: prompts()[0].id,
      error: {
        code: -32603,
        message: 'Internal error',
        data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' },
      },
    });
    await turn1;
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn-1'));
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 1);
    // Still inside turn-1's post-turn drain window (no idle emitted yet).
    assert.equal(events.some(e => e.type === 'idle'), false);

    const eventsBeforeFollowUp = events.length;

    // 2. Follow-up delivery with the SAME turnId arrives during the drain window and hits session/set_model model-not-found.
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'follow-up' }],
    });

    assert.equal(processes.length, 2);
    assert.equal(processes[0].killed, 1);
    assert.equal(processes[1].killed, 1);
    assert.equal(prompts().length, 1);
    assert.equal(runner.isActive(), false);

    const followUpEvents = events.slice(eventsBeforeFollowUp);
    assert.deepEqual(followUpEvents.map(e => e.type), ['error', 'turn_end', 'idle']);
    assert.deepEqual(followUpEvents.map(e => e.data.turnId), ['turn-1', 'turn-1', 'turn-1']);
    assert.equal(
      followUpEvents[0].data.message,
      'AGY session setup failed: Internal error: unknown model key MODEL_PLACEHOLDER_TEST: model not found (Bearer [redacted])',
    );
    assert.deepEqual(followUpEvents[0].data.deliveryIds, ['d2']);
    assert.equal(followUpEvents[0].data.errorCode, 'auth_invalid');
    assert.equal(followUpEvents[1].data.stopReason, 'error');
    assert.ok(warnings.includes(followUpEvents[0].data.message));

    // 3. Replaying the failed follow-up deliveryId must be ignored without respawning a 3rd child.
    const eventsAfterFollowUp = events.length;
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'follow-up' }],
    });
    assert.equal(processes.length, 2);
    assert.equal(events.length, eventsAfterFollowUp);

    // 4. Waiting past scanMs * 2 must not emit a duplicate idle.
    await sleep(220);
    assert.deepEqual(events.filter(e => e.type === 'idle').map(e => e.data.turnId), ['turn-1']);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not auto-recover active mainTurn when concurrent session/set_model hits model-not-found', { timeout: 8_000 }, async () => {
  const sessionId = 'f'.repeat(24), cascadeId = '22222222-2222-4222-8222-222222222222';
  const dir = mkdtempSync(join(tmpdir(), 'agy-active-set-model-'));
  writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'old-token', expiry: new Date(Date.now() + 3_600_000).toISOString() },
  }));
  const events = [], processes = [], calls = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method === 'session/set_model' && rpc.params.modelId === 'MODEL_PLACEHOLDER_TEST') {
          send(acp, {
            id: rpc.id,
            error: { code: -32603, message: 'Internal error', data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' } },
          });
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  try {
    const turn1 = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'good-model',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    await waitFor(() => prompts().length === 1);
    send(processes[0], {
      method: 'session/update',
      params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } } },
    });
    await turn1;

    // While turn-1 is still active on processes[0], a new turn fails session/set_model with model-not-found.
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-2', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'second' }],
    });

    // Must not respawn/recover turn-1 when processes[0] exits due to stale model stop.
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 1);
    assert.equal(prompts().length, 1);
    assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => [e.data.turnId, e.data.stopReason]), [
      ['turn-1', 'error'],
      ['turn-2', 'error'],
    ]);
    const turn2Error = events.find(e => e.type === 'error' && e.data.turnId === 'turn-2');
    assert.match(turn2Error.data.message, /^AGY session setup failed: .*MODEL_PLACEHOLDER_TEST.*model not found/i);
    assert.deepEqual(turn2Error.data.deliveryIds, ['d2']);
    assert.deepEqual(events.filter(e => e.type === 'idle').map(e => e.data.turnId), ['turn-2']);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settles unadmitted steer terminally and preserves model-not-found outcome on poisoned child', { timeout: 8_000 }, async () => {
  const sessionId = '1'.repeat(24), cascadeId = '33333333-3333-4333-8333-333333333333';
  const dir = mkdtempSync(join(tmpdir(), 'agy-steer-model-not-found-'));
  const events = [], processes = [], calls = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  try {
    const first = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    await waitFor(() => prompts().length === 1);
    send(processes[0], {
      method: 'session/update',
      params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started' } } },
    });
    await first;

    // Dispatch a concurrent steer that remains unadmitted.
    const steer = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'steer' }],
    });
    await waitFor(() => prompts().length === 2);

    // Prompt #1 hits model-not-found first.
    send(processes[0], {
      method: 'session/update',
      params: {
        sessionId: cascadeId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠️ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_TEST: model not found\n' },
        },
      },
    });
    send(processes[0], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
    await sleep(20);

    // Prompt #2 (unadmitted steer) then fails with an opaque generic error on the same poisoned child.
    send(processes[0], { id: prompts()[1].id, error: { code: -32603, message: 'Internal error' } });

    // Steer accept() must resolve terminally (no replay), and turn.outcome must preserve model-not-found detail.
    await steer;
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
    const turnErrors = events.filter(e => e.type === 'error' && e.data.turnId === 'turn-1');
    assert.equal(turnErrors.length, 1);
    assert.match(turnErrors[0].data.message, /^AGY prompt failed: .*MODEL_PLACEHOLDER_TEST.*model not found/i);
    assert.deepEqual(turnErrors[0].data.deliveryIds, ['d2']);
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 1);

    // Replaying the failed steer delivery must be ignored.
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd2', text: 'steer' }],
    });
    assert.equal(processes.length, 1);
    assert.equal(prompts().length, 2);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps runner active and defers idle while stoppingChild is in flight', { timeout: 8_000 }, async () => {
  const sessionId = '2'.repeat(24), cascadeId = '44444444-4444-4444-8444-444444444444';
  const dir = mkdtempSync(join(tmpdir(), 'agy-stopping-child-guard-'));
  const events = [], processes = [], calls = [];
  let releaseExit;
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() {
          this.killed++;
          releaseExit = () => this.emit('exit', 0, 'SIGTERM');
        },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  try {
    const turn1 = runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
      deliveries: [{ id: 'd1', text: 'first' }],
    });
    await waitFor(() => prompts().length === 1);
    send(processes[0], {
      id: prompts()[0].id,
      error: { code: -32603, message: 'Internal error', data: { details: 'unknown model key MODEL_PLACEHOLDER_TEST: model not found' } },
    });
    await waitFor(() => processes[0].killed === 1);
    // Wait longer than scanMs * 2 while child has not yet exited.
    await sleep(50);
    assert.equal(runner.isActive(), true);
    assert.equal(events.some(e => e.type === 'idle'), false);

    // Once the child exits, stoppingChild clears, idle is emitted, and runner becomes inactive.
    releaseExit();
    await turn1;
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
    assert.equal(runner.isActive(), false);
  } finally {
    releaseExit?.();
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves higher-priority promptWarning across separate session/update chunks', { timeout: 8_000 }, async () => {
  for (const { name, firstWarning, trailingWarning, expectedPattern, expectedCode, expectKill } of [
    {
      name: 'model-not-found preserved over trailing generic warning',
      firstWarning: '⚠️ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_TEST: model not found',
      trailingWarning: '⚠️ request failed: generic trailing wrapper error',
      expectedPattern: /^AGY prompt failed: .*MODEL_PLACEHOLDER_TEST.*model not found/i,
      expectedCode: 'auth_invalid',
      expectKill: true,
    },
    {
      name: 'auth warning preserved over trailing generic warning',
      firstWarning: '⚠️ agent executor error: HTTP 401 unauthorized: token expired',
      trailingWarning: '⚠️ request failed: generic trailing wrapper error',
      expectedPattern: /^AGY prompt failed: .*HTTP 401 unauthorized/i,
      expectedCode: 'auth_invalid',
      expectKill: false,
    },
  ]) {
    const sessionId = '3'.repeat(24), cascadeId = '55555555-5555-4555-8555-555555555555';
    const dir = mkdtempSync(join(tmpdir(), 'agy-warning-priority-'));
    const events = [], processes = [], calls = [];
    const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
    const runner = createResidentRunner({
      sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
      spawnAgy() {
        const acp = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
          kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
        });
        processes.push(acp);
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          calls.push({ ...rpc, acp });
          if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
            send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
          }
        });
        return acp;
      },
      logger: { warn() {}, info() {} },
    });
    const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
    try {
      const turn1 = runner.accept({
        type: 'dispatch', sessionId, turnId: 'turn-1', model: 'MODEL_PLACEHOLDER_TEST',
        deliveries: [{ id: 'd1', text: name }],
      });
      await waitFor(() => prompts().length === 1);
      send(processes[0], {
        method: 'session/update',
        params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${firstWarning}\n` } } },
      });
      send(processes[0], {
        method: 'session/update',
        params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${trailingWarning}\n` } } },
      });
      send(processes[0], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
      await turn1;
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
      const err = events.find(e => e.type === 'error' && e.data.turnId === 'turn-1');
      assert.ok(err, name);
      assert.match(err.data.message, expectedPattern, name);
      assert.equal(err.data.errorCode, expectedCode, name);
      assert.equal(processes[0].killed, expectKill ? 1 : 0, name);
    } finally {
      for (const acp of processes) acp.emit('exit', 0);
      await runner.close();
      for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function withTokenRotationHarness(prefix, initialToken, initialTtlMs, run, options = {}) {
  const sessionId = '4'.repeat(24), cascadeId = '66666666-6666-4666-8666-666666666666';
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const tokenPath = join(dir, 'antigravity-oauth-token');
  const writeToken = (accessToken, ttlMs = 20 * 60_000) => writeFileSync(tokenPath, JSON.stringify({
    auth_method: 'consumer',
    token: { access_token: accessToken, token_type: 'Bearer', expiry: new Date(Date.now() + ttlMs).toISOString() },
  }));
  writeToken(initialToken, initialTtlMs);
  const events = [], calls = [], processes = [], tokensAtSpawn = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const updateText = (acp, text) => send(acp, {
    method: 'session/update',
    params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => events.push({ type, data }) },
    sqlite: { readConversationStates: async () => new Map(), readUsageTail: async () => -1, readUsagePage: async () => [] },
    spawnAgy() {
      tokensAtSpawn.push(JSON.parse(readFileSync(tokenPath, 'utf8')).token.access_token);
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(),
        kill() {
          options.onKill?.({ acp, processes, writeToken });
          queueMicrotask(() => acp.emit('exit', 0, 'SIGTERM'));
        },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn() {}, info() {} },
  });
  const prompts = () => calls.filter(rpc => rpc.method === 'session/prompt');
  const resumes = () => calls.filter(rpc => rpc.method === 'session/resume');
  const promptText = rpc => rpc.params.prompt[0].text;
  const deliver = (id, text = id, turnId = 'turn-1') => runner.accept({
    type: 'dispatch', sessionId, turnId, model: 'agy-model', deliveries: [{ id, text }],
  });
  try {
    await run({ cascadeId, writeToken, events, calls, processes, tokensAtSpawn, send, updateText, runner, prompts, resumes, promptText, deliver });
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const mode of ['progressed', 'zero-progress', 'oscillation']) {
  test(`handles multi-rotation OAuth recovery within a single long prompt: ${mode}`, { timeout: 8_000 }, async () => {
    await withTokenRotationHarness('agy-multi-rotate-', 'token-1', 20 * 60_000, async ({
      cascadeId, writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, promptText, deliver,
    }) => {
      const first = deliver('d1', 'long task');
      await waitFor(() => prompts().length === 1);
      if (mode !== 'zero-progress') {
        updateText(processes[0], 'Step 1');
        await first;
      }

      // First token expires; disk receives token-2.
      writeToken('token-2');
      send(processes[0], { id: prompts()[0].id, ...rpcAuthFailure });
      await waitFor(() => prompts().length === 2);
      assert.equal(prompts()[1].acp, processes[1]);
      if (mode === 'zero-progress') assert.equal(promptText(prompts()[1]), 'long task');
      else assert.ok(isContinuation(promptText(prompts()[1])));

      // Second token expires; disk receives token-3 (or oscillates back to token-1).
      writeToken(mode === 'oscillation' ? 'token-1' : 'token-3');
      send(processes[1], { id: prompts()[1].id, ...rpcAuthFailure });

      if (mode === 'oscillation') {
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(processes.length, 2);
        assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2']);
        assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
        const errors = events.filter(e => e.type === 'error');
        assert.equal(errors.length, 1);
        assert.equal(errors[0].data.errorCode, 'auth_invalid');
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
        return;
      }

      await waitFor(() => prompts().length === 3);
      assert.equal(prompts()[2].acp, processes[2]);
      if (mode === 'zero-progress') assert.equal(promptText(prompts()[2]), 'long task');
      else assert.ok(isContinuation(promptText(prompts()[2])));

      updateText(processes[2], 'Final output');
      send(processes[2], { id: prompts()[2].id, result: { stopReason: 'end_turn' } });
      await first;
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));

      assert.equal(processes.length, 3);
      assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2', 'token-3']);
      assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId, cascadeId]);
      assert.equal(prompts().filter(rpc => isContinuation(promptText(rpc))).length, mode === 'zero-progress' ? 0 : 2);
      assert.equal(events.filter(e => e.type === 'error').length, 0);
      assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['end_turn']);
      assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.data.deliveryId), ['d1']);
    });
  });
}

for (const steerCase of ['fresh-token', 'retired-token', 'same-token']) {
  test(`handles subsequent same-turn steer after prior OAuth rotation: ${steerCase}`, { timeout: 8_000 }, async () => {
    await withTokenRotationHarness('agy-steer-multi-rotate-', 'token-1', 20 * 60_000, async ({
      cascadeId, writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, promptText, deliver,
    }) => {
      const first = deliver('first');
      await waitFor(() => prompts().length === 1);
      updateText(processes[0], 'Initial progress');
      await first;

      // First rotation: token-1 -> token-2.
      writeToken('token-2');
      send(processes[0], { id: prompts()[0].id, ...rpcAuthFailure });
      await waitFor(() => prompts().length === 2);
      updateText(processes[1], 'Resumed work');

      // Subsequent steer on the same turn hits auth failure.
      const later = deliver('later');
      await waitFor(() => prompts().length === 3);
      if (steerCase === 'fresh-token') writeToken('token-3');
      else if (steerCase === 'retired-token') writeToken('token-1');
      send(processes[1], { id: prompts()[2].id, ...rpcAuthFailure });

      if (steerCase === 'fresh-token') {
        await waitFor(() => prompts().length === 4);
        assert.equal(prompts()[3].acp, processes[2]);
        assert.ok(isContinuation(promptText(prompts()[3])));
        assert.ok(promptText(prompts()[3]).split('\n').includes('later'));
        updateText(processes[2], 'Steer completed');
        send(processes[2], { id: prompts()[3].id, result: { stopReason: 'end_turn' } });
        await later;
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(processes.length, 3);
        assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2', 'token-3']);
        assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId, cascadeId]);
        assert.equal(events.filter(e => e.type === 'error').length, 0);
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['end_turn']);
        assert.deepEqual(events.filter(e => e.type === 'ack').map(e => e.data.deliveryId), ['first', 'later']);
        return;
      }

      // Retired or unchanged disk token must stop immediately and settle later cleanly.
      send(processes[1], { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
      await later;
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
      assert.equal(processes.length, 2);
      assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2']);
      assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
      const errors = events.filter(e => e.type === 'error');
      assert.equal(errors.length, 1);
      assert.equal(errors[0].data.errorCode, 'auth_invalid');
      assert.deepEqual(errors[0].data.deliveryIds, ['later']);
      assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
    });
  });
}

for (const crashCase of ['second-exit-even-with-new-token', 'exit-after-auth-rotation', 'exit-then-auth-rotation-then-second-exit', 'exit-after-pre-dispatch-rotation']) {
  test(`enforces single process-exit recovery quota independently of OAuth rotation: ${crashCase}`, { timeout: 8_000 }, async () => {
    const initialTtlMs = crashCase === 'exit-after-pre-dispatch-rotation' ? 8 * 60_000 : 20 * 60_000;
    await withTokenRotationHarness('agy-exit-quota-', 'token-1', initialTtlMs, async ({
      cascadeId, writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, promptText, deliver,
    }) => {
      const first = deliver('first');
      await waitFor(() => prompts().length === 1);
      updateText(processes[0], 'Started');
      await first;

      if (crashCase === 'second-exit-even-with-new-token') {
        processes[0].emit('exit', 1);
        await waitFor(() => prompts().length === 2);
        writeToken('token-2');
        processes[1].emit('exit', 1);
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(processes.length, 2);
        assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
        const errors = events.filter(e => e.type === 'error');
        assert.equal(errors.length, 1);
        assert.equal(errors[0].data.errorCode, undefined);
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
        return;
      }

      if (crashCase === 'exit-after-auth-rotation') {
        writeToken('token-2');
        send(processes[0], { id: prompts()[0].id, ...rpcAuthFailure });
        await waitFor(() => prompts().length === 2);
        assert.equal(prompts()[1].acp, processes[1]);

        // Process crash after auth rotation still has its 1 exit recovery quota.
        processes[1].emit('exit', 1);
        await waitFor(() => prompts().length === 3);
        assert.equal(prompts()[2].acp, processes[2]);
        assert.ok(isContinuation(promptText(prompts()[2])));

        // Second process crash must stop immediately.
        processes[2].emit('exit', 1);
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(processes.length, 3);
        assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2', 'token-2']);
        assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId, cascadeId]);
        const errors = events.filter(e => e.type === 'error');
        assert.equal(errors.length, 1);
        assert.equal(errors[0].data.errorCode, undefined);
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
        return;
      }

      if (crashCase === 'exit-then-auth-rotation-then-second-exit') {
        // First process exit consumes the single exit recovery quota.
        processes[0].emit('exit', 1);
        await waitFor(() => prompts().length === 2);
        assert.equal(prompts()[1].acp, processes[1]);
        assert.ok(isContinuation(promptText(prompts()[1])));

        // Subsequent auth_invalid rotates to a fresh token cleanly.
        writeToken('token-2');
        send(processes[1], { id: prompts()[1].id, ...rpcAuthFailure });
        await waitFor(() => prompts().length === 3);
        assert.equal(prompts()[2].acp, processes[2]);
        assert.ok(isContinuation(promptText(prompts()[2])));

        // Second process exit must settle with undefined errorCode (never polluted as auth_invalid).
        processes[2].emit('exit', 1);
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(processes.length, 3);
        assert.deepEqual(tokensAtSpawn, ['token-1', 'token-1', 'token-2']);
        assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId, cascadeId]);
        const errors = events.filter(e => e.type === 'error');
        assert.equal(errors.length, 1);
        assert.equal(errors[0].data.errorCode, undefined);
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
        return;
      }

      // Pre-dispatch rotation on near-expiry steer does not consume exit recovery quota.
      writeToken('token-2');
      const second = deliver('second');
      await waitFor(() => prompts().length === 2);
      assert.equal(prompts()[1].acp, processes[1]);
      assert.ok(isContinuation(promptText(prompts()[1])));
      assert.ok(promptText(prompts()[1]).split('\n').includes('second'));
      updateText(processes[1], 'Steer admitted');
      await second;

      // Subsequent process crash still recovers once and completes.
      processes[1].emit('exit', 1);
      await waitFor(() => prompts().length === 3);
      assert.equal(prompts()[2].acp, processes[2]);
      assert.ok(isContinuation(promptText(prompts()[2])));
      send(processes[2], { id: prompts()[2].id, result: { stopReason: 'end_turn' } });
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
      assert.equal(processes.length, 3);
      assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2', 'token-2']);
      assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId, cascadeId]);
      assert.equal(events.filter(e => e.type === 'error').length, 0);
      assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['end_turn']);
    });
  });
}

for (const boundary of [
  { name: '8m in-flight token with 8m replacement disk token triggers pre-dispatch rotation', kind: 'steer', initialTtlMs: 8 * 60_000, diskTtlMs: 8 * 60_000, expectRotate: true },
  { name: '8m in-flight token rejects 4m replacement disk token', kind: 'steer', initialTtlMs: 8 * 60_000, diskTtlMs: 4 * 60_000, expectRotate: false },
  { name: '12m in-flight token with 20m replacement disk token does not preemptively rotate', kind: 'steer', initialTtlMs: 12 * 60_000, diskTtlMs: 20 * 60_000, expectRotate: false },
  { name: 'auth failure accepts 8m replacement disk token', kind: 'auth-fail', initialTtlMs: 20 * 60_000, diskTtlMs: 8 * 60_000, expectRotate: true },
  { name: 'auth failure rejects 4m replacement disk token', kind: 'auth-fail', initialTtlMs: 20 * 60_000, diskTtlMs: 4 * 60_000, expectRotate: false },
]) {
  test(`token expiry window boundary: ${boundary.name}`, { timeout: 8_000 }, async () => {
    await withTokenRotationHarness('agy-ttl-boundary-', 'token-1', boundary.initialTtlMs, async ({
      cascadeId, writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, promptText, deliver,
    }) => {
      const first = deliver('first');
      await waitFor(() => prompts().length === 1);
      updateText(processes[0], 'Working');
      await first;

      writeToken('token-2', boundary.diskTtlMs);

      if (boundary.kind === 'steer') {
        const second = deliver('second');
        await waitFor(() => prompts().length === 2);
        if (boundary.expectRotate) {
          assert.equal(processes.length, 2);
          assert.equal(prompts()[1].acp, processes[1]);
          assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2']);
          assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
          assert.ok(isContinuation(promptText(prompts()[1])));
          assert.ok(promptText(prompts()[1]).split('\n').includes('second'));
          send(processes[1], { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
        } else {
          assert.equal(processes.length, 1);
          assert.equal(prompts()[1].acp, processes[0]);
          assert.deepEqual(tokensAtSpawn, ['token-1']);
          assert.deepEqual(resumes(), []);
          assert.equal(promptText(prompts()[1]), 'second');
          send(processes[0], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
          send(processes[0], { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
        }
        await second;
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(events.filter(e => e.type === 'error').length, 0);
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['end_turn']);
        return;
      }

      send(processes[0], { id: prompts()[0].id, ...rpcAuthFailure });
      if (boundary.expectRotate) {
        await waitFor(() => prompts().length === 2);
        assert.equal(processes.length, 2);
        assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2']);
        assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
        send(processes[1], { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(events.filter(e => e.type === 'error').length, 0);
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['end_turn']);
      } else {
        await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
        assert.equal(processes.length, 1);
        assert.deepEqual(tokensAtSpawn, ['token-1']);
        assert.deepEqual(resumes(), []);
        const errors = events.filter(e => e.type === 'error');
        assert.equal(errors.length, 1);
        assert.equal(errors[0].data.errorCode, 'auth_invalid');
        assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
      }
    });
  });
}

test('rejects retired disk token written during stopChild rotation window (TOCTOU)', { timeout: 8_000 }, async () => {
  await withTokenRotationHarness('agy-toctou-retired-', 'token-1', 20 * 60_000, async ({
    writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, deliver,
  }) => {
    const first = deliver('first');
    await waitFor(() => prompts().length === 1);
    updateText(processes[0], 'Working');
    await first;

    // Disk appears to have a fresh token before rotation begins; onKill reverts disk to retired token-1.
    writeToken('token-2');
    send(processes[0], { id: prompts()[0].id, ...rpcAuthFailure });
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));

    assert.equal(processes.length, 1);
    assert.deepEqual(tokensAtSpawn, ['token-1']);
    assert.equal(resumes().length, 0);
    const errors = events.filter(e => e.type === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].data.errorCode, 'auth_invalid');
    assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
  }, {
    onKill: ({ processes, writeToken }) => {
      if (processes.length === 1) writeToken('token-1');
    },
  });
});

for (const warningText of [
  '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h11m.\n',
  '\n⚠️ Third-party quota reached. Resets in 2h.\n',
  '\n⚠ Quota exceeded for model.\n',
  '\n⚠ Rate limit exceeded. Try again later.\n',
  '\n⚠ Too many requests.\n',
  '\n⚠ RESOURCE_EXHAUSTED: quota limit\n',
]) {
  test(`classifies streamed quota warning as quota_exhausted and reloads disk token when available: ${warningText.trim()}`, { timeout: 8_000 }, async () => {
    await withTokenRotationHarness('agy-quota-reload-', 'token-1', 20 * 60_000, async ({
      cascadeId, writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, promptText, deliver,
    }) => {
      const first = deliver('d1', 'do work');
      await waitFor(() => prompts().length === 1);

      // Disk already holds a fresh replacement token -> sandbox reloads in place and replays seamlessly.
      writeToken('token-2');
      updateText(processes[0], warningText);
      send(processes[0], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
      await waitFor(() => prompts().length === 2);
      assert.equal(prompts()[1].acp, processes[1]);
      assert.equal(promptText(prompts()[1]), 'do work');
      assert.deepEqual(events.filter(e => e.type === 'text_delta'), []);

      // Second token also hits quota without a newer unseen disk token -> settles as quota_exhausted.
      updateText(processes[1], warningText);
      send(processes[1], { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
      await first;
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));

      assert.equal(processes.length, 2);
      assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2']);
      assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
      assert.deepEqual(events.filter(e => e.type === 'text_delta'), []);
      const errors = events.filter(e => e.type === 'error');
      assert.equal(errors.length, 1);
      assert.equal(errors[0].data.errorCode, 'quota_exhausted');
      assert.deepEqual(errors[0].data.deliveryIds, ['d1']);
      assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
    });
  });
}

test('retires quota_exhausted token and stops on disk oscillation back to retired token', { timeout: 8_000 }, async () => {
  await withTokenRotationHarness('agy-quota-oscillation-', 'token-1', 20 * 60_000, async ({
    cascadeId, writeToken, events, processes, tokensAtSpawn, send, updateText, prompts, resumes, deliver,
  }) => {
    const first = deliver('d1', 'long task');
    await waitFor(() => prompts().length === 1);
    updateText(processes[0], 'Step 1');
    await first;

    writeToken('token-2');
    updateText(processes[0], '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h11m.\n');
    send(processes[0], { id: prompts()[0].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => prompts().length === 2);

    // Disk reverts to retired token-1 -> must not loop and must report quota_exhausted.
    writeToken('token-1');
    updateText(processes[1], '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h11m.\n');
    send(processes[1], { id: prompts()[1].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));

    assert.equal(processes.length, 2);
    assert.deepEqual(tokensAtSpawn, ['token-1', 'token-2']);
    assert.deepEqual(resumes().map(rpc => rpc.params.sessionId), [cascadeId]);
    const errors = events.filter(e => e.type === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].data.errorCode, 'quota_exhausted');
    assert.deepEqual(events.filter(e => e.type === 'turn_end').map(e => e.data.stopReason), ['error']);
  });
});

test('reports display-only waiting state and heartbeat while background tasks hold AGY idle, and restores executing on wake/ACP frames', async () => {
  const sessionId = 'b'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-bg-waiting-'));
  const events = [], prompts = [];
  let acp;
  let mainSummary = { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '1', killed: '0' };
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    scanMs: 60_000, heartbeatMs: 40,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readConversationSummaries: async (_db, ids) => new Map(ids.includes(cascadeId) ? [[cascadeId, mainSummary]] : []),
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompts.push(rpc);
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  const displayActivities = () => events.filter(e => e.type === 'activity' && e.data.displayState !== undefined);
  const sendUpdate = update => send({ method: 'session/update', params: { sessionId: cascadeId, update } });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run bg' }] });
    await waitFor(() => prompts.length === 1);

    // Before admission completes, IDLE + not_fully_idle=1 must not emit waiting.
    mainSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' };
    await runner.scan();
    assert.deepEqual(displayActivities(), []);

    // Admit via two open shell calls and enter waiting.
    sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sh-1', kind: 'execute', title: 'sleep 30' });
    sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sh-2', kind: 'execute', title: 'npm test' });
    await admitted;

    await runner.scan();
    assert.deepEqual(displayActivities(), [
      { type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 2 } },
    ]);
    assert.equal(runner.isActive(), true);
    assert.deepEqual(events.filter(e => e.type === 'turn_end' || e.type === 'idle'), []);

    // Repeated scan with unchanged count is idempotent.
    await runner.scan();
    assert.equal(displayActivities().length, 1);

    // Heartbeat carries displayState: 'waiting' and backgroundTaskCount.
    await waitFor(() => events.some(e => e.type === 'heartbeat' && e.data.displayState === 'waiting'));
    const waitingHb = events.find(e => e.type === 'heartbeat' && e.data.displayState === 'waiting');
    assert.deepEqual(waitingHb.data, { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 2 });

    // Empty text chunk and terminal tool_call_update do NOT prematurely exit waiting.
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } });
    sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sh-1', kind: 'execute', status: 'completed', rawOutput: 'ok' });
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sh-1'));
    assert.equal(displayActivities().length, 1);

    // Next scan reflects updated open shell count (1).
    await runner.scan();
    assert.deepEqual(displayActivities().at(-1), {
      type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 1 },
    });

    // Wake via SQLite status returning to RUNNING -> emits executing.
    mainSummary = { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '1', killed: '0' };
    await runner.scan();
    assert.deepEqual(displayActivities().at(-1), {
      type: 'activity', data: { turnId: 'turn1', displayState: 'executing' },
    });

    // Heartbeat after exiting waiting omits displayState / backgroundTaskCount.
    const hbCountBefore = events.filter(e => e.type === 'heartbeat').length;
    await waitFor(() => events.filter(e => e.type === 'heartbeat').length > hbCountBefore);
    assert.deepEqual(events.filter(e => e.type === 'heartbeat').at(-1).data, { turnId: 'turn1' });

    // Re-enter waiting with 0 open shell calls -> backgroundTaskCount floors at 1.
    sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sh-2', kind: 'execute', status: 'completed', rawOutput: 'ok' });
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sh-2'));
    mainSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' };
    await runner.scan();
    assert.deepEqual(displayActivities().at(-1), {
      type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 1 },
    });

    // New ACP text chunk restores executing before emitting text_delta.
    const idxBeforeText = events.length;
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } });
    await waitFor(() => events.some(e => e.type === 'text_delta' && e.data.delta === 'Done!'));
    const sliceAfterText = events.slice(idxBeforeText);
    const execIdx = sliceAfterText.findIndex(e => e.type === 'activity' && e.data.displayState === 'executing');
    const textIdx = sliceAfterText.findIndex(e => e.type === 'text_delta' && e.data.delta === 'Done!');
    assert.ok(execIdx >= 0 && textIdx > execIdx);

    // Re-enter waiting and wake via non-terminal tool_call_update.
    await runner.scan();
    assert.equal(displayActivities().at(-1).data.displayState, 'waiting');
    sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'new-tool', kind: 'read', status: 'in_progress', title: 'File /tmp/a' });
    await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.data.toolCallId === 'new-tool'));
    assert.equal(displayActivities().at(-1).data.displayState, 'executing');

    // Finish turn cleanly.
    send({ id: prompts[0].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn1'));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('restores executing display state on user steer and clears waiting without redundant activity on turn_end/idle/cancel', async () => {
  const sessionId = 'c'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-bg-steer-clear-'));
  const events = [], prompts = [];
  let acp;
  let mainSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' };
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    scanMs: 30, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readConversationSummaries: async (_db, ids) => new Map(ids.includes(cascadeId) ? [[cascadeId, mainSummary]] : []),
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompts.push(rpc);
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  const displayActivities = () => events.filter(e => e.type === 'activity' && e.data.displayState !== undefined);
  const sendUpdate = update => send({ method: 'session/update', params: { sessionId: cascadeId, update } });
  try {
    const first = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Start' }] });
    await waitFor(() => prompts.length === 1);
    sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sh-1', kind: 'execute', title: 'sleep 10' });
    await first;

    await runner.scan();
    assert.deepEqual(displayActivities(), [
      { type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 1 } },
    ]);

    // User steer immediately restores executing before admission finishes.
    const steer = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd2', text: 'Steer now', messageId: 'm2' }] });
    await waitFor(() => prompts.length === 2);
    assert.deepEqual(displayActivities().at(-1), {
      type: 'activity', data: { turnId: 'turn1', displayState: 'executing' },
    });
    // While steer promptAdmission is pending, scan() must not flip back to waiting.
    await runner.scan();
    assert.equal(displayActivities().length, 2);

    // Admit steer, re-enter waiting, then end turn -> must NOT emit redundant executing before turn_end/idle.
    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    await steer;
    await runner.scan();
    assert.equal(displayActivities().at(-1).data.displayState, 'waiting');
    const countBeforeEnd = displayActivities().length;

    mainSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' };
    send({ id: prompts[0].id, result: { stopReason: 'end_turn' } });
    send({ id: prompts[1].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn1'));
    assert.equal(displayActivities().length, countBeforeEnd);

    // New turn enters waiting, then cancel -> clears waiting without emitting executing.
    mainSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' };
    const second = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn2', deliveries: [{ id: 'd3', text: 'Run 2' }] });
    await waitFor(() => prompts.length === 3);
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running' } });
    await second;
    await runner.scan();
    assert.equal(displayActivities().at(-1).data.turnId, 'turn2');
    assert.equal(displayActivities().at(-1).data.displayState, 'waiting');
    const countBeforeCancel = displayActivities().length;

    runner.accept({ type: 'cancel', sessionId });
    send({ id: prompts[2].id, result: { stopReason: 'cancelled' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn2'));
    assert.equal(displayActivities().length, countBeforeCancel);
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('falls back gracefully to readConversationStates when custom sqlite mock omits readConversationSummaries', async () => {
  const sessionId = 'd'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-sqlite-compat-'));
  const events = [], prompts = [];
  let acp, stateCalls = 0;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readConversationStates: async () => { stateCalls++; return new Map(); },
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompts.push(rpc);
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Task' }] });
    await waitFor(() => prompts.length === 1);
    send({ method: 'session/update', params: { sessionId: cascadeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } } } });
    await admitted;
    await runner.scan();
    assert.ok(stateCalls >= 1);
    assert.deepEqual(events.filter(e => e.type === 'activity' && e.data.displayState !== undefined), []);
    send({ id: prompts[0].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn1'));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not re-enter waiting after cancel before session/prompt settles and keeps heartbeat clear', async () => {
  const sessionId = 'e'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-bg-cancel-race-'));
  const events = [], prompts = [];
  let acp;
  const mainSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' };
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    scanMs: 60_000, heartbeatMs: 30,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readConversationSummaries: async (_db, ids) => new Map(ids.includes(cascadeId) ? [[cascadeId, mainSummary]] : []),
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompts.push(rpc);
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  const displayActivities = () => events.filter(e => e.type === 'activity' && e.data.displayState !== undefined);
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => prompts.length === 1);
    send({ method: 'session/update', params: { sessionId: cascadeId, update: { sessionUpdate: 'tool_call', toolCallId: 'sh-1', kind: 'execute', title: 'sleep 30' } } });
    await admitted;

    await runner.scan();
    assert.deepEqual(displayActivities(), [
      { type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 1 } },
    ]);

    // Cancel turn, then scan before ACP resolves session/prompt.
    runner.accept({ type: 'cancel', sessionId });
    await runner.scan();
    assert.equal(displayActivities().length, 1);

    const hbBefore = events.filter(e => e.type === 'heartbeat').length;
    await waitFor(() => events.filter(e => e.type === 'heartbeat').length > hbBefore);
    const recentHeartbeats = events.filter(e => e.type === 'heartbeat').slice(hbBefore);
    assert.ok(recentHeartbeats.length >= 1);
    for (const hb of recentHeartbeats) {
      assert.deepEqual(hb.data, { turnId: 'turn1' });
    }

    send({ id: prompts[0].id, result: { stopReason: 'cancelled' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn1'));
    assert.equal(displayActivities().length, 1);
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('ignores stale readConversationSummaries snapshot when ACP wake frame arrives mid-scan', async () => {
  const sessionId = 'f'.repeat(24), cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const dir = mkdtempSync(join(tmpdir(), 'agy-bg-stale-scan-'));
  const events = [], prompts = [];
  let acp, releaseScan;
  let holdNextScan = false;
  const waitingSnapshot = new Map([[cascadeId, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' }]]);
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, mcpServer: {}, cwd: dir,
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readConversationSummaries: async (_db, ids) => {
        if (!ids.includes(cascadeId)) return new Map();
        if (holdNextScan) {
          holdNextScan = false;
          await new Promise(resolve => { releaseScan = resolve; });
        }
        return waitingSnapshot;
      },
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') prompts.push(rpc);
        else send({ id: rpc.id, result: { sessionId: cascadeId } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  const displayActivities = () => events.filter(e => e.type === 'activity' && e.data.displayState !== undefined);
  const sendUpdate = update => send({ method: 'session/update', params: { sessionId: cascadeId, update } });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => prompts.length === 1);
    sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sh-1', kind: 'execute', title: 'sleep 30' });
    await admitted;

    // Enter waiting first.
    await runner.scan();
    assert.deepEqual(displayActivities(), [
      { type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 1 } },
    ]);

    // Start a scan that stalls inside readConversationSummaries; while stalled, ACP wakes with text.
    holdNextScan = true;
    const inflightScan = runner.scan();
    await waitFor(() => Boolean(releaseScan));
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Woke up!' } });
    await waitFor(() => events.some(e => e.type === 'text_delta' && e.data.delta === 'Woke up!'));
    assert.deepEqual(displayActivities().at(-1), {
      type: 'activity', data: { turnId: 'turn1', displayState: 'executing' },
    });

    // Stale IDLE + not_fully_idle=1 snapshot resolves -> must NOT flip back to waiting.
    releaseScan();
    releaseScan = undefined;
    await inflightScan;
    assert.deepEqual(displayActivities(), [
      { type: 'activity', data: { turnId: 'turn1', displayState: 'waiting', backgroundTaskCount: 1 } },
      { type: 'activity', data: { turnId: 'turn1', displayState: 'executing' } },
    ]);

    // Also verify when starting from executing: an ACP frame during readConversationSummaries blocks stale waiting.
    holdNextScan = true;
    const secondScan = runner.scan();
    await waitFor(() => Boolean(releaseScan));
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still running!' } });
    await waitFor(() => events.some(e => e.type === 'text_delta' && e.data.delta === 'Still running!'));
    releaseScan();
    releaseScan = undefined;
    await secondScan;
    assert.equal(displayActivities().length, 2);

    send({ id: prompts[0].id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.turnId === 'turn1'));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('stops ACP child and settles Unknown model ID from session/set_model as auth_invalid without throwing', { timeout: 8_000 }, async () => {
  const sessionId = '9'.repeat(24), cascadeId = '99999999-9999-4999-8999-999999999999';
  const dir = mkdtempSync(join(tmpdir(), 'agy-unknown-model-id-'));
  const events = [], warnings = [], processes = [], calls = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  let seq = 0;
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
    uplink: { emit: (type, data) => { events.push({ type, data }); return ++seq; } },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
        kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp });
        if (rpc.method === 'session/set_model') {
          send(acp, {
            id: rpc.id,
            error: {
              code: -32602,
              message: 'Invalid params',
              data: { details: 'Unknown model ID: gemini-4-neon-medium' },
            },
          });
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
        }
      });
      return acp;
    },
    logger: { warn: msg => warnings.push(msg), info() {} },
  });
  try {
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'agy-sandbox/gemini-4-neon-medium',
      deliveries: [{ id: 'd1', text: 'hello' }],
    });
    assert.equal(processes.length, 1);
    assert.equal(processes[0].killed, 1);
    assert.equal(calls.filter(rpc => rpc.method === 'session/prompt').length, 0);
    assert.equal(runner.isActive(), false);
    const turn1Events = events.filter(e => e.data.turnId === 'turn-1');
    assert.deepEqual(turn1Events.map(e => e.type), ['error', 'turn_end', 'idle']);
    assert.equal(turn1Events[0].data.errorCode, 'auth_invalid');
    assert.deepEqual(turn1Events[0].data.deliveryIds, ['d1']);
    assert.match(turn1Events[0].data.message, /Unknown model ID: gemini-4-neon-medium/);
    assert.equal(turn1Events[1].data.stopReason, 'error');

    // Replaying the same deliveryId must be ignored without respawning.
    await runner.accept({
      type: 'dispatch', sessionId, turnId: 'turn-1', model: 'agy-sandbox/gemini-4-neon-medium',
      deliveries: [{ id: 'd1', text: 'hello' }],
    });
    assert.equal(processes.length, 1);
    assert.equal(events.filter(e => e.data.turnId === 'turn-1').length, 3);
  } finally {
    for (const acp of processes) acp.emit('exit', 0);
    await runner.close();
    for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const authCase of [
  {
    name: '403 PERMISSION_DENIED license error during setup',
    phase: 'setup',
    rpcError: { code: -32603, message: '403 PERMISSION_DENIED (#3501): You do not have a valid license of this product' },
  },
  {
    name: 'RESTRICTED_AGE during setup',
    phase: 'setup',
    rpcError: { code: -32603, message: 'Internal error', data: { details: 'RESTRICTED_AGE: account blocked by age verification' } },
  },
  {
    name: 'HTTP 403 status field during prompt',
    phase: 'prompt',
    rpcError: { code: -32603, message: 'Internal error', data: { status: 403, message: 'Forbidden' } },
  },
  {
    name: 'PERMISSION_DENIED status field during prompt',
    phase: 'prompt',
    rpcError: { code: -32603, message: 'Internal error', data: { status: 'PERMISSION_DENIED', details: 'You do not have a valid license of this product' } },
  },
  {
    name: '403 PERMISSION_DENIED during prompt',
    phase: 'prompt',
    rpcError: { code: -32603, message: 'Internal error', data: { details: '403 PERMISSION_DENIED (#3501): You do not have a valid license of this product' } },
  },
  {
    name: 'RESTRICTED_AGE during prompt',
    phase: 'prompt',
    rpcError: { code: -32603, message: 'RESTRICTED_AGE' },
  },
]) {
  test(`classifies ${authCase.name} as auth_invalid without replay`, { timeout: 8_000 }, async () => {
    const sessionId = '8'.repeat(24), cascadeId = '88888888-8888-4888-8888-888888888888';
    const dir = mkdtempSync(join(tmpdir(), 'agy-403-auth-invalid-'));
    const events = [], processes = [], prompts = [];
    const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
    const runner = createResidentRunner({
      sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
      spawnAgy() {
        const acp = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
          kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
        });
        processes.push(acp);
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          if (rpc.method === 'session/set_model' && authCase.phase === 'setup') {
            send(acp, { id: rpc.id, error: authCase.rpcError });
            return;
          }
          if (rpc.method === 'session/prompt') {
            prompts.push({ rpc, acp });
            send(acp, { id: rpc.id, error: authCase.rpcError });
            return;
          }
          if (rpc.id !== undefined) {
            send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
          }
        });
        return acp;
      },
      logger: { warn() {}, info() {} },
    });
    try {
      await runner.accept({
        type: 'dispatch', sessionId, turnId: 'turn-1', model: 'agy-model',
        deliveries: [{ id: 'd1', text: 'hello' }],
      });
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
      const turn1Events = events.filter(e => e.data.turnId === 'turn-1');
      assert.deepEqual(turn1Events.map(e => e.type), ['error', 'turn_end', 'idle']);
      assert.equal(turn1Events[0].data.errorCode, 'auth_invalid');
      assert.deepEqual(turn1Events[0].data.deliveryIds, ['d1']);
      assert.equal(turn1Events[1].data.stopReason, 'error');
    } finally {
      for (const acp of processes) acp.emit('exit', 0);
      await runner.close();
      for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const nonAuthMessage of [
  "EACCES: permission denied, open '/tmp/x'",
  'Permission denied (publickey)',
  'Response returned 403 bytes with code 4030',
]) {
  test(`does not misclassify non-auth error as auth_invalid: ${nonAuthMessage}`, { timeout: 8_000 }, async () => {
    const sessionId = '7'.repeat(24), cascadeId = '77777777-7777-4777-8777-777777777777';
    const dir = mkdtempSync(join(tmpdir(), 'agy-non-auth-error-'));
    const events = [], processes = [];
    const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
    const runner = createResidentRunner({
      sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 10,
      uplink: { emit: (type, data) => events.push({ type, data }) },
      sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
      spawnAgy() {
        const acp = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), killed: 0,
          kill() { this.killed++; queueMicrotask(() => this.emit('exit', 0, 'SIGTERM')); },
        });
        processes.push(acp);
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          if (rpc.method === 'session/prompt') {
            send(acp, { id: rpc.id, error: { code: -32603, message: nonAuthMessage } });
            return;
          }
          if (rpc.id !== undefined) {
            send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: cascadeId } : {} });
          }
        });
        return acp;
      },
      logger: { warn() {}, info() {} },
    });
    try {
      await assert.rejects(
        runner.accept({
          type: 'dispatch', sessionId, turnId: 'turn-1', model: 'agy-model',
          deliveries: [{ id: 'd1', text: 'hello' }],
        }),
        /./,
      );
      await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn-1'));
      const err = events.find(e => e.type === 'error' && e.data.turnId === 'turn-1');
      assert.ok(err);
      assert.equal(err.data.errorCode, undefined);
    } finally {
      for (const acp of processes) acp.emit('exit', 0);
      await runner.close();
      for (const acp of processes) { acp.stdin.end(); acp.stdout.end(); }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

function pbVarint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return Buffer.from(out);
}
const pbFieldBytes = (field, value) => {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(buf.length), buf]);
};
const pbFieldInt = (field, value) => Buffer.concat([pbVarint(field << 3), pbVarint(value)]);
function encodeGenMetadata({ executionId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', requestId, cascadeId, rootCascadeId, model = 'gemini-4-neon', uncachedInput = 100, cachedRead = 0, output = 50, thought = 0 }) {
  const kv = (k, v) => pbFieldBytes(20, Buffer.concat([pbFieldBytes(1, k), pbFieldBytes(2, v)]));
  const usage = Buffer.concat([
    pbFieldInt(2, uncachedInput),
    pbFieldInt(3, output),
    pbFieldInt(5, cachedRead),
    pbFieldInt(9, thought),
  ]);
  const chat = Buffer.concat([
    pbFieldBytes(4, usage),
    pbFieldBytes(19, model),
    kv('cascade_id', cascadeId),
    kv('root_cascade_id', rootCascadeId),
    kv('request_id', requestId),
  ]);
  return Buffer.concat([pbFieldBytes(1, chat), pbFieldBytes(4, executionId)]);
}

test('resumes settled subagent via native send_message with split frames, incremental usage only, and no duplicate session/load', async () => {
  const sessionId = 'a'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-send-message-resume-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'req-r1', cascadeId: sub, rootCascadeId: root, uncachedInput: 100, output: 40 }) },
  ];
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async (path, after) => basename(path) === `${sub}.db` ? usageRows.filter(row => row.idx > after) : [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db`
        ? { rootId: root, role: 'Code Reviewer', typeName: 'research', prompt: 'Review round 1' }
        : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    // Round 1: invoke_subagent
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'd1', text: 'Start' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', name: 'invoke_subagent', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Role: 'Code Reviewer', Prompt: 'Review round 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Round 1 done' } });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    const r1Events = events.filter(e => e.data.subagentToolCallId === 'invoke-1');
    assert.deepEqual(r1Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['req-r1']);
    assert.equal(r1Events.findLast(e => e.type === 'turn_end')?.data.stopReason, 'end_turn');

    // Round 2: native send_message arrives split across tool_call + tool_call_update
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-2', title: 'Run send_message', status: 'pending' });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-2', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Fix edge cases' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-2', status: 'completed' });

    const smStarts = events.filter(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-2');
    assert.deepEqual(smStarts.at(-1).data, {
      turnId: 'turn1', toolCallId: 'sm-2', name: 'subagent',
      input: { task: 'Fix edge cases', title: 'Code Reviewer' },
    });
    // Same ACP process: already subscribed, must NOT call session/load again or session/resume.
    assert.equal(methods.filter(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub).length, 1);
    assert.equal(methods.filter(rpc => rpc.method === 'session/resume' && rpc.params.sessionId === sub).length, 0);

    // Round 2 activity & incremental usage only
    usageRows.push({ idx: 1, data: encodeGenMetadata({ requestId: 'req-r2', cascadeId: sub, rootCascadeId: root, uncachedInput: 220, output: 90 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' });
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Round 2 done' } });
    await runner.scan();

    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    const r2Events = events.filter(e => e.data.subagentToolCallId === 'sm-2');
    assert.equal(r2Events.find(e => e.type === 'turn_start')?.data.meta.task, 'Fix edge cases');
    assert.equal(r2Events.find(e => e.type === 'turn_start')?.data.meta.title, 'Code Reviewer');
    assert.deepEqual(r2Events.filter(e => e.type === 'text_delta').map(e => e.data.delta), ['Round 2 done']);
    assert.deepEqual(r2Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['req-r2']);
    assert.equal(r2Events.findLast(e => e.type === 'turn_end')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('protects resumed subagent from premature settle while conversation_summaries.db is still IDLE', async () => {
  const sessionId = 'b'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-send-message-race-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Task 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Start' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Task 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.ok(events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1'));

    // Issue send_message while conversation_summaries.db is STILL reporting stale IDLE.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-race', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Task 2' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-race', status: 'completed' });

    // Multiple scans during the IDLE race window must NOT settle sm-race prematurely.
    await runner.scan();
    await runner.scan();
    assert.ok(events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-race'));
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-race'));

    // Now AGY transitions the child to RUNNING, then later back to IDLE.
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-race'));

    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-race')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('cold-resumes disk subagent via send_message after bridge restart using readUsageTail and session/resume', async () => {
  const sessionId = 'c'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const dir = mkdtempSync(join(tmpdir(), 'agy-cold-resume-subagent-'));
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  writeFileSync(join(dir, 'sessions', sessionId), root);
  writeFileSync(join(dir, 'conversations', `${sub}.db`), '');

  const events = [], methods = [], tailReads = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' }]]);
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'old-0', cascadeId: sub, rootCascadeId: root, uncachedInput: 50, output: 10 }) },
    { idx: 1, data: encodeGenMetadata({ requestId: 'old-1', cascadeId: sub, rootCascadeId: root, uncachedInput: 60, output: 20 }) },
    { idx: 2, data: encodeGenMetadata({ requestId: 'new-2', cascadeId: sub, rootCascadeId: root, uncachedInput: 300, output: 120 }) },
  ];
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async path => {
        tailReads.push(basename(path));
        return basename(path) === `${sub}.db` ? 1 : -1;
      },
      readUsagePage: async (path, after) => basename(path) === `${sub}.db` ? usageRows.filter(row => row.idx > after) : [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db`
        ? { rootId: root, role: 'DB Debugger', typeName: 'research', prompt: 'Initial check' }
        : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn2', deliveries: [{ id: 'd2', text: 'Follow up' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking' } });
    await admitted;

    // Pre-existing sub.db must NOT be auto-discovered before send_message.
    await runner.scan();
    assert.equal(methods.filter(rpc => rpc.params?.sessionId === sub).length, 0);

    // send_message with lowercase keys wakes the historical subagent.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-cold', title: 'send_message', status: 'in_progress', rawInput: { recipient: sub, message: 'Check lock wait' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-cold', status: 'completed' });

    await waitFor(() => methods.some(rpc => rpc.method === 'session/resume' && rpc.params.sessionId === sub));
    assert.equal(methods.filter(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub).length, 0);
    assert.ok(tailReads.includes(`${sub}.db`));
    assert.deepEqual(events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-cold')?.data, {
      turnId: 'turn2', toolCallId: 'sm-cold', name: 'subagent',
      input: { task: 'Check lock wait', title: 'DB Debugger' },
    });

    // Live round-2 output clears awaitingActivation and bills only idx 2.
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Lock found' } });
    await runner.scan();

    const subEvents = events.filter(e => e.data.subagentToolCallId === 'sm-cold');
    assert.deepEqual(subEvents.filter(e => e.type === 'text_delta').map(e => e.data.delta), ['Lock found']);
    assert.deepEqual(subEvents.filter(e => e.type === 'usage').map(e => e.data.requestId), ['new-2']);
    assert.equal(subEvents.findLast(e => e.type === 'turn_end')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('keeps send_message as a normal tool call when steering an already-running subagent', async () => {
  const sessionId = 'd'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-send-message-steer-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Runner', prompt: 'Long task' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Runner', Prompt: 'Long task' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // Steer the running child: must stay a normal send_message tool call.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-steer', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Also check logs' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-steer', status: 'completed', rawOutput: 'Delivered' });
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-steer'));

    const steerStart = events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-steer');
    assert.equal(steerStart?.data.name, 'send_message');
    assert.ok(!events.some(e => e.data.subagentToolCallId === 'sm-steer'));
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1'));
    assert.equal(methods.filter(rpc => rpc.method === 'session/load').length, 1);

    // Original running subagent continues streaming and settles normally.
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checked logs too' } });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.deepEqual(events.filter(e => e.type === 'text_delta' && e.data.subagentToolCallId === 'invoke-1').map(e => e.data.delta), ['Checked logs too']);
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not misclassify mcp_nia_send_message or non-child Recipients as subagent', async () => {
  const sessionId = 'e'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const foreignRoot = '99999999-9999-4999-8999-999999999999';
  const foreignSub = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const dir = mkdtempSync(join(tmpdir(), 'agy-send-message-nonchild-'));
  const events = [], methods = [];
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${foreignSub}.db` ? { rootId: foreignRoot, role: 'Other' } : undefined,
      readConversationSummaries: async () => new Map(),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');

    // 1. GroupChat MCP send_message
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'mcp-sm', name: 'mcp_nia_send_message', title: 'MCP Tool send_message', status: 'in_progress', rawInput: { content: 'Hello group', Recipient: foreignSub } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-sm', status: 'completed', rawOutput: 'ok' });
    await admitted;

    // 2. Native send_message with non-UUID Recipient
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'bad-id', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: 'not-a-uuid', Message: 'Hi' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'bad-id', status: 'completed', rawOutput: 'err' });

    // 3. Native send_message with foreign rootId Recipient
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'foreign-id', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: foreignSub, Message: 'Hi foreign' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'foreign-id', status: 'completed', rawOutput: 'sent' });

    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'foreign-id'));

    for (const id of ['mcp-sm', 'bad-id', 'foreign-id']) {
      const start = events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === id);
      assert.equal(start?.data.name, 'send_message');
      assert.ok(!events.some(e => e.data.subagentToolCallId === id));
    }
    assert.equal(methods.filter(rpc => rpc.method === 'session/load' || rpc.method === 'session/resume').length, 0);

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('re-attaches a settled subagent via conversation_summaries.db reactivation fallback with synthetic link', async () => {
  const sessionId = 'f'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-summary-reactivate-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'fb-r1', cascadeId: sub, rootCascadeId: root, uncachedInput: 80, output: 20 }) },
  ];
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async (path, after) => basename(path) === `${sub}.db` ? usageRows.filter(row => row.idx > after) : [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Monitor', prompt: 'Watch logs' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Monitor', Prompt: 'Watch logs' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.ok(events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1'));

    // Without any send_message frame, conversation_summaries.db flips back to active.
    usageRows.push({ idx: 1, data: encodeGenMetadata({ requestId: 'fb-r2', cascadeId: sub, rootCascadeId: root, uncachedInput: 90, output: 30 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' });
    await runner.scan();
    assert.equal(methods.filter(rpc => rpc.method === 'session/load').length, 1);

    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reactivated output' } });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    const syntheticTurnStart = events.find(e => e.type === 'turn_start' && e.data.subagentToolCallId?.startsWith('agy-child-'));
    assert.ok(syntheticTurnStart, 'expected synthetic link for reactivated subagent');
    const synId = syntheticTurnStart.data.subagentToolCallId;
    const synEvents = events.filter(e => e.data.subagentToolCallId === synId);
    assert.deepEqual(synEvents.filter(e => e.type === 'text_delta').map(e => e.data.delta), ['Reactivated output']);
    assert.deepEqual(synEvents.filter(e => e.type === 'usage').map(e => e.data.requestId), ['fb-r2']);
    assert.equal(synEvents.findLast(e => e.type === 'turn_end')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not clear awaitingActivation on user_message_chunk during IDLE race window', async () => {
  const sessionId = '1'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-race-user-chunk-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Task 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Task 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-uc', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Task 2' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-uc', status: 'completed' });

    // A user_message_chunk echo arriving while summaries DB is still IDLE must NOT clear awaitingActivation.
    update(sub, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Task 2' } });
    await runner.scan();
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-uc'));

    // Once real model output arrives, subsequent IDLE settles normally.
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done 2' } });
    await runner.scan();
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-uc')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('settles unactivated resumed subagent after timeout even when send_message never reports completed', async () => {
  const sessionId = '2'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-race-timeout-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  let clockOffset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + clockOffset;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Task 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Task 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    // send_message stays in_progress (never receives status: 'completed'), then root prompt finishes.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-no-end', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Stuck wake' } });
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));

    // Main turn ended -> first scan arms activationDeadline, still within window so not settled yet.
    await runner.scan();
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-no-end'));

    // Advance past activation timeout -> settles cleanly instead of hanging forever.
    clockOffset += 6_000;
    await runner.scan();
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-no-end')?.data.stopReason, 'end_turn');
  } finally {
    Date.now = realNow;
    await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true });
  }
});

test('checks missing-db split send_message Recipient in SQLite only once', async () => {
  const sessionId = '3'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const missingSub = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const dir = mkdtempSync(join(tmpdir(), 'agy-missing-db-sm-'));
  const events = [], methods = [];
  let metaReads = 0;
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async () => { metaReads++; throw new Error('ENOENT'); },
      readConversationSummaries: async () => new Map(),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } });
    await admitted;

    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-miss', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: missingSub } });
    await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-miss'));

    // Subsequent split updates on the same toolCallId must NOT re-query SQLite.
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-miss', status: 'in_progress', rawInput: { Message: 'hello' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-miss', status: 'completed', rawOutput: 'not found' });
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-miss'));

    assert.equal(metaReads, 1);
    assert.equal(events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-miss')?.data.name, 'send_message');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('finish waits for in-flight pendingSendMessageChecks before emitting root turn_end', async () => {
  const sessionId = '4'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const dir = mkdtempSync(join(tmpdir(), 'agy-finish-pending-sm-'));
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  writeFileSync(join(dir, 'sessions', sessionId), root);
  writeFileSync(join(dir, 'conversations', `${sub}.db`), '');

  const events = [], methods = [];
  let releaseMeta;
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => {
        if (basename(path) !== `${sub}.db`) return undefined;
        await new Promise(resolve => { releaseMeta = resolve; });
        return { rootId: root, role: 'Async Worker', prompt: 'Init' };
      },
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn2', deliveries: [{ id: 'd2', text: 'Resume child' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waking child' } });
    await admitted;

    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-slow', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Continue' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-slow', status: 'completed' });
    await waitFor(() => Boolean(releaseMeta));

    // Root prompt ends while readTrajectoryMetadata is still in-flight.
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await sleep(30);
    assert.ok(!events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));

    // Release metadata check -> subagent tool_call_start and child turn_start must appear before root turn_end.
    releaseMeta();
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));

    const toolStartIdx = events.findIndex(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-slow' && e.data.name === 'subagent');
    const childStartIdx = events.findIndex(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-slow');
    const rootEndIdx = events.findIndex(e => e.type === 'turn_end' && !e.data.subagentToolCallId);
    assert.ok(toolStartIdx >= 0 && childStartIdx >= 0 && rootEndIdx > childStartIdx);
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not promote a steer send_message into a phantom subagent if the child settles before completed arrives', async () => {
  const sessionId = '5'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-steer-settle-race-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Runner', prompt: 'Task 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Runner', Prompt: 'Task 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // 1. Steer send_message starts while subagent is still running.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-steer-race', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Hurry up' } });
    await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-steer-race'));

    // 2. Before send_message completes, the subagent finishes and moves into settledChildren.
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.ok(events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1'));

    // 3. The steer send_message completed frame arrives: must stay a normal send_message, NOT spawn a phantom subagent.
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-steer-race', status: 'completed', rawOutput: 'ok' });
    await runner.scan();

    const steerStarts = events.filter(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-steer-race');
    assert.deepEqual(steerStarts.map(e => e.data.name), ['send_message']);
    assert.ok(!events.some(e => e.data.subagentToolCallId === 'sm-steer-race'));

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not misbind a summary-reactivated subagent to an unrelated invoke_subagent in the same turn', async () => {
  const sessionId = '6'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-reactivate-no-misbind-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Monitor', prompt: 'Watch logs' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Monitor', Prompt: 'Watch logs' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    // New unrelated invoke_subagent is pending in the same turn (no child .db yet).
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-new', title: 'Run invoke_subagent', rawInput: { Role: 'Monitor', Prompt: 'Watch logs' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-new', status: 'completed' });

    // Old settled sub reactivates via conversation_summaries.db -> must NOT steal invoke-new.
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.ok(!events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-new'));

    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.ok(!events.some(e => e.data.subagentToolCallId === 'invoke-new'));
    assert.ok(events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId?.startsWith('agy-child-')));

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('settles an IDLE-in-DB child on the fly when send_message arrives before scan() and bills incremental usage once', async () => {
  const sessionId = '7'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-send-message-idle-race-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'race-r1-a', cascadeId: sub, rootCascadeId: root, uncachedInput: 100, output: 20 }) },
  ];
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async (path, after) => basename(path) === `${sub}.db` ? usageRows.filter(row => row.idx > after) : [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Analyst', prompt: 'Round 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Analyst', Prompt: 'Round 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // Subagent finishes round 1 (final usage idx=1 + DB flips to IDLE), BEFORE periodic scan() runs.
    usageRows.push({ idx: 1, data: encodeGenMetadata({ requestId: 'race-r1-b', cascadeId: sub, rootCascadeId: root, uncachedInput: 120, output: 30 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });

    // Main immediately wakes the subagent via send_message while sub is still in `children`.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-wake', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Round 2 task' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-wake', status: 'completed', rawOutput: 'Delivered' });

    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-wake'));
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-wake'));

    // Round 1 must have settled cleanly with both r1 usage rows billed to invoke-1.
    const r1Events = events.filter(e => e.data.subagentToolCallId === 'invoke-1');
    assert.deepEqual(r1Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['race-r1-a', 'race-r1-b']);
    assert.equal(r1Events.filter(e => e.type === 'turn_end').length, 1);
    assert.equal(r1Events.find(e => e.type === 'turn_end')?.data.stopReason, 'end_turn');

    // sm-wake must be mapped to a subagent card, and round 2 only bills idx=2.
    const wakeStart = events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-wake');
    assert.equal(wakeStart?.data.name, 'subagent');
    assert.deepEqual(wakeStart?.data.input, { task: 'Round 2 task', title: 'Analyst' });

    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' });
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Round 2 answer' } });
    usageRows.push({ idx: 2, data: encodeGenMetadata({ requestId: 'race-r2', cascadeId: sub, rootCascadeId: root, uncachedInput: 200, output: 40 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    const r2Events = events.filter(e => e.data.subagentToolCallId === 'sm-wake');
    assert.deepEqual(r2Events.filter(e => e.type === 'text_delta').map(e => e.data.delta), ['Round 2 answer']);
    assert.deepEqual(r2Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['race-r2']);
    assert.equal(r2Events.filter(e => e.type === 'turn_end').length, 1);
    assert.equal(r2Events.find(e => e.type === 'turn_end')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not prematurely settle an awaitingActivation child when another send_message arrives while DB is still IDLE', async () => {
  const sessionId = '8'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-awaiting-activation-sm-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let summaryChecks = 0;
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Task 1' } : undefined,
      readConversationSummaries: async (_db, ids) => {
        summaryChecks++;
        return new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)]));
      },
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Task 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    // First send_message wakes the settled child -> sub enters awaitingActivation while DB is still stale IDLE.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-wake-1', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Task 2' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-wake-1', status: 'completed' });
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-wake-1'));

    const checksBeforeSecondSm = summaryChecks;
    // Second send_message while sub is still awaitingActivation and DB is still stale IDLE:
    // must NOT settle sm-wake-1 and must stay a normal send_message tool call.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-followup', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Extra hint' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-followup', status: 'completed', rawOutput: 'Delivered' });
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-followup'));

    assert.equal(summaryChecks, checksBeforeSecondSm);
    assert.equal(events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-followup')?.data.name, 'send_message');
    assert.ok(!events.some(e => e.data.subagentToolCallId === 'sm-followup'));
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-wake-1'));

    // Once real child output arrives and DB stays IDLE, sm-wake-1 settles cleanly.
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done 2' } });
    await runner.scan();
    assert.equal(events.filter(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-wake-1').length, 1);

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not double-settle when scan() concurrently settles the child during async send_message state check', async () => {
  const sessionId = '9'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-concurrent-scan-sm-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let holdLiveCheck = false, releaseLiveCheck;
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Task 1' } : undefined,
      readConversationSummaries: async (_db, ids) => {
        if (holdLiveCheck && ids.length === 1 && ids[0] === sub) {
          holdLiveCheck = false;
          await new Promise(resolve => { releaseLiveCheck = resolve; });
        }
        return new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)]));
      },
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Task 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // Flip DB to IDLE and hold the live send_message check while scan() concurrently settles invoke-1.
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    holdLiveCheck = true;
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-concurrent', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Round 2' } });
    await waitFor(() => Boolean(releaseLiveCheck));

    await runner.scan();
    assert.equal(events.filter(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1').length, 1);

    // Release live check -> must NOT double-settle invoke-1 and must map sm-concurrent to subagent.
    releaseLiveCheck();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-concurrent'));

    assert.equal(events.filter(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1').length, 1);
    assert.equal(events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-concurrent')?.data.name, 'subagent');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('queues and replays split tool_call_update frames in order during async send_message state check', async () => {
  const sessionId = '0'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-split-live-check-sm-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let holdLiveCheck = false, releaseLiveCheck;
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Reviewer', prompt: 'Round 1' } : undefined,
      readConversationSummaries: async (_db, ids) => {
        if (holdLiveCheck && ids.length === 1 && ids[0] === sub) {
          holdLiveCheck = false;
          await new Promise(resolve => { releaseLiveCheck = resolve; });
        }
        return new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)]));
      },
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Reviewer', Prompt: 'Round 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    holdLiveCheck = true;

    // Frame 1 carries Recipient (triggers live DB check); frames 2 & 3 arrive while check is in-flight.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-split', name: 'send_message', title: 'Run send_message', status: 'pending', rawInput: { Recipient: sub } });
    await waitFor(() => Boolean(releaseLiveCheck));
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-split', status: 'in_progress', rawInput: { Message: 'Check diff carefully' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-split', status: 'completed', rawOutput: 'Sent' });

    // Nothing emitted for sm-split until the live check resolves.
    assert.ok(!events.some(e => e.data.toolCallId === 'sm-split'));

    releaseLiveCheck();
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-split'));

    const splitEvents = events.filter(e => e.data.toolCallId === 'sm-split');
    const starts = splitEvents.filter(e => e.type === 'tool_call_start');
    assert.ok(starts.length >= 1);
    assert.ok(starts.every(e => e.data.name === 'subagent'));
    assert.deepEqual(starts.at(-1)?.data.input, { task: 'Check diff carefully', title: 'Reviewer' });
    const lastStartIdx = events.findLastIndex(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-split');
    const endIdx = events.findIndex(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-split');
    assert.ok(lastStartIdx >= 0 && endIdx > lastStartIdx);
    assert.ok(events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-split'));

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('handles reverse concurrency when scan() is suspended in readUsagePage while send_message wakes round 2', async () => {
  const sessionId = 'a'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-reverse-scan-usage-race-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'rev-r1-a', cascadeId: sub, rootCascadeId: root, uncachedInput: 50, output: 10 }) },
  ];
  let holdSubUsage = false, releaseSubUsage, subUsageReadsDuringRace = 0;
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async (path, after) => {
        if (basename(path) !== `${sub}.db`) return [];
        if (holdSubUsage) {
          subUsageReadsDuringRace++;
          if (!releaseSubUsage) await new Promise(resolve => { releaseSubUsage = resolve; });
        }
        return usageRows.filter(row => row.idx > after);
      },
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Analyst', prompt: 'Round 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Analyst', Prompt: 'Round 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // Round 1 finishes with unsettled idx=1; start scan() and pause it inside sub's readUsagePage.
    usageRows.push({ idx: 1, data: encodeGenMetadata({ requestId: 'rev-r1-b', cascadeId: sub, rootCascadeId: root, uncachedInput: 80, output: 15 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    holdSubUsage = true;
    const scanPromise = runner.scan();
    await waitFor(() => Boolean(releaseSubUsage));

    // While scan() is suspended in readUsagePage, send_message arrives and shares the in-flight usage scan.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-rev', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Round 2' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-rev', status: 'completed', rawOutput: 'Delivered' });
    await sleep(20);

    // Release readUsagePage and wait for both scan() and sm-rev wake to finish.
    holdSubUsage = false;
    releaseSubUsage();
    await scanPromise;
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-rev'));
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-rev'));

    // Round 1 usage must be read and billed once, with a single turn_end.
    assert.equal(subUsageReadsDuringRace, 1);
    const r1Events = events.filter(e => e.data.subagentToolCallId === 'invoke-1');
    assert.deepEqual(r1Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['rev-r1-a', 'rev-r1-b']);
    assert.equal(r1Events.filter(e => e.type === 'turn_end').length, 1);

    // Round 2 must remain active in children and complete cleanly on subsequent activity + scan.
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-rev'));
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' });
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Round 2 done' } });
    usageRows.push({ idx: 2, data: encodeGenMetadata({ requestId: 'rev-r2', cascadeId: sub, rootCascadeId: root, uncachedInput: 90, output: 20 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();

    const r2Events = events.filter(e => e.data.subagentToolCallId === 'sm-rev');
    assert.deepEqual(r2Events.filter(e => e.type === 'text_delta').map(e => e.data.delta), ['Round 2 done']);
    assert.deepEqual(r2Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['rev-r2']);
    assert.equal(r2Events.filter(e => e.type === 'turn_end').length, 1);

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('deduplicates usage and maps only the first of two concurrent send_message calls to the same IDLE child', async () => {
  const sessionId = 'b'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-double-sm-race-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'dup-r1-a', cascadeId: sub, rootCascadeId: root, uncachedInput: 60, output: 10 }) },
  ];
  const liveResolvers = [];
  let holdLiveChecks = false;
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async (path, after) => basename(path) === `${sub}.db` ? usageRows.filter(row => row.idx > after) : [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Round 1' } : undefined,
      readConversationSummaries: async (_db, ids) => {
        if (holdLiveChecks && ids.length === 1 && ids[0] === sub) {
          await new Promise(resolve => { liveResolvers.push(resolve); });
        }
        return new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)]));
      },
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Round 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // Round 1 finishes with unsettled idx=1; two consecutive send_message calls arrive while live check is in-flight.
    usageRows.push({ idx: 1, data: encodeGenMetadata({ requestId: 'dup-r1-b', cascadeId: sub, rootCascadeId: root, uncachedInput: 70, output: 15 }) });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    holdLiveChecks = true;

    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-first', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Round 2' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-first', status: 'completed' });
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-second', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Follow-up note' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-second', status: 'completed', rawOutput: 'Delivered' });
    await waitFor(() => liveResolvers.length === 2);

    // Release both checks together.
    holdLiveChecks = false;
    liveResolvers.shift()();
    liveResolvers.shift()();
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-second'));

    // Round 1 usage billed exactly once and settled once.
    const r1Events = events.filter(e => e.data.subagentToolCallId === 'invoke-1');
    assert.deepEqual(r1Events.filter(e => e.type === 'usage').map(e => e.data.requestId), ['dup-r1-a', 'dup-r1-b']);
    assert.equal(r1Events.filter(e => e.type === 'turn_end').length, 1);

    // First send_message maps to subagent; second stays a normal send_message tool call.
    assert.equal(events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-first')?.data.name, 'subagent');
    assert.ok(events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-first'));
    assert.equal(events.find(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-second')?.data.name, 'send_message');
    assert.ok(!events.some(e => e.data.subagentToolCallId === 'sm-second'));

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('upgrades split send_message whose first tool_call has no rawInput and protects resumed child from stale killed=1', async () => {
  const sessionId = 'c'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-split-empty-first-sm-'));
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Coder', prompt: 'Round 1' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Coder', Prompt: 'Round 1' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === sub));

    // Round 1 ends with killed='1' in DB before scan() runs.
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '1' });

    // Frame 1 has no rawInput (emits initial non-subagent start); Frame 2 brings Recipient and upgrades to subagent.
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'sm-late-rec', title: 'Run send_message', status: 'pending' });
    await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-late-rec' && e.data.name !== 'subagent'));
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-late-rec', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Retry round 2' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'sm-late-rec', status: 'completed' });

    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-late-rec'));
    await waitFor(() => events.some(e => e.type === 'tool_call_end' && e.data.toolCallId === 'sm-late-rec'));

    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1')?.data.stopReason, 'cancelled');
    const upgraded = events.findLast(e => e.type === 'tool_call_start' && e.data.toolCallId === 'sm-late-rec');
    assert.equal(upgraded?.data.name, 'subagent');
    assert.deepEqual(upgraded?.data.input, { task: 'Retry round 2', title: 'Coder' });

    // While DB still reports stale killed='1', scan() must NOT prematurely cancel the awaitingActivation round 2.
    await runner.scan();
    assert.ok(!events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-late-rec'));

    // Once round 2 produces output and finishes IDLE, it settles cleanly with end_turn.
    update(sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered' } });
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await runner.scan();
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-late-rec')?.data.stopReason, 'end_turn');

    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('resolveHostedAgyModelKey maps whitelisted AGY raw models case-insensitively and ignores unknown models', () => {
  assert.equal(resolveHostedAgyModelKey('gemini-4-hydrogen'), 'agy-sandbox/gemini-4-hydrogen');
  assert.equal(resolveHostedAgyModelKey('gemini-4-hydrogen-tiered-high'), 'agy-sandbox/gemini-4-hydrogen');
  assert.equal(resolveHostedAgyModelKey('  GEMINI-4-HYDROGEN-TIERED-XHIGH  '), 'agy-sandbox/gemini-4-hydrogen');
  assert.equal(resolveHostedAgyModelKey('gemini-3.5-flash-lite'), 'agy-sandbox/gemini-3.5-flash-lite');
  assert.equal(resolveHostedAgyModelKey('gemini-3.5-flash-lite-preview'), 'agy-sandbox/gemini-3.5-flash-lite');
  assert.equal(resolveHostedAgyModelKey('gemini-4-neon'), 'agy-sandbox/gemini-4-neon');
  assert.equal(resolveHostedAgyModelKey('gemini-4-neon-high'), 'agy-sandbox/gemini-4-neon');
  assert.equal(resolveHostedAgyModelKey('gemini-4-carbon'), 'agy-sandbox/gemini-4-carbon');
  assert.equal(resolveHostedAgyModelKey('gemini-4-carbon-low'), 'agy-sandbox/gemini-4-carbon');
  assert.equal(resolveHostedAgyModelKey('gemini-4-helium'), 'agy-sandbox/gemini-helium');
  assert.equal(resolveHostedAgyModelKey('gemini-4-helium-high'), 'agy-sandbox/gemini-helium');
  assert.equal(resolveHostedAgyModelKey('gemini-helium'), 'agy-sandbox/gemini-helium');
  assert.equal(resolveHostedAgyModelKey('Gemini-Helium-High'), 'agy-sandbox/gemini-helium');

  for (const unknown of [undefined, null, '', '   ', 'claude-opus-4', 'gemini-4-helium2', 'agy-sandbox/gemini-4-neon']) {
    assert.equal(resolveHostedAgyModelKey(unknown), undefined);
  }
});

test('attaches hosted subagent modelKey on usage and error only for whitelisted models in hosted mode', async () => {
  for (const hostedModel of [true, false]) {
    const sessionId = 'd'.repeat(24);
    const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const subMapped = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const subUnknown = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const dir = mkdtempSync(join(tmpdir(), `agy-model-key-${hostedModel ? 'hosted' : 'local'}-`));
    const events = [], methods = [];
    const usageByFile = new Map([
      [`${root}.db`, [{ idx: 0, data: encodeGenMetadata({ requestId: 'main-req', cascadeId: root, rootCascadeId: root, model: 'gemini-4-neon' }) }]],
      [`${subMapped}.db`, [{ idx: 0, data: encodeGenMetadata({ requestId: 'sub-mapped-req', cascadeId: subMapped, rootCascadeId: root, model: 'gemini-4-hydrogen-tiered-high' }) }]],
      [`${subUnknown}.db`, [{ idx: 0, data: encodeGenMetadata({ requestId: 'sub-unknown-req', cascadeId: subUnknown, rootCascadeId: root, model: 'gemini-9-unknown' }) }]],
    ]);
    const summaries = new Map([
      [subMapped, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }],
      [subUnknown, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }],
    ]);
    let acp;
    const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
    const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
    const runner = createResidentRunner({
      sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, hostedModel,
      scanMs: 60_000, heartbeatMs: 60_000,
      uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
      sqlite: {
        readUsageTail: async () => -1,
        readUsagePage: async (path, after) => (usageByFile.get(basename(path)) ?? []).filter(row => row.idx > after),
        readTrajectoryMetadata: async path => {
          const name = basename(path);
          if (name === `${subMapped}.db`) return { rootId: root, role: 'Mapped', prompt: 'Mapped task' };
          if (name === `${subUnknown}.db`) return { rootId: root, role: 'Unknown', prompt: 'Unknown task' };
        },
        readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
      },
      spawnAgy() {
        acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
        createInterface({ input: acp.stdin }).on('line', line => {
          const rpc = JSON.parse(line);
          methods.push(rpc);
          if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
        });
        return acp;
      },
      logger: { info() {}, warn() {} },
    });
    try {
      const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-sandbox/gemini-4-neon', deliveries: [{ id: 'd1', text: 'Run' }] });
      await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
      const prompt = methods.find(rpc => rpc.method === 'session/prompt');
      update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-mapped', title: 'Run invoke_subagent', rawInput: { Role: 'Mapped', Prompt: 'Mapped task' } });
      update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-mapped', status: 'completed' });
      update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-unknown', title: 'Run invoke_subagent', rawInput: { Role: 'Unknown', Prompt: 'Unknown task' } });
      update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-unknown', status: 'completed' });
      await admitted;

      writeFileSync(join(dir, 'conversations', `${subMapped}.db`), '');
      writeFileSync(join(dir, 'conversations', `${subUnknown}.db`), '');
      await runner.scan();

      send({ id: prompt.id, error: { message: 'root prompt failed' } });
      await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));

      const mainUsage = events.find(e => e.type === 'usage' && !e.data.subagentToolCallId);
      const mainError = events.find(e => e.type === 'error' && !e.data.subagentToolCallId);
      const mappedUsage = events.find(e => e.type === 'usage' && e.data.subagentToolCallId === 'invoke-mapped');
      const mappedError = events.find(e => e.type === 'error' && e.data.subagentToolCallId === 'invoke-mapped');
      const unknownUsage = events.find(e => e.type === 'usage' && e.data.subagentToolCallId === 'invoke-unknown');
      const unknownError = events.find(e => e.type === 'error' && e.data.subagentToolCallId === 'invoke-unknown');

      assert.ok(mainUsage && mainError && mappedUsage && mappedError && unknownUsage && unknownError);
      assert.equal('modelKey' in mainUsage.data, false);
      assert.equal('modelKey' in mainError.data, false);
      assert.equal('modelKey' in unknownUsage.data, false);
      assert.equal('modelKey' in unknownError.data, false);
      if (hostedModel) {
        assert.equal(mappedUsage.data.modelKey, 'agy-sandbox/gemini-4-hydrogen');
        assert.equal(mappedError.data.modelKey, 'agy-sandbox/gemini-4-hydrogen');
      } else {
        assert.equal('modelKey' in mappedUsage.data, false);
        assert.equal('modelKey' in mappedError.data, false);
      }
    } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('clears subagent modelKey when a hosted subagent switches from a whitelisted model to an unknown model before failing', async () => {
  const sessionId = 'e'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-model-key-switch-'));
  const events = [], methods = [];
  const usageRows = [
    { idx: 0, data: encodeGenMetadata({ requestId: 'sub-mapped-req', cascadeId: sub, rootCascadeId: root, model: 'gemini-4-hydrogen-tiered-high' }) },
    { idx: 1, data: encodeGenMetadata({ requestId: 'sub-unknown-req', cascadeId: sub, rootCascadeId: root, model: 'gemini-9-unknown' }) },
  ];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, hostedModel: true,
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async (path, after) => basename(path) === `${sub}.db` ? usageRows.filter(row => row.idx > after) : [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Switcher', prompt: 'Switch task' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-sandbox/gemini-4-neon', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-switch', title: 'Run invoke_subagent', rawInput: { Role: 'Switcher', Prompt: 'Switch task' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-switch', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();

    send({ id: prompt.id, error: { message: 'root prompt failed' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));

    const subUsages = events.filter(e => e.type === 'usage' && e.data.subagentToolCallId === 'invoke-switch');
    const subError = events.find(e => e.type === 'error' && e.data.subagentToolCallId === 'invoke-switch');

    assert.equal(subUsages.length, 2);
    assert.equal(subUsages[0].data.requestId, 'sub-mapped-req');
    assert.equal(subUsages[0].data.modelKey, 'agy-sandbox/gemini-4-hydrogen');
    assert.equal(subUsages[1].data.requestId, 'sub-unknown-req');
    assert.equal('modelKey' in subUsages[1].data, false);
    assert.ok(subError);
    assert.equal('modelKey' in subError.data, false);
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('emits subagent heartbeat while root is idle and stops after child retires', async () => {
  const sessionId = 'd'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-sub-hb-idle-'));
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  const events = [], methods = [];
  const summaries = new Map([[sub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 30, heartbeatMs: 25,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Long task' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Long task' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed' });
    await admitted;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-1'));

    // Finish root turn so busy becomes false while child is still active.
    send({ id: prompt.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'idle' && e.data.turnId === 'turn1'));

    const afterIdleIdx = events.length;
    await waitFor(() => events.slice(afterIdleIdx).some(
      e => e.type === 'heartbeat' && e.data.turnId === 'turn1' && e.data.subagentToolCallId === 'invoke-1',
    ));
    // Root is idle, so no root heartbeat (without subagentToolCallId) should be emitted after idle.
    const postIdleHeartbeats = events.slice(afterIdleIdx).filter(e => e.type === 'heartbeat');
    assert.ok(postIdleHeartbeats.length >= 1);
    assert.ok(postIdleHeartbeats.every(e => e.data.turnId === 'turn1' && e.data.subagentToolCallId === 'invoke-1'));

    // Retire the child and verify no further subagent heartbeats are emitted.
    summaries.set(sub, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' });
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1'));
    const afterRetireIdx = events.length;
    await sleep(90);
    assert.deepEqual(
      events.slice(afterRetireIdx).filter(e => e.type === 'heartbeat'),
      [],
    );
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not emit subagent heartbeat for unlinked or settled children', async () => {
  const sessionId = 'e'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const unlinkedSub = '11111111-1111-4111-8111-111111111111';
  const linkedSub = '22222222-2222-4222-8222-222222222222';
  const dir = mkdtempSync(join(tmpdir(), 'agy-sub-hb-guard-'));
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  const events = [], methods = [];
  const summaries = new Map([
    [unlinkedSub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }],
    [linkedSub, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }],
  ]);
  let acp;
  const send = frame => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 25,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => {
        if (basename(path) === `${unlinkedSub}.db`) return { rootId: root, role: 'Unlinked', prompt: 'No invocation yet' };
        if (basename(path) === `${linkedSub}.db`) return { rootId: root, role: 'Linked', prompt: 'Cancel me' };
      },
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => summaries.has(id)).map(id => [id, summaries.get(id)])),
    },
    spawnAgy() {
      acp = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { queueMicrotask(() => this.emit('exit')); } });
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc);
        if (rpc.id && rpc.method !== 'session/prompt') send({ id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });
  try {
    const admitted = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', deliveries: [{ id: 'd1', text: 'Run' }] });
    await waitFor(() => methods.some(rpc => rpc.method === 'session/prompt'));
    const prompt = methods.find(rpc => rpc.method === 'session/prompt');
    update(root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } });
    await admitted;

    // 1) Unlinked child: discovered into children while root is busy, without any invoke_subagent link.
    writeFileSync(join(dir, 'conversations', `${unlinkedSub}.db`), '');
    await runner.scan();
    await waitFor(() => methods.some(rpc => rpc.method === 'session/load' && rpc.params.sessionId === unlinkedSub));
    const rootHbBefore = events.filter(e => e.type === 'heartbeat' && !e.data.subagentToolCallId).length;
    await waitFor(() => events.filter(e => e.type === 'heartbeat' && !e.data.subagentToolCallId).length >= rootHbBefore + 2);
    assert.deepEqual(
      events.filter(e => e.type === 'heartbeat' && e.data.subagentToolCallId),
      [],
      'unlinked child must not emit heartbeat',
    );

    // 2) Linked child that gets settled (cancelled) while DB still reports running (still in children map).
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-2', title: 'Run invoke_subagent', rawInput: { Role: 'Linked', Prompt: 'Cancel me' } });
    update(root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-2', status: 'completed' });
    writeFileSync(join(dir, 'conversations', `${linkedSub}.db`), '');
    await runner.scan();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-2'));
    await waitFor(() => events.some(e => e.type === 'heartbeat' && e.data.subagentToolCallId === 'invoke-2'));

    // Cancel turn: settles children immediately (sub.status = 'cancelled', emits turn_end) even while DB is still RUNNING.
    const cancelled = runner.accept({ type: 'cancel', sessionId, turnId: 'turn1' });
    send({ id: prompt.id, result: { stopReason: 'cancelled' } });
    await cancelled;
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-2'));

    const afterSettleIdx = events.length;
    await sleep(90);
    assert.deepEqual(
      events.slice(afterSettleIdx).filter(e => e.type === 'heartbeat' && e.data.subagentToolCallId),
      [],
      'settled child must not emit heartbeat',
    );
  } finally { await runner.close(); acp?.stdin.end(); acp?.stdout.end(); rmSync(dir, { recursive: true, force: true }); }
});

test('does not reactivate detached subagent during ACP rotation window or after restart when summaries stay RUNNING', async () => {
  const sessionId = '9'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-detached-reactivate-summaries-'));
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  const tokenPath = join(dir, 'antigravity-oauth-token');
  const writeToken = (accessToken, expiryMs) => writeFileSync(tokenPath, JSON.stringify({
    auth_method: 'consumer',
    token: { access_token: accessToken, token_type: 'Bearer', expiry: new Date(expiryMs).toISOString() },
  }));
  writeToken('old-token', Date.now() + 60_000);

  const events = [], calls = [], processes = [];
  let subSummary = { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' };
  let releaseResume;
  const resumeHeld = new Promise(resolve => { releaseResume = resolve; });
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (acp, sid, value) => send(acp, { method: 'session/update', params: { sessionId: sid, update: value } });

  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Inspect logs' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(ids.filter(id => id === sub).map(id => [id, subSummary])),
    },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill() { queueMicrotask(() => acp.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      const procIndex = processes.length;
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp, procIndex });
        if (rpc.method === 'session/resume' && procIndex === 2 && rpc.params.sessionId === root) {
          void resumeHeld.then(() => send(acp, { id: rpc.id, result: { sessionId: root } }));
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: root } : { sessionId: rpc.params.sessionId ?? root } });
        }
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });

  try {
    const first = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'd1', text: 'Start' }] });
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 1));
    const acp1 = processes[0];
    const prompt1 = calls.find(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 1);
    update(acp1, root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker', Prompt: 'Inspect logs' } });
    update(acp1, root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed', rawOutput: { conversationId: sub } });
    await first;

    writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
    await runner.scan();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-1'));

    // Trigger token rotation mid-turn while subagent is running and SQLite remains RUNNING.
    writeToken('fresh-token', Date.now() + 3_600_000);
    send(acp1, { id: prompt1.id, error: { code: -32603, message: 'Internal error', data: { details: expiredMessage } } });

    // Wait until process 2 has started and is paused in session/resume (restart window: !mainId).
    await waitFor(() => calls.some(rpc => rpc.method === 'session/resume' && rpc.procIndex === 2 && rpc.params.sessionId === root));
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId === 'invoke-1').length, 0);
    assert.equal(events.filter(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1').length, 1);
    assert.equal(events.find(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1')?.data.stopReason, 'cancelled');

    // Repeated scans during the restart window with stale RUNNING / notFullyIdle=1 must not create phantom agy-child-*.
    await runner.scan();
    subSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' };
    await runner.scan();
    await runner.scan();
    assert.deepEqual(events.filter(e => e.data.subagentToolCallId?.startsWith('agy-child-')), []);
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId).length, 0);

    // Release session/resume so process 2 becomes ready, while SQLite still holds stale RUNNING.
    subSummary = { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' };
    releaseResume();
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2));
    const acp2 = processes[1];
    const prompt2 = calls.find(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2);

    await runner.scan();
    await runner.scan();
    assert.deepEqual(events.filter(e => e.data.subagentToolCallId?.startsWith('agy-child-')), []);
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId).length, 0);
    assert.equal(calls.filter(rpc => rpc.procIndex === 2 && rpc.params?.sessionId === sub).length, 0);

    // Explicit send_message on the new process can still cold-resume the detached subagent via preExisting.
    update(acp2, root, { sessionUpdate: 'tool_call', toolCallId: 'sm-resume', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Continue' } });
    await waitFor(() => calls.some(rpc => rpc.procIndex === 2 && rpc.method === 'session/resume' && rpc.params.sessionId === sub));
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'sm-resume'));
    update(acp2, sub, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed after rotation' } });
    subSummary = { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' };
    await runner.scan();
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'sm-resume')?.data.stopReason, 'end_turn');
    assert.deepEqual(events.filter(e => e.data.subagentToolCallId?.startsWith('agy-child-')), []);

    send(acp2, { id: prompt2.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally {
    releaseResume?.();
    await runner.close();
    for (const proc of processes) { proc.stdin.end(); proc.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not reactivate detached or pre-crash settled subagents on readConversationStates path across ACP exit', async () => {
  const sessionId = '8'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const runningSub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const settledSub = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const dir = mkdtempSync(join(tmpdir(), 'agy-detached-reactivate-states-'));
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({
    auth_method: 'consumer',
    token: { access_token: 'valid-token', token_type: 'Bearer', expiry: new Date(Date.now() + 3_600_000).toISOString() },
  }));

  const events = [], calls = [], processes = [];
  const states = new Map([[runningSub, false], [settledSub, false]]);
  let releaseResume;
  const resumeHeld = new Promise(resolve => { releaseResume = resolve; });
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (acp, sid, value) => send(acp, { method: 'session/update', params: { sessionId: sid, update: value } });

  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readRootConversation: async path => (basename(path) === `${runningSub}.db` || basename(path) === `${settledSub}.db`) ? root : undefined,
      readConversationStates: async (_db, ids) => new Map(ids.filter(id => states.has(id)).map(id => [id, states.get(id)])),
    },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill() { queueMicrotask(() => acp.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      const procIndex = processes.length;
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp, procIndex });
        if (rpc.method === 'session/resume' && procIndex === 2 && rpc.params.sessionId === root) {
          void resumeHeld.then(() => send(acp, { id: rpc.id, result: { sessionId: root } }));
          return;
        }
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: root } : { sessionId: rpc.params.sessionId ?? root } });
        }
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });

  try {
    const first = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'd1', text: 'Start' }] });
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 1));
    const acp1 = processes[0];

    // settledSub completes cleanly before the crash.
    update(acp1, root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-settled', title: 'Run invoke_subagent' });
    update(acp1, root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-settled', status: 'completed', rawOutput: { conversationId: settledSub } });
    await first;
    writeFileSync(join(dir, 'conversations', `${settledSub}.db`), '');
    await runner.scan();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-settled'));
    states.set(settledSub, true);
    await runner.scan();
    assert.equal(events.findLast(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-settled')?.data.stopReason, 'end_turn');

    // runningSub is still running when ACP crashes; settledSub also flips to stale non-idle right before crash.
    update(acp1, root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-running', title: 'Run invoke_subagent' });
    update(acp1, root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-running', status: 'completed', rawOutput: { conversationId: runningSub } });
    writeFileSync(join(dir, 'conversations', `${runningSub}.db`), '');
    await runner.scan();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-running'));

    states.set(settledSub, false);
    states.set(runningSub, false);
    acp1.emit('exit', 1);

    // Wait for process 2 to pause in session/resume (restart window).
    await waitFor(() => calls.some(rpc => rpc.method === 'session/resume' && rpc.procIndex === 2 && rpc.params.sessionId === root));
    await runner.scan();
    await runner.scan();
    assert.deepEqual(events.filter(e => e.data.subagentToolCallId?.startsWith('agy-child-')), []);
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId).length, 1);

    // Release process 2 while SQLite still reports false (RUNNING) for both children.
    releaseResume();
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2));
    const acp2 = processes[1];
    const prompt2 = calls.find(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2);

    await runner.scan();
    await runner.scan();
    assert.deepEqual(events.filter(e => e.data.subagentToolCallId?.startsWith('agy-child-')), []);
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId).length, 1);
    assert.equal(calls.filter(rpc => rpc.procIndex === 2 && (rpc.params?.sessionId === runningSub || rpc.params?.sessionId === settledSub)).length, 0);

    send(acp2, { id: prompt2.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally {
    releaseResume?.();
    await runner.close();
    for (const proc of processes) { proc.stdin.end(); proc.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores stale cold-resume send_message check that resolves after ACP process exits and restarts', async () => {
  const sessionId = '7'.repeat(24);
  const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = mkdtempSync(join(tmpdir(), 'agy-stale-send-check-restart-'));
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  writeFileSync(join(dir, 'sessions', sessionId), root);
  writeFileSync(join(dir, 'conversations', `${sub}.db`), '');
  writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({
    auth_method: 'consumer',
    token: { access_token: 'valid-token', token_type: 'Bearer', expiry: new Date(Date.now() + 3_600_000).toISOString() },
  }));

  const events = [], calls = [], processes = [];
  let releaseTailCheck, tailStarted;
  const tailHeld = new Promise(resolve => { releaseTailCheck = resolve; });
  const tailStartedPromise = new Promise(resolve => { tailStarted = resolve; });
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (acp, sid, value) => send(acp, { method: 'session/update', params: { sessionId: sid, update: value } });

  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async path => {
        if (basename(path) === `${sub}.db`) {
          tailStarted();
          await tailHeld;
        }
        return -1;
      },
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => basename(path) === `${sub}.db` ? { rootId: root, role: 'Worker', prompt: 'Old task' } : undefined,
      readConversationSummaries: async (_db, ids) => new Map(
        ids.filter(id => id === sub).map(id => [id, { status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: '0', killed: '0' }]),
      ),
    },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill() { queueMicrotask(() => acp.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      const procIndex = processes.length;
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp, procIndex });
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: { sessionId: rpc.params.sessionId ?? root } });
        }
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });

  try {
    const first = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'd1', text: 'Start' }] });
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 1));
    const acp1 = processes[0];
    update(acp1, root, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } });
    await first;

    // Trigger preExisting cold-resume check on acp1 and hold it in readUsageTail.
    update(acp1, root, { sessionUpdate: 'tool_call', toolCallId: 'sm-stale', name: 'send_message', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: sub, Message: 'Wake' } });
    await tailStartedPromise;

    // acp1 crashes and acp2 starts and resumes the main conversation.
    acp1.emit('exit', 1);
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2));
    const acp2 = processes[1];
    const prompt2 = calls.find(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2);

    // Now release the stale async check from acp1; it must NOT repopulate settledChildren.
    releaseTailCheck();
    await sleep(10);
    await runner.scan();
    await runner.scan();

    assert.deepEqual(events.filter(e => e.data.subagentToolCallId?.startsWith('agy-child-')), []);
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId).length, 0);
    assert.equal(calls.filter(rpc => rpc.procIndex === 2 && rpc.params?.sessionId === sub).length, 0);

    send(acp2, { id: prompt2.id, result: { stopReason: 'end_turn' } });
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));
  } finally {
    releaseTailCheck?.();
    await runner.close();
    for (const proc of processes) { proc.stdin.end(); proc.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planned pre-dispatch token rotation settles lingering subagent as cancelled without error while unexpected ACP crash still emits error', async () => {
  const sessionId = 'c'.repeat(24);
  const root = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const sub1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const sub2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const dir = mkdtempSync(join(tmpdir(), 'agy-retiring-subagent-status-'));
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  const tokenPath = join(dir, 'antigravity-oauth-token');
  const writeToken = (accessToken, expiryMs) => writeFileSync(tokenPath, JSON.stringify({
    auth_method: 'consumer',
    token: { access_token: accessToken, token_type: 'Bearer', expiry: new Date(expiryMs).toISOString() },
  }));
  writeToken('token-1', Date.now() + 3_600_000);

  const events = [], calls = [], processes = [];
  const send = (acp, frame) => acp.stdout.write(JSON.stringify(frame) + '\n');
  const update = (acp, sid, value) => send(acp, { method: 'session/update', params: { sessionId: sid, update: value } });

  const runner = createResidentRunner({
    sessionId, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {},
    scanMs: 60_000, heartbeatMs: 60_000,
    uplink: { emit: (type, data) => events.push({ type, data: JSON.parse(JSON.stringify(data)) }) },
    sqlite: {
      readUsageTail: async () => -1,
      readUsagePage: async () => [],
      readTrajectoryMetadata: async path => {
        if (basename(path) === `${sub1}.db`) return { rootId: root, role: 'Worker1', prompt: 'Task 1' };
        if (basename(path) === `${sub2}.db`) return { rootId: root, role: 'Worker2', prompt: 'Task 2' };
      },
      readConversationSummaries: async (_db, ids) => new Map(
        ids.filter(id => id === sub1 || id === sub2).map(id => [id, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' }]),
      ),
    },
    spawnAgy() {
      const acp = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill() { queueMicrotask(() => acp.emit('exit', 0, 'SIGTERM')); },
      });
      processes.push(acp);
      const procIndex = processes.length;
      createInterface({ input: acp.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        calls.push({ ...rpc, acp, procIndex });
        if (rpc.method !== 'session/prompt' && rpc.id !== undefined) {
          send(acp, { id: rpc.id, result: rpc.method === 'session/new' ? { sessionId: root } : { sessionId: rpc.params.sessionId ?? root } });
        }
      });
      return acp;
    },
    logger: { info() {}, warn() {} },
  });

  try {
    // Turn 1 spawns sub1, finishes main turn, while sub1 stays lingering (notFullyIdle=1).
    const t1 = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn1', model: 'agy-model', deliveries: [{ id: 'd1', text: 'First' }] });
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 1));
    const acp1 = processes[0];
    const prompt1 = calls.find(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 1);
    update(acp1, root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'Run invoke_subagent', rawInput: { Role: 'Worker1', Prompt: 'Task 1' } });
    update(acp1, root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed', rawOutput: { conversationId: sub1 } });
    writeFileSync(join(dir, 'conversations', `${sub1}.db`), '');
    await runner.scan();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-1'));
    send(acp1, { id: prompt1.id, result: { stopReason: 'end_turn' } });
    await t1;
    await waitFor(() => events.some(e => e.type === 'turn_end' && !e.data.subagentToolCallId));

    // Disk token rotates before turn 2 -> planned stopChild('credential rotation') must settle sub1 as cancelled, NOT error.
    writeToken('token-2', Date.now() + 7_200_000);
    const t2 = runner.accept({ type: 'dispatch', sessionId, turnId: 'turn2', model: 'agy-model', deliveries: [{ id: 'd2', text: 'Second' }] });
    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 2));
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId === 'invoke-1').length, 0);
    assert.equal(events.find(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-1')?.data.stopReason, 'cancelled');

    // Turn 2 spawns sub2, then acp2 crashes unexpectedly (retiring=false) -> must still settle sub2 as error.
    const acp2 = processes[1];
    update(acp2, root, { sessionUpdate: 'tool_call', toolCallId: 'invoke-2', title: 'Run invoke_subagent', rawInput: { Role: 'Worker2', Prompt: 'Task 2' } });
    update(acp2, root, { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-2', status: 'completed', rawOutput: { conversationId: sub2 } });
    writeFileSync(join(dir, 'conversations', `${sub2}.db`), '');
    await runner.scan();
    await waitFor(() => events.some(e => e.type === 'turn_start' && e.data.subagentToolCallId === 'invoke-2'));

    acp2.emit('exit', 1);
    await waitFor(() => events.some(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-2'));
    assert.equal(events.filter(e => e.type === 'error' && e.data.subagentToolCallId === 'invoke-2' && e.data.message === 'AGY subtask failed').length, 1);
    assert.equal(events.find(e => e.type === 'turn_end' && e.data.subagentToolCallId === 'invoke-2')?.data.stopReason, 'error');

    await waitFor(() => calls.some(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 3));
    const acp3 = processes[2];
    const prompt3 = calls.find(rpc => rpc.method === 'session/prompt' && rpc.procIndex === 3);
    send(acp3, { id: prompt3.id, result: { stopReason: 'end_turn' } });
    await t2;
  } finally {
    await runner.close();
    for (const proc of processes) { proc.stdin.end(); proc.stdout.end(); }
    rmSync(dir, { recursive: true, force: true });
  }
});
