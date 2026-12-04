/** Agent Bridge v3 wire values. No host-runtime imports. */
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
export interface PushBase {
  protocolVersion: 3;
  deliveryId: string;
  groupChatId: string;
  sessionId: string;
  agentThreadId: string;
}
export interface ThreadAttachment { attachmentId?: string; name: string; mimeType: string; size: number; url?: string; downloadUrl?: string; transcript?: string }
export interface AgentBridgeThreadMessage {
  id: string; kind: 'human' | 'agent' | 'system'; authorId?: string; authorName: string;
  replyToMessageId?: string; content: string; createdAt: string;
  attachments?: ThreadAttachment[];
  questions?: unknown[];
}
export interface AgentBridgeThreadMessageFrame extends PushBase {
  type: 'thread.message';
  prompt?: string;
  tools?: BridgeToolDefinition[];
  reason: 'message' | 'joined';
  groupChat: { title: string; url: string; members: Array<{ kind: 'human' | 'agent'; id: string; name: string; orgName?: string }> };
  invokedBy?: { userId?: string; userName: string };
  triggerMessageId?: string; // May be omitted on an empty watermark delivery with throughSeq.
  afterSeq?: number;        // Exclusive; defaults to 0.
  throughSeq?: number;      // Inclusive.
  triggerOnly?: boolean;    // Surface only the triggering message.
  extraContext?: string;    // Supplemental context to present before the trigger.
  messages: AgentBridgeThreadMessage[];
}
/** A delivery ready for a host; sparse watermark frames have already been hydrated. */
export interface ThreadMessage extends AgentBridgeThreadMessageFrame { triggerMessageId: string }
export interface CardAction extends PushBase {
  type: 'card.action'; cardId: string; decision: 'approved' | 'canceled';
  clickedBy: { userId: string; name: string; teamRole?: 'owner' | 'admin' | 'member' };
  _meta?: Record<string, unknown>;
}
export interface ThreadCancel extends PushBase {
  type: 'thread.cancel'; reason: 'user_aborted' | 'removed_from_group';
}
export type PushFrame = ThreadMessage | CardAction | ThreadCancel;
export interface BridgeToolDefinition { name: string; description: string; inputSchema: Record<string, unknown>; deferLoading?: boolean }
export interface BridgeContract { systemPrompt: string; tools: BridgeToolDefinition[] }
export interface ReadyFrame {
  type: 'ready'; protocolVersion: 3; connectionGeneration: string;
  agent: { teamId: string; slug: string; name: string; orgName?: string }; issuer: string;
  systemPrompt: string; tools: BridgeToolDefinition[];
}
export type RpcMethod = 'file.upload_ticket' | 'tool.call' | 'group_chat.send_message' | 'group_chat.history' | 'card.upsert' | 'card.cancel' | 'thread.activity';
export interface Challenge {
  challengeId: string; teamId: string; keyGeneration: number; nonce: string; expiresInSeconds: number;
}
export interface Lease { lease: string; expiresInSeconds: number; gatewayUrl: string; issuer: string }

export type ActivityState = 'idle' | 'waiting' | 'executing';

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
