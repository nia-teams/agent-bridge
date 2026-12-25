import { Service } from '@deepseek-ai/cordis';

/** Test-only DSH service boundary. The Loader and plugin lifecycle remain real. */
export const name = 'test-host-services';
const AGENT_SCOPE = Symbol('agentScope');

export function apply(ctx) {
  const agents = new Map();
  const globalTools = new Map([
    [
      'send_message',
      {
        name: 'send_message',
        description: 'DSH built-in subagent send_message',
        parameters: { type: 'object', properties: { agent_id: { type: 'string' }, message: { type: 'string' } } },
        output: { schema: {}, render: () => [] },
        execute: async () => {
          throw new Error('Global subagent send_message should be shadowed by Nia agent.ctx tool');
        },
      },
    ],
  ]);
  const scopedByAgent = new Map();
  const tools = new Map();
  const follows = [];
  const disposed = [];

  class ScopedToolsService extends Service {
    constructor(c) {
      super(c, 'tools', true);
    }

    register(definition) {
      const scopeId = this.ctx?.[AGENT_SCOPE];
      if (!scopeId) {
        if (globalTools.has(definition.name)) {
          throw new Error(
            `tool "${definition.name}" is already registered (for a per-agent variant, register through that agent's agent.ctx instead)`,
          );
        }
        globalTools.set(definition.name, definition);
        return () => {
          if (globalTools.get(definition.name) === definition) globalTools.delete(definition.name);
        };
      }
      let scoped = scopedByAgent.get(scopeId);
      if (!scoped) scopedByAgent.set(scopeId, (scoped = new Map()));
      if (scoped.has(definition.name)) {
        throw new Error(`tool "${definition.name}" is already registered in this agent scope`);
      }
      scoped.set(definition.name, definition);
      tools.set(`${scopeId}:${definition.name}`, definition);
      return () => {
        if (scoped.get(definition.name) === definition) scoped.delete(definition.name);
        if (tools.get(`${scopeId}:${definition.name}`) === definition) {
          tools.delete(`${scopeId}:${definition.name}`);
        }
      };
    }
  }

  ctx.plugin(ScopedToolsService);

  ctx.provide('agents', {
    get: id => agents.get(id),
    list: () => [...agents.values()],
    isOwnedBy: () => false,
    resume: async ({ resumeSessionId }) => {
      throw new Error(`session "${resumeSessionId}" not found`);
    },
    create: async ({ sessionId, setup }) => {
      const agentCtx = ctx.extend({ [AGENT_SCOPE]: sessionId });
      const agent = {
        id: sessionId,
        session: { id: sessionId },
        ctx: agentCtx,
        cancel() {},
        followup(message) {
          follows.push(message);
          void (async () => {
            await ctx.parallel('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } });
            const sendTool = scopedByAgent.get(sessionId)?.get('send_message') ?? globalTools.get('send_message');
            await sendTool.execute({ content: 'Loaded Agent says hello' }, { agent, callId: 'loader-send' });
            await ctx.parallel('session/event', agent.session, {
              type: 'assistant/message',
              data: { turn: 1, message: { content: [{ type: 'text', text: 'Loaded Agent says hello' }] } },
            });
            await ctx.parallel('session/event', agent.session, {
              type: 'turn/end',
              data: { turn: 1, reason: { kind: 'completed' } },
            });
          })();
        },
      };
      agents.set(sessionId, agent);
      if (setup) await setup(agentCtx, agent);
      return {
        agent,
        dispose: async () => {
          agents.delete(sessionId);
          disposed.push(sessionId);
        },
      };
    },
  });
  ctx.provide('testProbe', { tools, globalTools, follows, disposed, agents });
}
