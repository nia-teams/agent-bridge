import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeHttpError, formatError, requestJson } from '../dist/index.js';

const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
function clearProxyEnvironment(t) {
  const previous = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
  for (const key of proxyKeys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

function dnsFailure() {
  return new TypeError('fetch failed', { cause: {
    code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: 'nia-teams.com', message: 'getaddrinfo ENOTFOUND nia-teams.com',
  } });
}

test('formatError shows an undici DNS cause without repeating fields already in its message', t => {
  clearProxyEnvironment(t);
  assert.equal(formatError(dnsFailure()), 'fetch failed; cause: getaddrinfo ENOTFOUND nia-teams.com');
  assert.equal(formatError('first\r\n second\u2028third'), 'first second third');
});

test('formatError expands bounded aggregate errors with endpoint details', t => {
  clearProxyEnvironment(t);
  const first = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED', syscall: 'connect', address: '::1', port: 443 });
  const second = { code: 'ETIMEDOUT', syscall: 'connect', address: '192.0.2.10', port: 443 };
  const error = new TypeError('fetch failed', { cause: new AggregateError([first, second, 'third', 'fourth', 'omitted'], 'connection attempts failed') });
  assert.equal(formatError(error), 'fetch failed; cause: connection attempts failed; error[1]: connection refused (ECONNREFUSED connect [::1]:443); error[2]: ETIMEDOUT connect 192.0.2.10:443; error[3]: third; error[4]: fourth');
});

test('formatError protects against cause cycles and caps depth', t => {
  clearProxyEnvironment(t);
  const error = new Error('TLS failed', { cause: Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' }) });
  error.cause.cause = error;
  assert.equal(formatError(error), 'TLS failed; cause: certificate expired (CERT_HAS_EXPIRED)');
  let deep = new Error('omitted');
  for (let n = 5; n >= 0; n--) deep = new Error(`level ${n}`, { cause: deep });
  assert.match(formatError(deep), /level 5$/);
  assert.doesNotMatch(formatError(deep), /omitted/);
});

test('formatError reports only sanitized proxy settings on network errors', t => {
  clearProxyEnvironment(t);
  process.env.NO_PROXY = 'localhost, .internal';
  assert.doesNotMatch(formatError(dnsFailure()), /proxy=/);
  process.env.https_proxy = 'http://user:p%40ss@127.0.0.1:7890/private?token=secret#fragment';
  assert.equal(formatError(dnsFailure()), 'fetch failed; cause: getaddrinfo ENOTFOUND nia-teams.com; proxy=http://127.0.0.1:7890, no_proxy=localhost,.internal');
  assert.equal(formatError(new Error('Invalid input')), 'Invalid input');
  assert.match(formatError(new Error('Agent Bridge heartbeat idle timeout (100ms without incoming frames); reconnecting')), /; proxy=http:\/\/127\.0\.0\.1:7890/);
  assert.match(formatError(new Error('Agent Bridge GET /status (https://nia-teams.com) failed: aborted')), /; proxy=http:\/\/127\.0\.0\.1:7890/);
  delete process.env.https_proxy;
  delete process.env.NO_PROXY;
  process.env.ALL_PROXY = 'socks5h://user:pass@proxy.example:1080';
  assert.match(formatError(dnsFailure()), /; proxy=socks5h:\/\/proxy\.example:1080$/);
});

test('formatError does not add proxy hints to a non-network cause or aggregate', t => {
  clearProxyEnvironment(t);
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
  process.env.NO_PROXY = 'localhost';
  const error = new Error('invalid config', { cause: new Error('missing key') });
  assert.equal(formatError(error), 'invalid config; cause: missing key');
  const fileError = Object.assign(new Error('could not open file'), { code: 'ENOENT', syscall: 'open' });
  assert.doesNotMatch(formatError(new AggregateError([fileError], 'validation failed')), /proxy=/);
});

test('formatError redacts credential-bearing URLs, headers and labeled tokens across the error tree', () => {
  const cause = Object.assign(new Error('Authorization: Bearer inner-secret\n"access_token": "inner-token"'), { hostname: 'https://user:pass@host.example?plain=hidden' });
  const error = new Error('connect wss://person:private@gateway.example/ws?access=outer-token\n /join/invite-secret', { cause });
  const line = formatError(error);
  assert.match(line, /^connect wss:\/\/gateway\.example\/ws \/join\/\[redacted\]; cause:/);
  assert.match(line, /Authorization: \[redacted\] "access_token": \[redacted\]/);
  assert.doesNotMatch(line, /[\r\n]|person|private|user:pass|hidden|outer-token|inner-secret|inner-token|invite-secret/);
});

test('requestJson wraps fetch failures with method, path and origin while preserving the cause', async t => {
  clearProxyEnvironment(t);
  const original = dnsFailure();
  t.mock.method(globalThis, 'fetch', async () => { throw original; });
  await assert.rejects(requestJson('https://nia-teams.com', '/api/agent-bridge/lease?authorization=secret', {}, undefined, { Authorization: 'Bearer secret' }), error => {
    assert.equal(error.cause, original);
    assert.equal(formatError(error), 'Agent Bridge POST /api/agent-bridge/lease (https://nia-teams.com) failed: fetch failed; cause: getaddrinfo ENOTFOUND nia-teams.com');
    return true;
  });
});

test('requestJson retains an abort or timeout reason and labels bodyless requests GET', async t => {
  clearProxyEnvironment(t);
  const reason = new DOMException('Test timeout', 'TimeoutError');
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    options.signal.throwIfAborted();
    assert.fail('expected an aborted signal');
  });
  await assert.rejects(requestJson('https://nia-teams.com', '/status?reference=private', undefined, AbortSignal.abort(reason)), error => {
    assert.equal(error.cause, reason);
    assert.equal(formatError(error), 'Agent Bridge GET /status (https://nia-teams.com) failed: Test timeout');
    return true;
  });
});

test('requestJson leaves non-2xx BridgeHttpError behavior unchanged', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  await assert.rejects(requestJson('https://nia-teams.com', '/status?reference=private'), error =>
    error instanceof BridgeHttpError && error.status === 403 && error.message === 'Agent Bridge /status returned HTTP 403');
});
