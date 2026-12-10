/** Bounded, credential-safe HTTP shared by opt-in connector adapters. */
export class ConnectorError extends Error {
  constructor(readonly code: string, readonly status?: number, readonly retryAt?: number) { super(code); }
}

const MAX_REMOTE_RETRY_MS = 7 * 86_400_000;

function retryAfterAt(header: string | null, now: number): number | undefined {
  if (header === null || header.length > 80) return undefined;
  let value = header.trim();
  let at: number;
  if (/^\d+$/.test(value)) {
    at = now + Number(value) * 1000;
  } else {
    // HTTP also permits the older RFC 850 and asctime forms. Convert them
    // to IMF-fixdate to verify the calendar values and weekday in UTC.
    const old = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
    const asc = /^(\w{3}) (\w{3}) ( \d|\d\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
    if (old) {
      const year = new Date(now).getUTCFullYear();
      let full = year - year % 100 + Number(old[4]);
      if (full > year + 50) full -= 100;
      value = `${old[1]!.slice(0, 3)}, ${old[2]} ${old[3]} ${full} ${old[5]} GMT`;
    } else if (asc) {
      value = `${asc[1]}, ${asc[3]!.trim().padStart(2, '0')} ${asc[2]} ${asc[5]} ${asc[4]} GMT`;
    }
    at = Date.parse(value);
    if (!Number.isFinite(at) || new Date(at).toUTCString() !== value) return undefined;
  }
  return at > now ? Math.min(at, now + MAX_REMOTE_RETRY_MS) : undefined;
}

export function externalUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new ConnectorError('invalid_endpoint'); }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password ||
      !host.includes('.') || host.endsWith('.local') || host.endsWith('.localhost') ||
      /^[\d.]+$/.test(host) || host.includes(':') || url.hash) {
    throw new ConnectorError('invalid_endpoint');
  }
  return url;
}

export async function digest(value: string, algorithm = 'SHA-256'): Promise<string> {
  const bytes = await crypto.subtle.digest(algorithm, new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(v => v.toString(16).padStart(2, '0')).join('');
}

export function requestText(url: string | URL, init: RequestInit = {}, fetcher: typeof fetch = fetch, limit?: number, timeoutMs?: number) {
  return readText(url, init, fetcher, false, limit, timeoutMs);
}

async function readText(url: string | URL, init: RequestInit, fetcher: typeof fetch, checkRetryAfter: boolean,
  limit = 2 * 1024 * 1024, timeoutMs = 15_000): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetcher(externalUrl(String(url)), { ...init, redirect: 'manual', signal: controller.signal });
    reader = response.body?.getReader();
    if (checkRetryAfter && (response.status === 429 || response.status === 503)) {
      throw new ConnectorError('http_error', response.status, retryAfterAt(response.headers.get('Retry-After'), Date.now()));
    }
    if (Number(response.headers.get('content-length')) > limit) throw new ConnectorError('response_too_large');
    let text = '', size = 0;
    const decoder = new TextDecoder();
    while (reader) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new ConnectorError('response_too_large');
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return { response, text };
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    throw new ConnectorError(controller.signal.aborted ? 'timeout' : 'network_error');
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => {});
  }
}

export async function requestJson(url: string | URL, init: RequestInit = {}, fetcher: typeof fetch = fetch): Promise<unknown> {
  const { response, text } = await readText(url, init, fetcher, true);
  if (!response.ok) {
    let code = response.status === 401 || response.status === 403 ? 'authentication_failed' : 'http_error';
    if (response.status === 422) {
      try {
        if (JSON.parse(text)?.error?.code === 'source_history_window_exceeded') code = 'source_history_window_exceeded';
      } catch { /* Other 422 responses retain the generic code. */ }
    }
    throw new ConnectorError(code, response.status);
  }
  try { return JSON.parse(text); } catch { throw new ConnectorError('invalid_response'); }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConnectorError('invalid_response');
  return value as Record<string, unknown>;
}

export function array(value: unknown, limit = 10_000): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > limit) throw new ConnectorError('invalid_response');
  return value.map(object);
}
