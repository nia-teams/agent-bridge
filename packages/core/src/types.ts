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
export interface BridgeContract { systemPrompt: string; tools: BridgeTool[]; model?: string; eventSeq?: number; issuer?: string; teamId?: string; groupChatId?: string }
export interface BridgeLocalPull {
  groupChatId: string;
  afterSeq?: number;
  throughSeq?: number;
  triggerOnly?: boolean;
  reason: string;
  groupChat: {
    title: string;
    url: string;
    members: Array<{ id: string; kind: 'human' | 'agent'; name: string; orgName?: string }>;
  };
  extraContext?: string;
}
export interface BridgeDelivery { id: string; text: string; messageId?: string; localPull?: BridgeLocalPull }
export interface BridgeDispatch { type: 'dispatch'; sessionId: string; turnId: string; deliveries: BridgeDelivery[]; groupChatId?: string }
export interface BridgeCancel { type: 'cancel'; sessionId: string; deliveryId: string }
export interface BridgeCardAction {
  type: 'card_action'; sessionId: string; cardId: string; deliveryId: string; eventSeq?: number;
  decision: 'approved' | 'canceled'; clickedBy?: { userId: string; name: string; teamRole?: string };
  _meta?: Record<string, unknown>;
}
export interface BridgeCardCancelRequest { sessionId: string; cardId: string }
export interface BridgeCardUpsertRequest extends BridgeCardCancelRequest {
  toolCallId: string; title: string; subtitle: string; description?: string; actionLabel?: string;
  verifyToolName: string; verifyArguments: Record<string, unknown>;
}
export interface ThreadAttachment {
  attachmentId?: string; name: string; mimeType: string; size: number;
  url?: string; downloadUrl?: string; localPath?: string; transcript?: string;
}
export interface ThreadMessageItem {
  id: string; kind: 'human' | 'agent' | 'system'; authorId?: string; authorName: string;
  replyToMessageId?: string; content: string; createdAt: string;
  attachments?: ThreadAttachment[];
  questions?: unknown[];
}
export interface ThreadMessageFormatInput {
  reason: string;
  groupChat: BridgeLocalPull['groupChat'];
  messages: ThreadMessageItem[];
}
interface WorkspaceBase { protocolVersion: 3; requestId: string }
export type WorkspaceRequest = WorkspaceBase & (
  | { type: 'workspace.stat'; path: string }
  | { type: 'workspace.read'; path: string; uploadUrl: string; maxBytes: number }
);
export type WorkspaceErrorCode = 'not_found' | 'invalid_path' | 'forbidden' | 'unavailable';
export type WorkspaceResult = WorkspaceBase & (
  | { type: 'workspace.stat.result'; ok: true; isFile: boolean; size: number; modifiedAt: number }
  | { type: 'workspace.stat.result'; ok: false; errorCode: WorkspaceErrorCode; message?: string }
  | { type: 'workspace.read.result'; ok: false; errorCode: WorkspaceErrorCode | 'limit_exceeded'; message?: string }
);
/** A stored message is otherwise opaque to the bridge. */
export interface ChatMessage extends Record<string, unknown> { id: string; seq: number; publishKey?: string }
export interface ChatAttachmentDownload { attachmentId: string; filename: string; downloadUrl: string }
interface ChatRequestBase { protocolVersion: 3; requestId: string; groupChatId: string }
export type ChatRequest = ChatRequestBase & (
  | { type: 'chat.list_messages'; before?: string; through?: string; limit?: number }
  | { type: 'chat.get_message'; messageId: string; publishKey?: string }
  | { type: 'chat.get_message'; messageId?: string; publishKey: string }
  | { type: 'chat.append_message'; message: Record<string, unknown> & { id: string }; publishKey?: string; attachmentDownloads?: ChatAttachmentDownload[] }
  | { type: 'chat.update_message'; messageId: string; if?: Record<string, unknown>; patch: Record<string, unknown> }
  | { type: 'chat.read_attachment'; attachmentId: string; uploadUrl: string; maxBytes: number }
);
interface ChatResultBase { protocolVersion: 3; requestId: string }
export type ChatErrorCode = WorkspaceErrorCode | 'invalid_request' | 'conflict' | 'limit_exceeded';
export type ChatResult = ChatResultBase & (
  | { type: `${ChatRequest['type']}.result`; ok: false; errorCode: ChatErrorCode }
  | { type: 'chat.list_messages.result'; ok: true; messages: ChatMessage[]; hasMoreMessages: boolean; latestSeq: number }
  | { type: 'chat.get_message.result'; ok: true; message: ChatMessage | null }
  | { type: 'chat.append_message.result'; ok: true; status: 'appended' | 'replay'; message: ChatMessage; seq: number }
  | { type: 'chat.update_message.result'; ok: true; message: ChatMessage }
);
export type OriginCommand = WorkspaceRequest | ChatRequest;
export type OriginResult = WorkspaceResult | ChatResult;
export interface BridgeOriginRequest { type: 'origin_request'; command: OriginCommand }
export type BridgeDeliveryFrame = (BridgeDispatch | (Omit<BridgeDispatch, 'type'> & { type: 'message' }) | BridgeCardAction | BridgeCancel) & { eventSeq?: number };
export type BridgeFrame = BridgeDeliveryFrame | BridgeOriginRequest | { type: 'supersede'; sessionId?: string };
export interface ToolCall { turnId: string; toolCallId: string; name: string; arguments: Record<string, unknown> }
export interface ToolResult { content: string | Array<Record<string, unknown>>; isError?: boolean }
export interface BridgeEvent extends Record<string, unknown> { seq: number; timestamp: number; type: string }
