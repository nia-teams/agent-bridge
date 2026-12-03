import type { RpcMethod } from './types.js';

export const MAX_FRAME_BYTES = 512 * 1024;

export function rpcRequest(requestId: string, method: RpcMethod, params: Record<string, unknown>) {
  return { type: 'rpc.request', protocolVersion: 3, requestId, method, params };
}
