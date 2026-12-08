import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const session = 'a'.repeat(24);
export const secondSession = 'b'.repeat(24);
export const sse = (type, body = {}) => `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`;
export async function waitFor(fn, timeout = 2500) {
  const end = Date.now() + timeout;
  do { const value = await fn(); if (value) return value; await sleep(10); } while (Date.now() < end);
  throw new Error('Condition not observed within deadline');
}
export async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
export const json = (res, body, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
export async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}
export async function server(t, handler) {
  const errors = [];
  const http = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res, new URL(req.url, 'http://localhost'))).catch(error => {
      errors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await closed;
    if (errors.length) throw errors[0];
  });
  return `http://127.0.0.1:${http.address().port}`;
}
