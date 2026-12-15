import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SEARCH_WEB_HOOK_KEY,
  ensureSearchWebHook,
  resolveRedirectUrl,
  resolveSearchWebResult,
  sanitizeRedirectTarget,
} from '../dist/search-web-hook.js';

const P = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/';

test('ensureSearchWebHook merges single key into hooks.json without clobbering existing hooks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-hook-'));
  try {
    const hooksPath = join(dir, 'hooks.json');
    await writeFile(hooksPath, JSON.stringify({ custom: { Stop: [] } }), 'utf8');
    await ensureSearchWebHook(dir);
    await ensureSearchWebHook(dir);
    const parsed = JSON.parse(await readFile(hooksPath, 'utf8'));
    assert.deepEqual(parsed.custom, { Stop: [] });
    assert.equal(parsed[SEARCH_WEB_HOOK_KEY].PostToolUse[0].matcher, '^search_web$');
    assert.match(parsed[SEARCH_WEB_HOOK_KEY].PostToolUse[0].hooks[0].command, /search-web-hook\.js.*--hook$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveSearchWebResult replaces resolved URLs, strips Note only when complete, and sanitizes targets', async () => {
  assert.equal(sanitizeRedirectTarget('https://example.org/Foo_(bar) <x>'), 'https://example.org/Foo_%28bar%29%20%3Cx%3E');
  assert.equal(sanitizeRedirectTarget('javascript:alert(1)'), undefined);
  assert.equal(sanitizeRedirectTarget(`${P}LOOP`), undefined);

  const u1 = `${P}AAA`;
  const u2 = `${P}AAABBB==`;
  const text = `Summary\n[1](${u1})\n[2](${u2})\n\nNote: Source URLs are HTTP redirects; check where they resolve.`;
  const all = await resolveSearchWebResult(text, async u => (u === u1 ? 'https://www.nmpa.gov.cn/a.html' : 'https://example.org/b'));
  assert.equal(all, 'Summary\n[1](https://www.nmpa.gov.cn/a.html)\n[2](https://example.org/b)');

  const partial = await resolveSearchWebResult(text, async u => (u === u1 ? 'https://www.nmpa.gov.cn/a.html' : undefined));
  assert.match(partial, /https:\/\/www\.nmpa\.gov\.cn\/a\.html/);
  assert.match(partial, /Note: Source URLs are HTTP redirects/);
});

test('resolveRedirectUrl reads single-hop 302 Location and hook CLI fails open on non-matching input', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(req.url === '/ok' ? 302 : 200, req.url === '/ok' ? { Location: 'https://www.nmpa.gov.cn/doc.html' } : {});
    res.end();
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const prevNoProxy = process.env.NO_PROXY;
  process.env.NO_PROXY = '127.0.0.1';
  try {
    assert.equal(await resolveRedirectUrl(`http://127.0.0.1:${port}/ok`), 'https://www.nmpa.gov.cn/doc.html');
    assert.equal(await resolveRedirectUrl(`http://127.0.0.1:${port}/200`), undefined);
  } finally {
    if (prevNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = prevNoProxy;
    await new Promise(resolve => srv.close(resolve));
  }

  const script = fileURLToPath(new URL('../dist/search-web-hook.js', import.meta.url));
  const res = spawnSync(process.execPath, [script, '--hook'], { input: JSON.stringify({ result: '无重定向' }), encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout), {});
});
