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
export interface BridgeContract { systemPrompt: string; tools: BridgeTool[]; model?: string; eventSeq?: number }
export interface BridgeDelivery { id: string; text: string; messageId?: string }
export interface BridgeDispatch { type: 'dispatch'; sessionId: string; turnId: string; deliveries: BridgeDelivery[] }
export interface BridgeCancel { type: 'cancel'; sessionId: string; deliveryId: string }
export type BridgeDeliveryFrame = ((Omit<BridgeDispatch, 'type'> & { type: 'dispatch' | 'message' | 'card_action' }) | BridgeCancel) & { eventSeq?: number };
export type BridgeFrame = BridgeDeliveryFrame | { type: 'supersede'; sessionId?: string };
export interface ToolCall { turnId: string; toolCallId: string; name: string; arguments: Record<string, unknown> }
export interface ToolResult { content: string | Array<Record<string, unknown>>; isError?: boolean }
export interface BridgeEvent extends Record<string, unknown> { seq: number; timestamp: number; type: string }
