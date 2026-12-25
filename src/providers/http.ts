import { UncertainSendError } from './types.js';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type GetToken = (force?: boolean) => Promise<string>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface CallOptions {
  method?: string;
  json?: unknown;
  body?: string | Buffer;
  headers?: Record<string, string>;
  /** Sending mail: never repeat a request whose outcome is unknown. */
  once?: boolean;
}

/** One authorized call. Retries when throttled or on a server error, unless `once`. */
export async function call(getToken: GetToken, url: string, options: CallOptions = {}): Promise<Response> {
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    const token = await getToken();
    const headers: Record<string, string> = { ...options.headers, Authorization: `Bearer ${token}` };
    if (options.json !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        body: options.json !== undefined ? JSON.stringify(options.json) : (options.body as BodyInit | undefined),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      if (options.once) throw new UncertainSendError('No answer from the mail server');
      if (attempt >= 3) throw e;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return res;
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      await getToken(true);
      continue;
    }
    const text = await res.text().catch(() => '');
    if (options.once && res.status >= 500) throw new UncertainSendError(`The mail server answered ${res.status}`);
    const limited = res.status === 429 || (res.status === 403 && /rateLimitExceeded/i.test(text));
    if (!options.once && (limited || res.status >= 500) && attempt < 4) {
      const wait = Number(res.headers.get('retry-after'));
      await sleep(Math.min(wait > 0 ? wait * 1000 : 1000 * 2 ** attempt, 60_000));
      continue;
    }
    let message = `HTTP ${res.status}`;
    try {
      const err = (JSON.parse(text) as { error?: { message?: string } }).error;
      if (err?.message) message += `: ${err.message.slice(0, 300)}`;
    } catch { /* not JSON */ }
    throw new ApiError(res.status, message);
  }
}

export async function callJson<T>(getToken: GetToken, url: string, options?: CallOptions): Promise<T> {
  const text = await (await call(getToken, url, options)).text();
  return (text ? JSON.parse(text) : {}) as T;
}

/** Runs `fn` over the items, at most `limit` at once. */
export async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}
