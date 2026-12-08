import { SessionHost } from '@nia-teams/agent-bridge-core';
import type { SessionBridge, ThreadMessage, TurnRunner } from '@nia-teams/agent-bridge-core';
import { Conversation } from './conversation.js';
import type { ConversationOptions } from './conversation.js';
import type { OllamaClient } from './ollama.js';

interface Input { text: string; commands: boolean }

function textInput(frame: ThreadMessage, agent: SessionBridge['credentials']): Input | null {
  const trigger = frame.messages.find(message => message.id === frame.triggerMessageId);
  if (frame.reason !== 'message' || !trigger || trigger.kind === 'system') return null;
  let text = trigger.content.trim();
  const mention = /^<mention\s+userId="([^"<>]+)"\s*\/\s*>\s*/u.exec(text);
  if (mention?.[1] === agent.teamId) text = text.slice(mention[0].length).trimStart();
  for (const label of [agent.agentName, agent.agentSlug]) {
    const prefix = `@${label}`;
    if (text.startsWith(prefix) && /^\s/u.test(text.slice(prefix.length))) {
      text = text.slice(prefix.length).trimStart();
      break;
    }
  }
  const transcripts = (trigger.attachments ?? [])
    .map(({ transcript }) => typeof transcript === 'string' ? transcript.trim() : '')
    .filter(Boolean);
  const prompt = [text, ...transcripts].filter(Boolean).join('\n');
  return prompt ? { text: prompt, commands: trigger.kind === 'human' && transcripts.length === 0 } : null;
}

export function createOllamaHost(bridge: SessionBridge, client: OllamaClient, options: ConversationOptions & {
  configDir: string;
  onError?: (error: Error) => void;
}): SessionHost {
  // Each frame uses one JSON line: embedded newlines are escaped, and core’s
  // batch separators contribute only empty lines.
  const textBridge: SessionBridge = {
    credentials: bridge.credentials,
    getContract: bridge.getContract.bind(bridge),
    rpc: bridge.rpc.bind(bridge),
    onReady: bridge.onReady.bind(bridge),
    onThreadCancel: bridge.onThreadCancel.bind(bridge),
    onCardAction: bridge.onCardAction.bind(bridge),
    verifyCardApproval: bridge.verifyCardApproval.bind(bridge),
    isReady: bridge.isReady?.bind(bridge),
    onThreadMessage: handler => bridge.onThreadMessage(frame => handler({
      ...frame,
      prompt: JSON.stringify(textInput(frame, bridge.credentials)),
      messages: [], // Text-only: no attachment staging or workspace handler.
    })),
  };
  const chats = new WeakMap<AbortSignal, Conversation>();
  const run: TurnRunner = async context => {
    const lifetime = context.sessionSignal;
    if (!lifetime) throw new Error('Ollama requires a core session lifetime');
    let chat = chats.get(lifetime);
    if (!chat) { chat = new Conversation(client, options); chats.set(lifetime, chat); }
    const signal = AbortSignal.any([lifetime, context.signal]);
    for (const entry of context.prompt.split('\n')) {
      if (!entry) continue;
      const input = JSON.parse(entry) as Input | null;
      if (!input) continue;
      // The only tool invocation is a host-controlled publication of final text.
      await chat.reply(input.text, { signal, systemPrompt: context.systemPrompt, commands: input.commands, publish: text => context.send(text) });
    }
  };
  return new SessionHost(textBridge, run, {
    configDir: options.configDir, cwd: options.configDir, runtime: 'Ollama',
    approvalTool: 'ollama.approval', onError: options.onError,
  });
}
