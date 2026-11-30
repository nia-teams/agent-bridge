const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const;

/** Keep free-form diagnostics on one line without known credential forms. */
export function diagnosticText(text: string): string {
  return text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)([^\s/?#<>"']*@)/gi, '$1')
    .replace(/\b([a-z][a-z\d+.-]*:\/\/[^\s?#<>"']+)[?#][^\s<>"']*/gi, '$1')
    .replace(/(\/join\/)[A-Za-z0-9_.%-]+/gi, '$1[redacted]')
    .replace(/(\b[\w-]*(?:token|password|passwd|secret|api[_-]?key|authorization|cookie|credential|signature|session[_-]?id|group[_-]?link|lease|pairing[_-]?(?:code|reference))\b["']?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&})\]]+)/gi, '$1[redacted]')
    .replace(/\b(Bearer|Basic)(\s+)[A-Za-z\d+/_.=~-]+/gi, '$1$2[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]')
    .replace(/\s+/g, ' ').trim();
}

function proxyHint(): string | undefined {
  for (const key of proxyKeys) {
    const value = process.env[key];
    if (!value?.trim()) continue;
    try {
      const url = new URL(value.includes('://') ? value : `http://${value}`);
      if (!/^(?:https?|socks[45]h?):$/.test(url.protocol) || !url.host) continue;
      // Rebuild from protocol and host only: no userinfo, path, query, or fragment.
      const hint = `proxy=${url.protocol}//${url.host}`;
      const noProxy = (process.env.NO_PROXY || process.env.no_proxy)?.trim();
      if (!noProxy) return hint;
      const hosts = noProxy.split(',').map(host => host.trim());
      return hosts.every(host => /^[\w.:[\]*%/-]*$/.test(host)) ? `${hint}, no_proxy=${hosts.join(',').slice(0, 300)}` : hint;
    } catch { /* Do not print malformed proxy environment values. */ }
  }
}

function text(value: unknown): string {
  try { return diagnosticText(String(value)); }
  catch { return '<unprintable error>'; }
}

function mentions(message: string, detail: string): boolean {
  const escaped = detail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\w.-])${escaped}(?:$|[^\\w.-])`).test(message);
}

interface DiagnosticFields { message?: unknown; cause?: unknown; code?: unknown; syscall?: unknown; hostname?: unknown; address?: unknown; port?: unknown }

/** Format an error, its causes, and aggregate errors without printing stacks or dumping objects. */
export function formatError(error: unknown): string {
  const seen = new Set<object>();
  const parts: string[] = [];
  const messages = new Set<string>();
  let network = false;
  let remaining = 12;
  function visit(value: unknown, label: string, depth: number): void {
    if (depth > 5 || remaining <= 0) return;
    const fields = value !== null && typeof value === 'object' ? value as DiagnosticFields : undefined;
    if (fields) {
      if (seen.has(fields)) return;
      seen.add(fields);
    }
    remaining--;
    const fullMessage = depth === 0 && !(value instanceof Error) ? text(value)
      : typeof fields?.message === 'string' ? diagnosticText(fields.message) : fields ? '' : text(value);
    const message = fullMessage.length > 350 ? `${fullMessage.slice(0, 349)}…` : fullMessage;
    const code = typeof fields?.code === 'string' ? diagnosticText(fields.code) : '';
    const syscall = typeof fields?.syscall === 'string' ? diagnosticText(fields.syscall) : '';
    const hostname = typeof fields?.hostname === 'string' ? diagnosticText(fields.hostname) : '';
    const address = typeof fields?.address === 'string' ? diagnosticText(fields.address) : '';
    const port = typeof fields?.port === 'number' ? String(fields.port) : '';
    network ||= !!(hostname || address || port
      || /^(?:getaddrinfo|getnameinfo|connect|bind|listen|accept|sendto|recvfrom)$/.test(syscall)
      || /^(?:fetch failed|socket hang up|Unexpected server response: \d{3})$/i.test(message)
      || /^Agent Bridge (?:(?:GET|POST) \S+ \([^)]*\) failed:|disconnected\b|heartbeat idle timeout\b|ready timeout\b)/.test(fullMessage)
      || /^(?:E(?:CONN|HOST|NET|AI_)|ENOTFOUND|ETIMEDOUT|EPIPE|UND_ERR_|CERT_|ERR_(?:TLS_|SSL_|WS_)|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_)/.test(code));
    const endpoint = !address || !port ? address || port
      : mentions(message, `${address}:${port}`) ? '' : `${address.includes(':') ? `[${address}]` : address}:${port}`;
    const details = [code, syscall, hostname, endpoint].filter((item, i, all) => item && !mentions(message, item) && all.indexOf(item) === i).join(' ');
    const redundant = messages.has(message) || [...messages].some(parent => parent.endsWith(`: ${message}`));
    if (message) messages.add(message);
    const summary = [!redundant && message, details && (message && !redundant ? `(${details})` : details)].filter(Boolean).join(' ');
    if (summary) parts.push(`${label}${summary}`);
    if (value instanceof AggregateError) {
      for (let i = 0; i < Math.min(value.errors.length, 4); i++) visit(value.errors[i], `error[${i + 1}]: `, depth + 1);
    }
    if (fields?.cause !== undefined) visit(fields.cause, 'cause: ', depth + 1);
  }
  visit(error, '', 0);
  const hint = network ? proxyHint() : undefined;
  return [parts.join('; ') || '<empty error>', hint].filter(Boolean).join('; ');
}
