import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { Duplex } from 'node:stream';

type Desktop = 'work' | 'doubao';
interface Target { type?: string; url?: string; webSocketDebuggerUrl?: string }
interface Cookie { name: string; value: string; domain: string; expires?: number }

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CDP_FRAME_BYTES = 16 * 1024 * 1024;

export function desktopEndpoint(backend: Desktop): string {
  let endpoint: URL;
  try { endpoint = new URL(process.env.DOUBAO_CDP_ENDPOINT || `http://127.0.0.1:${backend === 'work' ? 9226 : 9225}`); }
  catch { throw new Error('Invalid local Doubao CDP endpoint.'); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Doubao CDP must be a local HTTP endpoint without credentials/query parameters.');
  }
  return endpoint.origin;
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const mask = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  for (let i = 0; i < len; i++) {
    frame[headerLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

function cdpGetAllCookies(websocket: URL, budget: AbortSignal, failure: () => Error): Promise<Cookie[]> {
  return new Promise<Cookie[]>((resolve, reject) => {
    let done = false;
    let socket: Duplex | undefined;
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');
    const req = httpRequest({
      hostname: websocket.hostname.replace(/^\[|\]$/g, ''),
      port: websocket.port || 80,
      path: `${websocket.pathname}${websocket.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    const finish = (error?: Error, value?: Cookie[]) => {
      if (done) return;
      done = true;
      budget.removeEventListener('abort', aborted);
      req.destroy();
      socket?.destroy();
      if (error) reject(error); else resolve(value || []);
    };
    const aborted = () => finish(failure());
    budget.addEventListener('abort', aborted, { once: true });
    if (budget.aborted) { aborted(); return; }

    req.on('error', () => finish(failure()));
    req.on('response', res => {
      res.resume();
      finish(failure());
    });
    req.on('upgrade', (res, sock, head) => {
      socket = sock;
      if (done) { sock.destroy(); return; }
      if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== expectedAccept) {
        finish(failure());
        return;
      }
      let buffer: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragments: Buffer[] = [];
      let totalFragmentBytes = 0;

      const handleText = (text: string) => {
        try {
          const message = JSON.parse(text);
          if (message.id !== 1) return;
          if (message.error || !Array.isArray(message.result?.cookies)) throw new Error();
          finish(undefined, message.result.cookies);
        } catch {
          finish(failure());
        }
      };

      const drain = () => {
        while (!done && buffer.length >= 2) {
          const b0 = buffer[0]!;
          const b1 = buffer[1]!;
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let offset = 2;
          let length = b1 & 0x7f;
          if (length === 126) {
            if (buffer.length < 4) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          } else if (length === 127) {
            if (buffer.length < 10) return;
            const big = buffer.readBigUInt64BE(2);
            if (big > BigInt(MAX_CDP_FRAME_BYTES)) { finish(failure()); return; }
            length = Number(big);
            offset = 10;
          }
          if (length > MAX_CDP_FRAME_BYTES) { finish(failure()); return; }
          const maskLen = masked ? 4 : 0;
          if (buffer.length < offset + maskLen + length) return;
          const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + length));
          if (masked) {
            const mask = buffer.subarray(offset, offset + 4);
            for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i & 3]!;
          }
          buffer = buffer.subarray(offset + maskLen + length);

          if (opcode === 0x8) {
            finish(failure());
            return;
          }
          if (opcode === 0x9) {
            sock.write(encodeClientFrame(0xA, payload));
            continue;
          }
          if (opcode === 0xA) continue;
          if (opcode === 0x1 || opcode === 0x0) {
            totalFragmentBytes += payload.length;
            if (totalFragmentBytes > MAX_CDP_FRAME_BYTES) { finish(failure()); return; }
            fragments.push(payload);
            if (fin) {
              const text = Buffer.concat(fragments).toString('utf8');
              fragments = [];
              totalFragmentBytes = 0;
              handleText(text);
            }
          }
        }
      };

      sock.on('data', (chunk: Buffer) => {
        if (done) return;
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        if (buffer.length > MAX_CDP_FRAME_BYTES) { finish(failure()); return; }
        drain();
      });
      sock.on('error', () => finish(failure()));
      sock.on('close', () => { if (!done) finish(failure()); });

      sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify({ id: 1, method: 'Network.getAllCookies' }))));
      if (buffer.length) drain();
    });
    req.end();
  });
}

/** Browser cookies stay in memory; never include responses or low-level errors in diagnostics. */
export async function desktopCookies(backend: Desktop, signal?: AbortSignal): Promise<string> {
  const app = backend === 'work' ? 'DoubaoWork.app' : 'Doubao.app';
  const endpoint = desktopEndpoint(backend), scheme = backend === 'work' ? 'doubaowork:' : 'doubao:';
  const budget = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
  const loginError = () => new Error(`Sign in inside ${app}, finish any login screen, and retry nia-doubao start. No QR login is performed in Nia Teams.`);
  let targets: Target[];
  try {
    const response = await fetch(`${endpoint}/json/list`, { signal: budget });
    if (!response.ok) throw new Error();
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error();
    targets = data as Target[];
  } catch { signal?.throwIfAborted(); throw new Error(`Unable to inspect ${app} CDP; start it with remote debugging enabled and retry.`); }
  const parsed = targets.map(target => { try { return { target, url: new URL(target.url || '') }; } catch { return undefined; } });
  if (parsed.some(entry => entry?.url.hostname === `${scheme.slice(0, -1)}-login` && /^\/login(?:\/|$)/.test(entry.url.pathname))) throw loginError();
  const entry = parsed.find(entry => entry?.url.protocol === scheme && entry.url.hostname === `${scheme.slice(0, -1)}-chat` && entry.target.type === 'page');
  if (!entry?.target.webSocketDebuggerUrl) throw new Error(`No authenticated ${app} chat target at the selected CDP endpoint; open the app's chat window and sign in.`);
  let websocket: URL;
  try {
    websocket = new URL(entry.target.webSocketDebuggerUrl);
    const origin = new URL(endpoint);
    if (websocket.protocol !== 'ws:' || websocket.hostname !== origin.hostname || websocket.port !== origin.port || websocket.username || websocket.password) throw new Error();
  } catch { throw new Error(`Invalid ${app} CDP WebSocket target; select the correct local endpoint.`); }
  const failure = () => new Error(`Unable to read ${app} CDP cookies; confirm the app is signed in and retry.`);
  const cookies = await cdpGetAllCookies(websocket, budget, failure);
  signal?.throwIfAborted();
  const usable = cookies.filter(cookie => typeof cookie.domain === 'string' && (cookie.domain === 'doubao.com' || cookie.domain.endsWith('.doubao.com'))
    && typeof cookie.name === 'string' && /^[\w!#$%&'*+.^`|~-]+$/.test(cookie.name)
    && typeof cookie.value === 'string' && !/[;\r\n]/.test(cookie.value)
    && (!cookie.expires || cookie.expires < 0 || cookie.expires * 1000 > Date.now()));
  if (!usable.some(cookie => ['sessionid', 'sid_tt'].includes(cookie.name) && cookie.value.trim())) throw loginError();
  return usable.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
}
