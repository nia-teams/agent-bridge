export function mcpHttp(config, { method = 'POST', rawBody, body, url = config.url } = {}) {
  return fetch(url, {
    method,
    headers: {
      ...Object.fromEntries(config.headers.map(({ name, value }) => [name, value])),
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify({ jsonrpc: '2.0', ...body })),
    redirect: 'error', signal: AbortSignal.timeout(3000),
  });
}
