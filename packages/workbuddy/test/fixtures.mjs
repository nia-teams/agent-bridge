import { randomUUID } from 'node:crypto';
import { session } from '../../core/test/helpers.mjs';

export const nativeId = '00000000-0000-4000-8000-000000000001';
export const usage = {
  input_tokens: 8,
  cache_creation_input_tokens: 2,
  cache_read_input_tokens: 5,
  output_tokens: 10,
  output_tokens_details: { thinking_tokens: 3 },
};
export const block = (type, value) => ({ type, [type]: value });
export const tool = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
export const assistant = (id, content, parent_tool_use_id = null) => ({
  type: 'assistant',
  uuid: randomUUID(),
  parent_tool_use_id,
  session_id: nativeId,
  message: { id, type: 'message', role: 'assistant', model: 'glm-5.3', usage, content, stop_reason: 'end_turn', stop_sequence: null },
});
export const partial = (event, parent_tool_use_id = null) => ({
  type: 'stream_event',
  uuid: randomUUID(),
  parent_tool_use_id,
  session_id: nativeId,
  event,
});
export const init = (session_id = nativeId) => ({
  type: 'system',
  subtype: 'init',
  uuid: randomUUID(),
  session_id,
  tools: [],
  model: 'glm-5.3',
  permissionMode: 'bypassPermissions',
});
export const result = (requestId, extra = {}) => ({
  type: 'result',
  subtype: 'success',
  uuid: randomUUID(),
  session_id: nativeId,
  duration_ms: 10,
  duration_api_ms: 5,
  is_error: false,
  num_turns: 1,
  result: 'ok',
  total_cost_usd: 0,
  usage,
  permission_denials: [],
  ...(requestId ? { _requestId: requestId } : {}),
  ...extra,
});
export const dispatch = (turnId, id = turnId) => ({
  type: 'dispatch',
  sessionId: session,
  turnId,
  deliveries: [{ text: id, id, messageId: `m-${id}` }],
});

export function mockSessions() {
  const attempts = [];

  function makeSession(resume, options) {
    let wake;
    let closed = false;
    const queue = [];
    const prompts = [];
    const steers = [];
    let steerHandler = async () => ({ steered: true });

    const transport = {
      get closed() { return closed; },
      process: null,
      options: {},
      start() {},
      sendUserMessage(message) {
        if (closed) throw new Error('WorkBuddy transport is closed');
        prompts.push(message);
      },
      async sendControlRequest(request) {
        steers.push(request);
        return steerHandler(request);
      },
    };

    const attempt = {
      resume,
      options,
      prompts,
      steers,
      transport,
      get closed() { return closed; },
      emitStderr(text) {
        transport.options.stderr?.(text);
      },
      onSteer(fn) {
        steerHandler = fn;
      },
      push(...items) {
        queue.push(...items);
        const w = wake;
        wake = undefined;
        w?.();
      },
      eof() {
        queue.push(Symbol.for('eof'));
        const w = wake;
        wake = undefined;
        w?.();
      },
    };
    attempts.push(attempt);

    const sdkSession = {
      sessionId: resume ?? nativeId,
      _transport: transport,
      async send(message) {
        transport.sendUserMessage(message);
      },
      async *stream() {
        while (!closed) {
          if (queue.length) {
            const item = queue.shift();
            if (item === Symbol.for('eof')) return;
            if (item instanceof Error) throw item;
            yield item;
            if (item?.type === 'result') return;
          } else {
            await new Promise(resolve => { wake = resolve; });
          }
        }
      },
      close() {
        closed = true;
        const w = wake;
        wake = undefined;
        w?.();
      },
    };
    return sdkSession;
  }

  return {
    attempts,
    createSessionFn(options) {
      return makeSession(undefined, options);
    },
    resumeSessionFn(resume, options) {
      return makeSession(resume, options);
    },
  };
}
