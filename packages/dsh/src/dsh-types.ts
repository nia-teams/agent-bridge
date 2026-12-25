/** Structural subset of DeepSeek Harness 0.2.x / 0.3.x. Host services are not npm runtime dependencies. */
export interface UserMessage {
  id: string;
  role: 'user';
  content: Array<{ type: 'text'; text: string }>;
  source: { kind: 'user' };
}

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ToolRegistry {
  register(definition: ToolDefinition): () => void;
}

export interface InjectFork {
  dispose?(): void | Promise<void>;
  then?: PromiseLike<unknown>['then'];
}

export interface AgentContext {
  tools?: ToolRegistry;
  on?(event: string, fn: (...args: never[]) => unknown): (() => void) | void;
  effect?(body: () => () => void | Promise<void>): () => void;
  inject?(services: string[], callback: (ctx: ToolContext) => void): InjectFork | (() => void) | void;
}

export interface Agent {
  id: string;
  session: { id: string };
  ctx?: AgentContext;
  model?: {
    current?(): Readonly<ModelSelection> | undefined;
    select?(selection: ModelSelection): void;
  };
  followup(message: UserMessage): void;
  steer?(message: UserMessage): void;
  cancel?(reason?: { kind: 'user' | 'disposed' }): void | Promise<void>;
}

export interface AgentHandle {
  agent: Agent;
  dispose(): Promise<void>;
}

export interface AgentOptions {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
}

export interface QuestionIntent {
  kind: string;
  approve?: string;
  reject?: string;
  always?: string;
}

export interface Question {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  intent?: QuestionIntent;
}

export interface QuestionAnswer {
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

export interface QuestionRequest {
  agent?: Agent;
  questions: Question[];
  signal?: AbortSignal;
  intent?: QuestionIntent;
  wait?: { callId: string; timed?: boolean };
}

export interface ApprovalRequest {
  agent: Agent;
  toolName: string;
  callId?: string;
  reason?: string;
  signal?: AbortSignal;
}

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface DshTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export type DshContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'thinking'; thinking?: string; text?: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }
  | { type: 'tool_use'; id: string; name: string; input?: unknown }
  | { type: 'image'; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

export type DshStreamChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: DshContentBlock }
  | { type: 'usage'; usage: DshTokenUsage }
  | { type: 'finish'; reason?: { kind: string; failure?: { message?: string; code?: string; status?: number } } };

export type AssistantStreamFrame =
  | { type: 'start'; attemptId: string; revision: number; turn: number; step: number }
  | { type: 'chunk'; attemptId: string; revision: number; index: number; time: number; chunk: DshStreamChunk }
  | {
      type: 'end';
      attemptId: string;
      revision: number;
      index: number;
      outcome: { kind: 'committed'; eventType: string; seq: number } | { kind: 'abandoned' };
    };

export interface SessionEvent {
  type: string;
  data: {
    turn?: number;
    step?: number;
    callId?: string;
    name?: string;
    toolName?: string;
    interrupted?: boolean;
    args?: unknown;
    arguments?: unknown;
    input?: unknown;
    output?: unknown;
    isError?: boolean;
    message?: {
      id?: string;
      toolCallId?: string;
      content?: unknown;
      interrupted?: boolean;
      isError?: boolean;
      model?: string;
    };
    content?: unknown;
    usage?: DshTokenUsage;
    error?: { name?: string; code?: string; message?: string };
    reason?: { kind: string; error?: { message?: string; code?: string; status?: number } };
    header?: { config?: { provider?: string; model?: string } };
  };
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>;
  };
  execute(args: unknown, exec: { agent?: Agent; callId: string; signal: AbortSignal }): Promise<unknown>;
}

export interface HostEvents {
  'approval/request': [ApprovalRequest, () => Promise<ApprovalOutcome>];
  'user-questions/request': [QuestionRequest, () => Promise<QuestionAnswer>];
  'session/event': [{ id: string }, SessionEvent];
  'agent/assistant-stream': [{ agent: Agent; frame: AssistantStreamFrame }];
  'agent/error': [{ agent: Agent; turn: number; step: number; error: unknown }];
}

export interface AgentDefaultModelService {
  currentSelection(): ModelSelection;
}

export interface AgentPresetRegistryService {
  resolve(id?: string): Promise<{ id: string }>;
  mount(ctx: unknown, id?: string): Promise<unknown>;
}

export interface HostServices {
  agentDefaultModel?: AgentDefaultModelService;
  agentPresets?: AgentPresetRegistryService;
}

export interface HostContext {
  agents: {
    create(options: {
      sessionId: string;
      meta: { cwd: string; agentPreset?: string };
      agentOptions?: AgentOptions;
      setup?: (agentCtx: AgentContext, agent: Agent) => void | Promise<void>;
    }): Promise<AgentHandle>;
    resume(options: {
      resumeSessionId: string;
      agentOptions?: AgentOptions;
      setup?: (agentCtx: AgentContext, agent: Agent) => void | Promise<void>;
    }): Promise<AgentHandle>;
    isOwnedBy(id: string, parent: Agent): boolean;
    get(id: string): Agent | undefined;
    list(): Agent[];
  };
  get?<K extends keyof HostServices>(name: K): HostServices[K] | undefined;
  on<K extends keyof HostEvents>(
    event: K,
    handler: (...args: HostEvents[K]) => unknown,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void;
  effect(body: () => () => void | Promise<void>): () => void;
  inject(services: string[], callback: (ctx: ToolContext) => void): unknown;
  logger: { warn(message: string): void };
}

export interface ToolContext {
  tools: ToolRegistry;
  effect?(body: () => () => void | Promise<void>): () => void;
}
