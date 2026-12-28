import { randomUUID } from 'node:crypto';
import { session } from '../../core/test/helpers.mjs';

export const nativeId = '00000000-0000-4000-8000-000000000001';
export const usage = { input_tokens: 8, cache_creation_input_tokens: 2, cache_read_input_tokens: 5, output_tokens: 10,
  output_tokens_details: { thinking_tokens: 3 } };
export const block = (type, value) => ({ type, [type]: value });
export const tool = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
export const assistant = (id, content, parent_tool_use_id = null) => ({ type: 'assistant', uuid: randomUUID(), parent_tool_use_id,
  session_id: nativeId, message: { id, model: 'claude-test', usage, content } });
export const partial = (event, parent_tool_use_id = null) => ({ type: 'stream_event', uuid: randomUUID(), parent_tool_use_id,
  session_id: nativeId, event });
export const init = (session_id = nativeId) => ({ type: 'system', subtype: 'init', session_id });
export const result = (uuid, extra = {}) => ({ type: 'result', subtype: 'success', session_id: nativeId, stop_reason: 'end_turn',
  usage, user_message_uuids: uuid ? [uuid] : undefined, ...extra });
export const nativeIdle = () => ({ type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: nativeId });
export const settled = (uuid, extra) => [result(uuid, extra), nativeIdle()];
export const dispatch = (turnId, id = turnId) => ({ type: 'dispatch', sessionId: session, turnId,
  deliveries: [{ text: id, id, messageId: `m-${id}` }] });
export function mockQuery(t) {
  const attempts = [];
  return { attempts, queryFn({ prompt, options }) {
    let wake, closed = false;
    const frames = [], prompts = [];
    const capture = (async () => { try { for await (const message of prompt) prompts.push(message); } catch { /* Abort destroys the input. */ } })();
    const attempt = { options, prompts, frames, push(...items) { frames.push(...items); wake?.(); },
      get closed() { return closed; } };
    attempts.push(attempt);
    t.after(() => capture);
    return { close() { closed = true; wake?.(); }, async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (frames.length) { const item = frames.shift(); if (item instanceof Error) throw item; yield item; }
        else await new Promise(resolve => { wake = resolve; });
      }
    } };
  } };
}
