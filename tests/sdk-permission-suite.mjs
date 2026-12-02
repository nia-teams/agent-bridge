import { contract } from '../packages/core/tests/helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

export function sdkPermissionSuite(runtime, runnerUrl, sdk, factory, binKey, assertOptions = () => {}, runnerOptions = {}) {
  test(`${runtime}: scoped Nia tools use canUseTool without shadowing or bypassing other approvals`, async () => {
    const require = createRequire(import.meta.url);
    let captured; let listed; let called; let deferredListed; let deferredResult;
    const definitions = [...contract.tools, { name: 'future_tool', description: 'Server-added deferred tool', inputSchema: { type: 'object', properties: { value: { enum: ['one', 'two'] } } }, deferLoading: true }];
    const permissions = [], activity = [];
    const signal = new AbortController().signal;
    const input = { content: 'hello' };
    const key = `sdkMock_${runtime.replace(/\W/g, '')}`;
    globalThis[key] = {
      unstable_v2_createSession(options) {
        const transport = { options: {}, start() {}, sendUserMessage() {}, sendControlRequest() {}, closed: false };
        const mock = globalThis[key];
        let read = false;
        return { _transport: transport, async send() {}, close() { transport.closed = true; }, async *stream() {
          if (read) return;
          read = true;
          yield* mock.query({ options });
        } };
      },
      unstable_v2_resumeSession() { throw new Error('Unexpected resume in permission test'); },
      query(input) {
        captured = input.options;
        return { async *[Symbol.asyncIterator]() {
          const user = runtime === 'Claude' ? (await input.prompt[Symbol.asyncIterator]().next()).value : undefined;
          const client = new Client({ name: 'test', version: '1.0.0' });
          const [a, b] = InMemoryTransport.createLinkedPair();
          await captured.mcpServers.nia.instance.connect(b); await client.connect(a);
          listed = (await client.listTools()).tools; called = await client.callTool({ name: 'chat_history', arguments: { limit: 1 } });
          await client.close();
          if (runtime === 'WorkBuddy') {
            const config = captured.mcpServers.nia_deferred;
            assert.equal(config.type, 'http');
            const external = new Client({ name: 'test', version: '1' });
            try { await external.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })); deferredListed = (await external.listTools()).tools; deferredResult = await external.callTool({ name: 'future_tool', arguments: { value: 'one' } }); } finally { await external.close(); }
          }
          const value = { content: 'hello' };
          if (captured.permissionMode === 'default') {
            assert.equal(captured.allowedTools, undefined);
            for (const name of ['mcp__nia__send_message', 'mcp__nia__chat_history', 'mcp__nia__future_tool', ...(runtime === 'WorkBuddy' ? ['mcp__nia_deferred__future_tool'] : [])]) {
              assert.deepEqual(await captured.canUseTool(name, value, { signal }), { behavior: 'allow', updatedInput: value });
            }
            assert.equal(permissions.length, 0);
            for (const name of ['Bash', 'AskUserQuestion', 'mcp__other__chat_history']) {
              assert.deepEqual(await captured.canUseTool(name, value, { signal }), { behavior: 'deny', message: 'Needs approval' });
            }
          } else {
            assert.deepEqual(await captured.canUseTool('Bash', value, { signal }), { behavior: 'allow', updatedInput: value });
            assert.deepEqual(await captured.canUseTool('AskUserQuestion', value, { signal }), { behavior: 'deny', message: 'Needs an answer' });
          }
          if (captured.permissionMode === 'default') {
            yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/example.ts' } }] } };
            yield { type: 'tool_progress', tool_name: 'Read', tool_use_id: 'read-1' };
            yield { type: 'tool_progress', tool_name: 'Read', tool_use_id: 'read-2' };
            yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'pwd', description: 'Check the working directory.' } }] } };
            yield { type: 'tool_progress', tool_name: 'Bash', tool_use_id: 'bash-1' };
            yield { type: 'tool_progress', tool_name: 'Bash', tool_use_id: 'bash-2' };
            yield { type: 'tool_progress', tool_name: 'ThirdPartyTool', tool_use_id: 'third-1' };
          }
          yield { type: 'result', subtype: 'success', result: 'done', user_message_uuid: user?.uuid }; }, close() {} };
      },
    };
    const source = (await readFile(runnerUrl, 'utf8'))
      .replace(new RegExp(`import \\{([^}]+)\\} from '${sdk}';`), `const {$1} = globalThis[${JSON.stringify(key)}];`)
      .replace("'zod'", JSON.stringify(pathToFileURL(require.resolve('zod')).href))
      .replace("'@nia-teams/agent-bridge-core'", JSON.stringify(new URL('../packages/core/dist/index.js', import.meta.url).href));
    try {
      const runner = (await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`))[factory];
      await runner({ ...runnerOptions, fullAuto: false, cwd: process.cwd(), [binKey]: fileURLToPath(new URL('./fixtures/mock-sdk-cli.mjs', import.meta.url)) })({
        ...contract, tools: definitions, deliveryId: 'test', prompt: 'hello', signal: new AbortController().signal, session: async () => {},
        callTool: async name => ({ content: name === 'future_tool' ? '{"future":true}' : '{"history":[]}', ...(name === 'future_tool' ? { isError: true } : {}) }),
        activity: async (state, label) => activity.push([state, label]),
        permission: async (...args) => { permissions.push(args); return { behavior: 'deny', message: 'Needs approval' }; },
      });
      assert.deepEqual(activity, ['Reading file · example.ts…', 'Reading file · example.ts…', 'Reading file…', 'Check the working directory…', 'Check the working directory…', 'Running command…', 'Working…'].map(label => ['executing', label]));
      assertOptions(captured);
      assert.equal(captured.permissionMode, 'default');
      if (runtime !== 'WorkBuddy') assert.equal(captured.allowDangerouslySkipPermissions, false);
      assert.equal(captured.systemPrompt.append, contract.systemPrompt);
      assert.deepEqual(listed.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), (runtime === 'Claude' ? definitions : definitions.filter(t => !t.deferLoading)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
      assert.equal(called.content[0].text, '{"history":[]}');
      for (const tool of listed) assert.equal(tool._meta?.['anthropic/alwaysLoad'], runtime === 'Claude' && tool.name !== 'future_tool' ? true : undefined);
      if (runtime === 'WorkBuddy') {
        assert.deepEqual(deferredListed.map(t => t.name), ['future_tool']);
        assert.deepEqual(deferredListed[0].inputSchema, definitions.at(-1).inputSchema);
        assert.equal(deferredListed[0].deferLoading, undefined);
        assert.deepEqual(deferredResult, { content: [{ type: 'text', text: '{"future":true}' }], isError: true });
        await assert.rejects(fetch(captured.mcpServers.nia_deferred.url));
      }
      assert.equal(permissions.length, 3);
      assert.equal(permissions[0][2], signal);

      await runner({ ...runnerOptions, cwd: process.cwd(), [binKey]: fileURLToPath(new URL('./fixtures/mock-sdk-cli.mjs', import.meta.url)) })({
        ...contract, tools: definitions, deliveryId: 'test-auto', prompt: 'hello', signal, session: async () => {},
        callTool: async () => ({ content: '{}' }),
        permission: async name => {
          assert.equal(name, 'AskUserQuestion');
          return { behavior: 'deny', message: 'Needs an answer' };
        },
      });
      assert.equal(captured.permissionMode, 'bypassPermissions');
      if (runtime !== 'WorkBuddy') assert.equal(captured.allowDangerouslySkipPermissions, true);
      if (runtime === 'Claude') assert.deepEqual(await captured.canUseTool('mcp__nia__send_message', input, { signal }), { behavior: 'deny', message: 'No active Claude Code turn' });
    } finally { delete globalThis[key]; }
  });
}
