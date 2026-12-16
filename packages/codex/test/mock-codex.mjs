import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [subcommand, flag, config] = process.argv.slice(2);
if (subcommand === '--version') { console.log(process.env.MOCK_CODEX_VERSION ?? 'codex-cli 0.167.0'); process.exit(0); }
const log = data => appendFileSync(process.env.MOCK_CODEX_LOG, JSON.stringify(data) + '\n');
if (subcommand !== 'app-server' || flag !== '-c') throw new Error('Expected app-server configuration');
const info = /^mcp_servers\.nia=\{command=("(?:[^"\\]|\\.)*"),args=\[("(?:[^"\\]|\\.)*")\],env=\{(.+)\}\}$/.exec(config);
if (!info) throw new Error('Missing nia MCP server');
const environment = Object.fromEntries([...info[3].matchAll(/(NIA_BRIDGE_\w+)=("(?:[^"\\]|\\.)*")/g)].map(([, key, value]) => [key, JSON.parse(value)]));
log({ process: process.pid, cwd: process.cwd(), home: process.env.HOME, codexHome: process.env.CODEX_HOME, config, environment });
const threadId = `codex-${environment.NIA_BRIDGE_SESSION_ID}`;
const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const reply = (id, result = {}) => write({ id, result });
const notify = (method, params) => write({ method, params: { threadId, ...params } });
let nativeCount = 0;
const historical = { inputTokens: 20, cachedInputTokens: 8, outputTokens: 6, reasoningOutputTokens: 2 };
const latest = { inputTokens: 24, cachedInputTokens: 7, outputTokens: 8, reasoningOutputTokens: 2 };
const cumulative = Object.fromEntries(Object.entries(latest).map(([key, value]) => [key, value + historical[key]]));
const reportUsage = (last, total = last) => notify('thread/tokenUsage/updated', { turnId, tokenUsage: { last, total } });
async function spawnDescendant() {
  // Deliberately retain an app-server pipe and ignore SIGTERM to exercise escalation.
  const processChild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(processChild.stdout, 'data');
  log({ descendant: processChild.pid });
}
let turnId;
const childThread = `${threadId}-child`;
let childTurn = 'child-native';
const child = (method, params) => notify(method, { threadId: childThread, turnId: childTurn, ...params });
function displayTools(send) {
  const items = [
    [{ type: 'sleep', id: 'sleep', durationMs: 15_000 }, {}],
    [{ type: 'imageView', id: 'view', path: '/fixture.png' }, {}],
    [{ type: 'imageGeneration', id: 'generate', status: 'inProgress', revisedPrompt: 'A tree', result: '' },
      { status: 'completed', result: 'generated image result' }],
  ];
  for (const [item, final] of items) {
    send('item/started', { item });
    send('item/completed', { item: { ...item, ...final } });
  }
}
const complete = (status, extra = {}) => notify('turn/completed', { turn: { id: turnId, status, items: [], ...extra } });
const permissions = { network: { enabled: true } };
const methods = {
  cmd: 'item/commandExecution/requestApproval', patch: 'item/fileChange/requestApproval',
  exec: 'execCommandApproval', apply: 'applyPatchApproval', permissions: 'item/permissions/requestApproval',
};
let cardRun;
function approval(kind, id, overrides = {}) {
  const identifiers = kind === 'exec' || kind === 'apply' ? { conversationId: threadId, callId: id } : { threadId, turnId, itemId: id };
  write({ id, method: methods[kind], params: { ...identifiers, cwd: process.cwd(),
    ...(kind === 'cmd' && { command: 'pwd' }), ...(kind === 'permissions' && { permissions }), ...overrides } });
}
const elicit = (id, overrides = {}) => write({ id, method: 'mcpServer/elicitation/request', params: {
  threadId, turnId, serverName: 'nia', mode: 'form', message: 'Allow this MCP tool call?', _meta: null,
  requestedSchema: { type: 'object', properties: {} }, ...overrides,
} });

async function invokeMcp() {
  const child = spawn(JSON.parse(info[1]), [JSON.parse(info[2])], { env: { ...process.env, ...environment }, stdio: ['pipe', 'pipe', 'inherit'] });
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const frame = JSON.parse((await responses.next()).value);
    if (frame.id !== id || frame.error) throw new Error('Unexpected MCP reply');
    return frame.result;
  }
  try {
    await request('initialize', { protocolVersion: '2025-06-18' });
    const list = await request('tools/list');
    const search = await request('tools/call', { name: 'nia_search_tools', arguments: { query: 'history' } });
    const send = await request('tools/call', { name: 'send_message', arguments: { text: 'Hello from Codex' } });
    const deferred = await request('tools/call', { name: 'nia_call_tool', arguments: { name: 'read_history', arguments: { limit: 2 } } });
    log({ mcp: { list, search, send, deferred } });
  } finally { child.stdin.end(); }
}

for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params } = msg;
  if (method === 'initialize') reply(id, { userAgent: 'codex-fixture' });
  if (method === 'account/login/start') reply(id, { type: params.type });
  if (method === 'thread/start') {
    if (process.env.MOCK_SETUP_FAILURE === '1') write({ id, error: { code: 401, message: 'Not logged in' } });
    else if (process.env.MOCK_THREAD_MODEL_NOT_FOUND === '1') write({ id, error: { code: -32600, message: 'modelNotFound: unknown model', data: { codexErrorInfo: 'modelNotFound' } } });
    else if (process.env.MOCK_DELAY_THREAD !== '1') reply(id, { thread: { id: threadId }, model: 'fixture-model' });
  }
  if (method === 'thread/resume') {
    if (process.env.MOCK_THREAD_MODEL_NOT_FOUND === '1') write({ id, error: { code: -32600, message: 'modelNotFound: unknown model', data: { codexErrorInfo: 'modelNotFound' } } });
    else if (params.threadId !== threadId) write({ id, error: { code: -32600, message: 'no rollout found for thread' } });
    else {
      reply(id, { thread: { id: threadId }, model: 'fixture-model' });
      if (process.env.MOCK_RESUME_USAGE === '1') notify('thread/tokenUsage/updated', {
        turnId: 'historical-native', tokenUsage: { last: historical, total: historical },
      });
    }
  }
  if (method === 'turn/start') {
    const text = params.input[0].text;
    turnId = `native-${++nativeCount}`;
    if (text === 'auth') { write({ id, error: { code: 401, message: 'Unauthorized: token=fixture-sensitive' } }); continue; }
    if (text === 'model-not-found-rpc') { write({ id, error: { code: -32600, message: 'HTTP 403 Forbidden: modelNotFound', data: { codexErrorInfo: 'modelNotFound' } } }); continue; }
    if (text === 'exit') process.exit(3);
    if (text.startsWith('[System] Codex restarted') && process.env.MOCK_EXIT_ON_CONTINUE === '1') process.exit(3);
    notify('turn/started', { turn: { id: turnId, status: 'inProgress', items: [] } });
    reply(id, { turn: { id: turnId, status: 'inProgress', items: [] } });
    if (text.startsWith('[System] Codex restarted')) complete('completed');
    else if (text === 'resume usage') {
      reportUsage(historical);
      reportUsage(latest, cumulative);
      reportUsage(latest, cumulative);
      complete('completed');
    } else if (text === 'crash with usage') {
      reportUsage(historical);
      await spawnDescendant();
      process.exit(3);
    } else if (text === 'leave descendant') {
      await spawnDescendant();
    } else if (text === 'rate') {
      notify('error', { turnId, willRetry: false, error: { message: 'Provider rejected request', codexErrorInfo: 'rateLimitExceeded' } });
      complete('failed', { error: { message: 'Request failed' } });
    } else if (text === 'model-not-found-completed') {
      notify('error', { turnId, willRetry: false, error: { message: 'HTTP 403 Forbidden: model not found', codexErrorInfo: 'modelNotFound' } });
      complete('failed', { error: { message: 'HTTP 403 Forbidden: model not found', codexErrorInfo: 'modelNotFound' } });
    } else if (text === 'refresh-auth') {
      write({ id: `refresh-${nativeCount}`, method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'acct-1' } });
    } else if (text === 'hold') {
      // Stays active until steered or interrupted.
    } else if (text === 'v2-full') {
      notify('item/reasoning/summaryTextDelta', { turnId, itemId: 'r1', delta: 'Plan step' });
      notify('item/completed', { turnId, item: { id: 'r1', type: 'reasoning', summary: ['Plan step'] } });
      const cmd = { id: 'cmd-1', type: 'commandExecution', command: 'echo hi', status: 'inProgress' };
      notify('item/started', { turnId, item: cmd });
      notify('item/completed', { turnId, item: { ...cmd, status: 'completed', aggregatedOutput: 'hi\n' } });
      notify('item/agentMessage/delta', { turnId, itemId: 'm1', delta: 'First part' });
      reportUsage(latest, latest);
    } else if (text === 'finish' || text.startsWith('steer-')) complete('completed');
    else if (text === 'run tools') {
      notify('item/reasoning/summaryTextDelta', { turnId, itemId: 'r1', delta: 'Thinking summary' });
      notify('item/completed', { turnId, item: { id: 'r1', type: 'reasoning', content: ['private reasoning'], summary: ['Thinking summary'] } });
      const tool = { id: 'tool-1', type: 'mcpToolCall', server: 'nia', tool: 'send_message', arguments: { text: 'Hello from Codex' } };
      notify('item/started', { turnId, item: tool });
      await invokeMcp();
      notify('item/completed', { turnId, item: { ...tool, status: 'completed', result: { content: [{ type: 'text', text: 'sent' }] } } });
      for (const item of [
        { id: 'edit', type: 'fileChange', changes: [{ path: 'src/index.ts' }, { path: 'src/main.ts' }] },
        { id: 'wrapper', type: 'mcpToolCall', server: 'nia', tool: 'nia_call_tool', arguments: { name: 'read_history', arguments: '{"limit":2}' } },
      ]) notify('item/completed', { turnId, item });
      for (let i = 0; i < 2; i++) reportUsage(historical);
      notify('item/agentMessage/delta', { turnId: 'wrong-native-id', itemId: 'wrong', delta: 'stale transcript' });
      notify('item/agentMessage/delta', { turnId, itemId: 'txt', delta: 'Working' });
      notify('item/completed', { turnId, item: { id: 'txt', type: 'agentMessage', text: 'Working' } });
    } else if (text === 'mcp elicitation') {
      elicit('elicitation-third-party', { serverName: 'example' });
      elicit('elicitation-wrong-thread', { threadId: 'wrong-thread' });
      elicit('elicitation-wrong-turn', { turnId: 'wrong-turn' });
      elicit('elicitation-null', { turnId: null });
      elicit('elicitation-active');
    } else if (text.startsWith('subagent ')) {
      const scenario = text.slice('subagent '.length);
      if (scenario === 'v2') childTurn = turnId;
      const spawn = { type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'spawn-child', senderThreadId: threadId,
        prompt: 'Investigate the fixture', receiverThreadIds: [], status: 'inProgress' };
      if (scenario === 'v1') notify('item/started', { turnId, item: spawn });
      // The child's first messages may arrive before the parent links its thread.
      child('turn/started', { turn: { id: childTurn, status: 'inProgress', items: [] } });
      if (scenario === 'v2') child('item/started', { item: { type: 'userMessage', id: 'child-task',
        content: [{ type: 'text', text: 'Investigate the fixture and report the results.', text_elements: [] }] } });
      child('item/reasoning/summaryTextDelta', { itemId: 'child-reason', delta: 'Child reasoning' });
      notify('item/agentMessage/delta', { threadId: 'unrelated-thread', turnId: 'unrelated-turn', itemId: 'other', delta: 'Never forward' });
      const activity = { type: 'subAgentActivity', id: 'spawn-child', kind: 'started', agentThreadId: childThread, agentPath: '/root/checker', model: 'child-model' };
      const link = scenario === 'v1'
        ? { ...spawn, receiverThreadIds: [childThread], model: 'child-model', status: 'completed' }
        : activity;
      if (scenario !== 'v1') notify('item/started', { turnId, item: link });
      notify('item/completed', { turnId, item: link });
      const command = { type: 'commandExecution', id: 'child-tool', command: 'pwd', status: 'inProgress' };
      child('item/started', { item: command });
      if (scenario === 'v1' || scenario === 'v2') reportUsage(latest);
      if (scenario === 'root-failure') { complete('failed', { error: { message: 'Fixture root failed' } }); continue; }
      if (scenario === 'display') displayTools((method, params) => notify(method, { turnId, ...params }));
      complete('completed');
      if (scenario === 'cancel' || scenario === 'close') continue;
      if (scenario === 'display') {
        displayTools(child);
        continue;
      }
      await delay(120);
      if (scenario === 'failure') {
        child('turn/completed', { turn: { id: childTurn, status: 'failed', items: [], error: { message: 'Fixture child failed' } } });
      } else {
        child('item/completed', { item: { ...command, status: 'completed', aggregatedOutput: '/fixture' } });
        if (scenario === 'v2') notify('item/completed', { turnId, item: { ...activity, id: 'child-completion-marker', kind: 'completed' } });
        child('item/agentMessage/delta', { itemId: 'child-answer', delta: 'Child report' });
        const counts = { inputTokens: 24, cachedInputTokens: 7, outputTokens: 8, reasoningOutputTokens: 2 };
        for (let i = 0; i < 2; i++) child('thread/tokenUsage/updated', { tokenUsage: { last: counts, total: counts } });
        child('turn/completed', { turn: { id: childTurn, status: 'completed', items: [{ type: 'agentMessage', id: 'child-answer', text: 'Child report' }] } });
      }
    } else if (text === 'finish child') {
      child('item/completed', { item: { type: 'commandExecution', id: 'child-tool', command: 'pwd', status: 'completed', aggregatedOutput: '/fixture' } });
      child('turn/completed', { turn: { id: childTurn, status: 'completed', items: [] } });
      complete('completed');
    } else if (text.startsWith('cards ')) {
      const [, tag, scope] = text.split(' ');
      const fromChild = scope === 'child';
      const kinds = fromChild ? ['permissions'] : Object.keys(methods);
      cardRun = { ids: new Set(kinds.map(kind => `${tag}-${kind}`)), fromChild };
      if (fromChild) {
        child('turn/started', { turn: { id: childTurn, status: 'inProgress' } });
        notify('item/completed', { turnId, item: { type: 'subAgentActivity', id: 'spawn-child', kind: 'started', agentThreadId: childThread } });
        complete('completed');
        approval('cmd', `${tag}-root-ended`);
        approval('cmd', `${tag}-wrong-turn`, { threadId: childThread, turnId: 'old-child-turn' });
        approval('cmd', `${tag}-wrong-thread`, { threadId: 'foreign-thread', turnId: childTurn });
        elicit(`${tag}-child-nia`, { threadId: childThread, turnId: childTurn });
        elicit(`${tag}-child-foreign`, { threadId: childThread, turnId: childTurn, serverName: 'other' });
        child('item/agentMessage/delta', { itemId: 'child-after-idle', delta: 'Detached transcript' });
        child('item/completed', { item: { id: 'child-sleep', type: 'sleep', durationMs: 10 } });
        child('thread/tokenUsage/updated', { tokenUsage: { last: latest, total: latest } });
      }
      for (const kind of kinds) approval(kind, `${tag}-${kind}`, {
        ...(fromChild && { threadId: childThread, turnId: childTurn }),
        ...(tag === 'oversized' && kind === 'cmd' && { command: `echo ${'x'.repeat(21_000)}` }),
      });
    } else if (text === 'approval') {
      approval('cmd', 'cmd');
      approval('patch', 'patch');
      approval('cmd', 'stale', { turnId: 'stale-native-turn' });
      approval('exec', 'legacy');
      approval('apply', 'legacy-patch');
      approval('permissions', 'permissions');
    }
  }
  if (cardRun && msg.result && cardRun.ids.delete(id) && cardRun.ids.size === 0) {
    if (cardRun.fromChild) child('turn/completed', { turn: { id: childTurn, status: 'completed', items: [] } });
    else complete('completed');
    cardRun = undefined;
  }
  if (id === 'child-child-nia' && msg.result?.action === 'accept') await invokeMcp();
  if (id === 'elicitation-active' && msg.result?.action === 'accept') {
    await invokeMcp();
    complete('completed');
    elicit('elicitation-inactive', { turnId: null });
  }
  if (typeof id === 'string' && id.startsWith('refresh-')) {
    if (msg.error) {
      notify('error', { turnId, willRetry: false, error: { message: 'Unauthorized', codexErrorInfo: 'unauthorized' } });
      complete('failed', { error: { message: 'Unauthorized', codexErrorInfo: 'unauthorized' } });
    } else {
      complete('completed');
    }
  }
  if (method === 'turn/steer') {
    if (params.expectedTurnId !== turnId) throw new Error('Steer did not target active turn');
    const steerText = params.input[0].text;
    if (steerText === 'steer-race-completed-first') {
      complete('completed');
      write({ id, error: { code: -32600, message: 'No active turn' } });
    } else if (steerText === 'steer-race-error-first') {
      write({ id, error: { code: -32600, message: 'expectedTurnId mismatch: turn already completed' } });
      setTimeout(() => complete('completed'), 25);
    } else if (steerText === 'steer-non-steerable') {
      write({ id, error: { code: -32600, message: 'Active turn is not steerable', data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } } } });
      setTimeout(() => complete('completed'), 30);
    } else if (steerText === 'steer-invalid-active') {
      write({ id, error: { code: -32602, message: 'Invalid steer payload' } });
    } else if (steerText === 'steer-same-chunk-reply-first') {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id, result: { turnId } }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } }) + '\n',
      );
    } else if (steerText === 'steer-same-chunk-complete-first') {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', id, result: { turnId } }) + '\n',
      );
    } else if (steerText === 'steer-v2-finish') {
      reply(id, { turnId });
      notify('item/agentMessage/delta', { turnId, itemId: 'm2', delta: 'Steered follow-up' });
      complete('completed');
    } else {
      if (steerText === 'steer and finish') complete('completed');
      reply(id, { turnId });
    }
  }
  if (method === 'turn/interrupt') {
    if (params.threadId === childThread && params.turnId === childTurn) {
      reply(id);
      child('turn/completed', { turn: { id: childTurn, status: 'interrupted', items: [] } });
    } else {
      if (params.threadId !== threadId || params.turnId !== turnId) throw new Error('Interrupt did not target active turn');
      reply(id);
      complete('interrupted');
    }
  }
}
