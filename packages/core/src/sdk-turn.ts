import { canonicalToolName, formatCurrentToolActivity } from './tool-activity.js';
import type { TurnContext, TurnResult } from './session-host.js';
const missingResult = 'Runtime stream ended without a result';
export class RuntimeMissingResultError extends Error {
  constructor(readonly usedTool: boolean, detail?: string) { super(detail ? `${missingResult}: ${detail}` : missingResult); }
  static canRetry(error: unknown): boolean {
    return error instanceof RuntimeMissingResultError ? !error.usedTool : error instanceof Error && error.message === missingResult;
  }
}
/** A runtime positively identified an unusable resumed history before side effects. */
export class RuntimeInvalidResumeError extends Error {}

export interface SdkEvent { type: string; session_id?: string; subtype?: string; is_error?: boolean; result?: unknown; errors?: string[]; parent_tool_use_id?: string | null; message?: { content?: Array<{ type: string; text?: string; name?: string; id?: string; input?: unknown }> }; tool_name?: string; tool_use_id?: string }
/** Tool progress events omit arguments. Keep the last full input summary for the same call. */
export class SdkToolActivity {
  private latest?: { id?: string; name: string; label: string };
  start(tool: { id?: string; name?: string; input?: unknown }): string {
    const label = formatCurrentToolActivity(tool.name, tool.input);
    if (tool.name) this.latest = { id: tool.id, name: canonicalToolName(tool.name), label };
    else this.latest = undefined;
    return label;
  }
  progress(name?: string, id?: string): string {
    const previous = this.latest;
    if (previous && name && previous.name === canonicalToolName(name) && (!id || !previous.id || id === previous.id)) return previous.label;
    return formatCurrentToolActivity(name);
  }
}

/** Normalizes the common documented SDK assistant/result events, not the underlying wire. */
export async function consumeSdkQuery(query: AsyncIterable<unknown> & { close?: () => void; interrupt?: () => Promise<unknown> }, context: TurnContext): Promise<TurnResult> {
  let sawResult = false, usedTool = false, lastSession: string | undefined;
  const toolActivity = new SdkToolActivity();
  const abort = () => { try { if (query.close) query.close(); else void query.interrupt?.().catch(() => {}); } catch {} };
  context.signal.addEventListener('abort', abort, { once: true });
  try {
    context.signal.throwIfAborted();
    for await (const raw of query) {
      if (!raw || typeof raw !== 'object') throw new Error('Invalid SDK event');
      const event = raw as SdkEvent;
      context.signal.throwIfAborted();
      if (event.session_id && event.session_id !== lastSession) { await context.session(event.session_id); lastSession = event.session_id; }
      if (event.type === 'assistant') {
        const tool = event.message?.content?.find(b => b.type === 'tool_use');
        if (tool) {
          usedTool = true;
          if (!event.parent_tool_use_id) await context.activity('executing', toolActivity.start(tool));
        }
      }
      if (event.type === 'tool_progress') {
        usedTool = true;
        await context.activity('executing', toolActivity.progress(event.tool_name, event.tool_use_id));
      }
      if (event.type === 'result') {
        sawResult = true;
        if (event.is_error || event.subtype !== 'success') throw new Error(event.errors?.join('\n') || `Runtime turn failed: ${event.subtype}`);
        break;
      }
    }
    context.signal.throwIfAborted();
    if (!sawResult) throw new RuntimeMissingResultError(usedTool);
    return;
  } finally { context.signal.removeEventListener('abort', abort); query.close?.(); }
}
