import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export async function mockOllama(t) {
  const mock = { chats: [], tags: 0, models: [{ name: 'qwen3:latest' }, { model: 'gemma3:4b' }] };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      mock.tags++;
      if (mock.handleTags?.(res)) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: mock.models }));
    } else if (req.method === 'POST' && req.url === '/api/chat') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString());
      mock.chats.push(body);
      if (mock.handleChat?.(body, res)) return;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const first = Buffer.from(`${JSON.stringify({ message: { content: '你好' }, done: false })}\r\n`);
      const split = first.indexOf(Buffer.from('好')) + 1;
      res.write(first.subarray(0, split));
      await delay(5);
      res.write(first.subarray(split));
      res.end(`\n${JSON.stringify({ message: { content: '!' }, done: false })}\n${JSON.stringify({ done: true })}`);
    } else { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  mock.url = `http://127.0.0.1:${server.address().port}`;
  mock.close = () => new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  t.after(mock.close);
  return mock;
}
