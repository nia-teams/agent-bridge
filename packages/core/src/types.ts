export interface Credentials {
  serverUrl: string;
  teamId: string;
  agentSlug: string;
  agentName: string;
  issuer: string;
  keyGeneration: number;
  hostLabel: string;
  publicKeyPem: string;
  privateKeyPem: string;
  pairedAt: string;
}
export interface Challenge {
  challengeId: string;
  teamId: string;
  keyGeneration: number;
  nonce: string;
  expiresAt?: string | number;
  expiresInSeconds?: number;
}
export interface BridgeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  namespace: string;
  deferLoading: boolean;
}
export interface BridgeContract {
  systemPrompt: string; tools: BridgeTool[]; model?: string; effort?: string; eventSeq?: number; issuer?: string; teamId?: string; groupChatId?: string;
  [key: string]: unknown;
}
export interface BridgeDelivery { id: string; text: string; messageId?: string; [key: string]: unknown }
export interface BridgeDispatch { type: 'dispatch'; sessionId: string; turnId: string; deliveries: BridgeDelivery[]; groupChatId?: string }
export interface BridgeCancel { type: 'cancel'; sessionId: string; deliveryId: string }
export interface BridgeCardAction {
  type: 'card_action'; sessionId: string; cardId: string; deliveryId: string; eventSeq?: number;
  decision: 'approved' | 'canceled'; clickedBy?: { userId: string; name: string; teamRole?: string };
  _meta?: Record<string, unknown>;
}
export interface BridgeCardCancelRequest { sessionId: string; cardId: string }
export interface BridgeCardUpsertRequest extends BridgeCardCancelRequest {
  toolCallId: string; title: string; subtitle: string; description?: string; defaultExpanded?: boolean;
  actionLabel?: string;
  verifyToolName: string; verifyArguments: Record<string, unknown>;
}
interface WorkspaceBase { protocolVersion: 3; requestId: string }
export type WorkspaceRequest = WorkspaceBase & (
  | { type: 'workspace.stat'; path: string }
  | { type: 'workspace.read'; path: string; uploadUrl: string; maxBytes: number; offset?: number; length?: number }
);
export type WorkspaceErrorCode = 'not_found' | 'invalid_path' | 'forbidden' | 'unavailable';
export type WorkspaceResult = WorkspaceBase & (
  | { type: 'workspace.stat.result'; ok: true; isFile: boolean; size: number; modifiedAt: number }
  | { type: 'workspace.stat.result'; ok: false; errorCode: WorkspaceErrorCode; message?: string }
  | { type: 'workspace.read.result'; ok: false; errorCode: WorkspaceErrorCode | 'limit_exceeded'; message?: string }
);
export interface GenericOriginCommand extends Record<string, unknown> {
  protocolVersion: 3;
  requestId: string;
  type: string;
}
export interface GenericOriginResult extends Record<string, unknown> {
  protocolVersion: 3;
  requestId: string;
  type: string;
  ok: boolean;
}
export type OriginCommand = WorkspaceRequest | GenericOriginCommand;
export type OriginResult = WorkspaceResult | GenericOriginResult;
export interface BridgeOriginPluginContext {
  baseUrl: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  onError?: (error: Error) => void;
}
export interface BridgeOriginPlugin {
  readonly capabilities?: readonly string[];
  initialize?(): Promise<void>;
  close?(): Promise<void>;
  excludesWorkspaceTarget?(target: string): boolean | Promise<boolean>;
  handlesOriginCommand?(type: string): boolean;
  handleOriginCommand?(command: Record<string, unknown>, signal: AbortSignal): Promise<OriginResult | Record<string, unknown> | undefined>;
  hydrateDelivery?(delivery: BridgeDelivery, signal: AbortSignal): Promise<BridgeDelivery>;
}
export type BridgeOriginPluginFactory = (ctx: BridgeOriginPluginContext) => BridgeOriginPlugin;
export interface BridgeOriginRequest { type: 'origin_request'; command: OriginCommand }
export type BridgeDeliveryFrame = (BridgeDispatch | (Omit<BridgeDispatch, 'type'> & { type: 'message' }) | BridgeCardAction | BridgeCancel) & { eventSeq?: number };
export type BridgeFrame = BridgeDeliveryFrame | BridgeOriginRequest | { type: 'supersede'; sessionId?: string };
export interface ToolCall { turnId: string; toolCallId: string; name: string; arguments: Record<string, unknown> }
export interface ToolResult { content: string | Array<Record<string, unknown>>; isError?: boolean }
export type BridgeProtocolVersion = 1 | 2;
export type BridgeAssistantStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'error' | 'refusal';
export interface BridgeToolCallRecord {
  id: string;
  name: string;
  arguments: string;
}
export interface BridgeAssistantMessagePayload {
  type: 'assistant';
  content: string | null;
  reasoning?: string;
  toolCalls?: BridgeToolCallRecord[];
  model?: string;
  stopReason?: BridgeAssistantStopReason;
  inputTokens?: number;
}
export interface BridgeToolMessagePayload {
  type: 'tool';
  toolCallId: string;
  content: string;
  isError?: boolean;
}
export interface BridgeCompactionMessagePayload {
  type: 'compaction';
  summary: string;
  droppedCount?: number;
  tokensBefore?: number;
  tokensAfter?: number;
}
export type BridgeMessagePayload =
  | BridgeAssistantMessagePayload
  | BridgeToolMessagePayload
  | BridgeCompactionMessagePayload;
export interface BridgeEvent extends Record<string, unknown> { seq: number; timestamp: number; type: string }
