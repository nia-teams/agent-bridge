#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const flags = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  flags.set(process.argv[i], process.argv[i + 1]);
}
assert.equal(flags.get('--mode'), 'rpc');

const logPath = process.env.MOCK_PI_LOG || join(process.cwd(), 'mock-pi.jsonl');
const log = (type, data = {}) => appendFile(logPath, `${JSON.stringify({ type, ...data })}\n`);

const resume = flags.get('--session');
const sessionFile = resume ?? join(flags.get('--session-dir'), `${randomUUID()}.jsonl`);
const promptPath = flags.get('--append-system-prompt');

await log('start', {
  pid: process.pid,
  cwd: process.cwd(),
  flags: Object.fromEntries(flags),
  sessionFile,
  systemPrompt: promptPath ? await readFile(promptPath, 'utf8') : undefined,
  env: {
    socket: process.env.NIA_BRIDGE_MCP_SOCKET,
    sessionId: process.env.NIA_BRIDGE_SESSION_ID,
    serverUrl: process.env.NIA_BRIDGE_SERVER_URL,
    tokenFile: process.env.NIA_BRIDGE_TOKEN_FILE,
  },
});

if (resume && (await readFile(resume, 'utf8')) === 'unloadable') {
  console.error(`Session file is not a valid pi session: ${resume}`);
  process.exit(1);
}

const tools = new Map();
const { default: extension } = await import(pathToFileURL(flags.get('-e')).href);
await extension({
  registerTool: definition => tools.set(definition.name, definition),
});

const emit = record => process.stdout.write(`${JSON.stringify(record)}\n`);
const reply = ({ id, type }, data, error) =>
  emit({ type: 'response', id, command: type, success: !error, data, error });
const settle = (aborted = false) => emit({ type: 'agent_settled', aborted });

let streaming = false;
let compacting = false;
let queued = 0;
let behavior = '';
let turns = 0;
const dialogs = new Set();

const agentStart = () => {
  streaming = true;
  emit({ type: 'agent_start' });
};
const agentEnd = (stillStreaming = false) => {
  streaming = stillStreaming;
  emit({ type: 'agent_end', messages: [] });
};

async function receive(request) {
  const { type, message } = request;
  if (type === 'get_state') {
    reply(request, {
      sessionFile,
      isStreaming: streaming,
      isCompacting: compacting,
      pendingMessageCount: queued,
      model: { id: flags.get('--model') || 'mock-pi-model' },
    });
    return;
  }

  if (type === 'abort') {
    await log('abort', { id: request.id });
    if (behavior === 'hang') return;
    streaming = false;
    settle(true);
    reply(request);
    return;
  }

  if (type === 'extension_ui_response') {
    assert.equal(request.cancelled, true);
    assert.ok(dialogs.delete(request.id));
    await log('dialog', { id: request.id });
    if (dialogs.size === 0) {
      agentEnd();
      settle();
    }
    return;
  }

  if (type === 'steer') {
    await log('steer', { message, sessionFile });
    if (behavior === 'steer race') {
      streaming = false;
      reply(request, undefined, 'cannot steer: agent is not streaming');
      agentEnd();
      settle();
      return;
    }
    reply(request, { disposition: 'queued' });
    emit({ type: 'message_start', message: { role: 'assistant' } });
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: `steered:${message}` },
    });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        model: flags.get('--model') || 'mock-pi-model',
        stopReason: 'stop',
        content: [{ type: 'text', text: `steered:${message}` }],
      },
    });
    agentEnd();
    settle();
    return;
  }

  assert.equal(type, 'prompt');
  turns++;
  behavior = message;
  await log('prompt', { message, sessionFile, turns });
  if (!resume) await writeFile(sessionFile, 'mock session');

  if (message === 'handled') {
    reply(request, { disposition: 'handled' });
    return;
  }

  if (message === 'fail') {
    reply(request, undefined, 'mock prompt rejected');
    return;
  }

  if (message === 'exit') {
    reply(request, { disposition: 'started' });
    agentStart();
    await delay(20);
    process.exit(3);
  }

  if (message === 'hold' || message === 'hang' || message === 'steer race') {
    reply(request, { disposition: 'started' });
    agentStart();
    emit({
      type: 'tool_execution_start',
      toolCallId: 'hold-tool',
      toolName: 'read',
      args: { path: '/tmp/pending.md' },
    });
    return;
  }

  if (message === 'dialogs') {
    reply(request, { disposition: 'started' });
    agentStart();
    for (const method of ['select', 'confirm', 'input', 'editor', 'notify']) {
      const id = randomUUID();
      if (method !== 'notify') dialogs.add(id);
      emit({ type: 'extension_ui_request', id, method });
    }
    return;
  }

  if (message === 'overflow recover' && resume) {
    reply(request);
    agentStart();
    emit({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: 'context_length_exceeded' },
    });
    agentEnd();
    emit({
      type: 'compaction_end',
      reason: 'overflow',
      willRetry: false,
      aborted: false,
      errorMessage:
        'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.',
    });
    return;
  }

  if (message === 'legacy turn') {
    reply(request); // No data -> legacy Pi 0.74.2 path
    agentStart();
    emit({ type: 'message_start', message: { role: 'assistant' } });
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Legacy reply' },
    });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        model: flags.get('--model') || 'mock-pi-model',
        stopReason: 'stop',
        usage: { input: 50, output: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 65 },
        content: [{ type: 'text', text: 'Legacy reply' }],
      },
    });
    agentEnd();
    return;
  }

  if (message === 'auth error') {
    reply(request, { disposition: 'started' });
    agentStart();
    emit({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: '401 Unauthorized: invalid_api_key' },
    });
    agentEnd();
    settle();
    return;
  }

  reply(request, { disposition: 'started' });
  agentStart();

  if (message === 'stream all') {
    emit({ type: 'message_start', message: { role: 'assistant' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Let me ' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'think.' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end' } });
    emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 1,
        partial: { content: [null, { type: 'toolCall', id: 'tc-bash', name: 'bash' }] },
      },
    });
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{"command":"echo hi"}' },
    });
    emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: { id: 'tc-bash', name: 'bash', arguments: { command: 'echo hi' } },
      },
    });
    emit({ type: 'tool_execution_start', toolCallId: 'tc-bash', toolName: 'bash', args: { command: 'echo hi' } });
    emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-bash',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi\n' }] },
      isError: false,
    });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Done ' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'streaming!' } });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        model: flags.get('--model') || 'claude-sonnet-4-5',
        stopReason: 'stop',
        usage: { input: 100, output: 25, cacheRead: 40, cacheWrite: 10, totalTokens: 175 },
        content: [{ type: 'text', text: 'Done streaming!' }],
      },
    });
    emit({
      type: 'compaction_end',
      reason: 'threshold',
      willRetry: false,
      aborted: false,
      result: { summary: 'Compacted earlier turns', tokensBefore: 150000 },
    });
    agentEnd();
    settle();
    return;
  }

  if (message === 'use tools') {
    // 1. Eager tool: send_message
    const sendTool = tools.get('send_message');
    assert.ok(sendTool, 'expected eager send_message tool');
    emit({ type: 'tool_execution_start', toolCallId: 'tc-send', toolName: 'send_message', args: { content: 'Hello from Pi' } });
    const sendRes = await sendTool.execute('tc-send', { content: 'Hello from Pi' }, new AbortController().signal);
    emit({ type: 'tool_execution_end', toolCallId: 'tc-send', toolName: 'send_message', result: sendRes, isError: false });

    // 2. Search deferred tools via nia_search_tools
    const searchTool = tools.get('nia_search_tools');
    assert.ok(searchTool, 'expected nia_search_tools');
    const searchRes = await searchTool.execute('tc-search', { query: 'history' }, new AbortController().signal);
    const matched = JSON.parse(searchRes.content[0].text);
    assert.ok(Array.isArray(matched) && matched.some(t => t.name === 'read_history'), 'expected deferred read_history in search');

    // 3. Call deferred tool via nia_call_tool
    const callTool = tools.get('nia_call_tool');
    assert.ok(callTool, 'expected nia_call_tool');
    emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-call',
      toolName: 'nia_call_tool',
      args: { name: 'read_history', arguments: { limit: 3 } },
    });
    const callRes = await callTool.execute(
      'tc-call',
      { name: 'read_history', arguments: { limit: 3 } },
      new AbortController().signal,
    );
    emit({ type: 'tool_execution_end', toolCallId: 'tc-call', toolName: 'nia_call_tool', result: callRes, isError: false });

    emit({ type: 'message_start', message: { role: 'assistant' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Tools done' } });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        model: flags.get('--model') || 'mock-pi-model',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Tools done' }],
      },
    });
    agentEnd();
    settle();
    return;
  }

  if (message === 'tool error and image') {
    const sendTool = tools.get('send_message');
    assert.ok(sendTool);
    let caught;
    try {
      await sendTool.execute('tc-err', { content: 'trigger-error' }, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error && caught.message.includes('tool boom'), 'expected tool error');

    const imgRes = await sendTool.execute('tc-img', { content: 'return-image' }, new AbortController().signal);
    assert.equal(imgRes.content[0].type, 'text');
    assert.equal(imgRes.content[1].type, 'image');
    assert.equal(imgRes.content[1].mimeType, 'image/png');
    await log('image_result', { blocks: imgRes.content });

    agentEnd();
    settle();
    return;
  }

  // Default simple echo
  emit({ type: 'message_start', message: { role: 'assistant' } });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: `echo:${message}` } });
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: flags.get('--model') || 'mock-pi-model',
      stopReason: 'stop',
      content: [{ type: 'text', text: `echo:${message}` }],
    },
  });
  agentEnd();
  settle();
}

let pending = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  const lines = (pending + chunk).split('\n');
  pending = lines.pop();
  for (const line of lines) {
    if (line) await receive(JSON.parse(line));
  }
}
