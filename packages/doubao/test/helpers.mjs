import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const driver = fileURLToPath(new URL('./mock-doubao.mjs', import.meta.url));
export const nativeBinary = fileURLToPath(new URL('./mock-doubao-native.mjs', import.meta.url));
const data = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

// Only OS/app discovery and subprocess observation are mocked. Driver/native
// execution, real filesystem discovery, readiness and host lifecycle remain real.
export async function loadRuntime(os = 'darwin', exists = true, spawns) {
  const spawnKey = 'doubao_native_spawn_observer';
  if (spawns) globalThis[spawnKey] = spawns;
  const native = (await readFile(new URL('../dist/native.js', import.meta.url), 'utf8'))
    .replace("from '@nia-teams/agent-bridge-core'", `from ${JSON.stringify(new URL('../../core/dist/index.js', import.meta.url).href)}`)
    .replace("import { execFile, spawn } from 'node:child_process';", `import { execFile, spawn as actualSpawn } from 'node:child_process';
      const spawn = (binary, args, options) => { globalThis[${JSON.stringify(spawnKey)}]?.push({ binary, args, options }); return actualSpawn(binary, args, options); };`);
  const require = createRequire(import.meta.url);
  const workerFile = join(dirname(process.env.NIA_MOCK_LOG), 'headless-worker.mjs');
  const worker = (await readFile(new URL('../dist/headless-worker.js', import.meta.url), 'utf8'))
    .replace("driverRequire.resolve('doubao-cli/src/cli.mjs')", JSON.stringify(require.resolve('doubao-cli/src/cli.mjs')))
    .replace("driverRequire.resolve('doubao-cli/src/headless.mjs')", JSON.stringify(fileURLToPath(new URL('./mock-doubao-headless.mjs', import.meta.url))))
    .replace("driverRequire.resolve('doubao-cli/src/app.mjs')", JSON.stringify(require.resolve('doubao-cli/src/app.mjs')))
    .replace('options.onAccepted =', "options.__args = ['--platform', 'headless', '--json', ...request.args]; options.onAccepted =");
  await writeFile(workerFile, worker);
  const source = (await readFile(new URL('../dist/runner.js', import.meta.url), 'utf8'))
    .replace("fileURLToPath(new URL('./headless-worker.js', import.meta.url))", JSON.stringify(workerFile))
    .replace("from './desktop-auth.js'", `from ${JSON.stringify(new URL('../dist/desktop-auth.js', import.meta.url).href)}`)
    .replace("from './native.js'", `from ${JSON.stringify(data(native))}`)
    .replace("import { platform } from 'node:os';", `const platform = () => ${JSON.stringify(os)};`)
    .replace("import { existsSync } from 'node:fs';", `const existsSync = () => ${exists};`)
    .replace("createRequire(import.meta.url).resolve('doubao-cli/bin/doubao.mjs')", JSON.stringify(driver));
  return (await import(data(source))).createDoubaoRuntime;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Dependency-free local HTTP + RFC6455 WebSocket CDP fixture. */
export async function cdpFixture(t, backend = 'work') {
  const scheme = backend === 'work' ? 'doubaowork' : 'doubao';
  const state = {
    requests: [],
    cookies: [{ name: 'sessionid', value: 'test-cookie-one', domain: '.doubao.com', expires: -1 }],
    login: false,
    wrongApp: false,
    wsError: false,
    httpError: false,
  };
  const sockets = new Set();
  const server = createServer((req, res) => {
    if (req.url !== '/json/list' || state.httpError) { res.statusCode = 503; return res.end(); }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([
      {
        type: 'page',
        url: `${state.wrongApp ? 'unrelated' : scheme}://${scheme}-chat/chat/`,
        webSocketDebuggerUrl: state.endpoint.replace('http:', 'ws:') + '/devtools/page/1',
      },
      ...(state.login ? [{ type: 'page', url: `${state.loginScheme || scheme}://${scheme}-login/login` }] : []),
    ]));
  });
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const drain = () => {
      while (buffer.length >= 2) {
        const b1 = buffer[1];
        const masked = (b1 & 0x80) !== 0;
        let offset = 2;
        let length = b1 & 0x7f;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + length) return;
        const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + length));
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        const opcode = buffer[0] & 0x0f;
        buffer = buffer.subarray(offset + maskLen + length);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode === 0x1) {
          const message = JSON.parse(payload.toString('utf8'));
          state.requests.push(message);
          const reply = state.wsError
            ? { id: message.id, error: { message: 'secret-cookie-do-not-leak' } }
            : { id: message.id, result: { cookies: state.cookies } };
          socket.write(encodeServerTextFrame(JSON.stringify(reply)));
        }
      }
    };
    socket.on('data', chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      drain();
    });
    if (buffer.length) drain();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.endpoint = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return state;
}
