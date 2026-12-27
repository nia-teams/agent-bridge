import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

const socketPath = process.env.NIA_MCP_PROXY_SOCKET;
const serverName = process.env.NIA_MCP_PROXY_SERVER;

if (!socketPath || !serverName) {
  process.stderr.write('Missing NIA_MCP_PROXY_SOCKET or NIA_MCP_PROXY_SERVER\n');
  process.exit(1);
}

function forward(message: unknown): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath!);
    socket.setTimeout(195_000, () => socket.destroy(new Error('Local MCP proxy timed out')));
    let settled = false;
    const finish = (error?: Error, line?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(line);
    };
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ server: serverName, message })}\n`);
    });
    socket.once('error', error => finish(error));
    socket.once('close', () => finish(undefined, undefined));
    createInterface({ input: socket, crlfDelay: Infinity }).once('line', line => finish(undefined, line));
  });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const hasId = Object.hasOwn(message, 'id') && message.id !== undefined && message.id !== null;
  void forward(message).then(responseLine => {
    if (responseLine && responseLine.trim()) process.stdout.write(`${responseLine}\n`);
  }).catch(error => {
    if (hasId) {
      const text = error instanceof Error ? error.message : String(error);
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: text } })}\n`);
    }
  });
});
