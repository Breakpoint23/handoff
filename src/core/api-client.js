export class HandoffApiClient {
  constructor({ serverUrl, runnerToken = '', fetchImpl = fetch }) {
    this.serverUrl = String(serverUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '');
    this.runnerToken = String(runnerToken || '').trim();
    this.fetch = fetchImpl;
  }

  async request(apiPath, { method = 'GET', body = null, headers: extraHeaders = null, signal = undefined } = {}) {
    const headers = extraHeaders && typeof extraHeaders === 'object' ? { ...extraHeaders } : {};
    if (this.runnerToken) headers.Authorization = `Bearer ${this.runnerToken}`;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const res = await this.fetch(`${this.serverUrl}${apiPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status} on ${method} ${apiPath}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }
}

export function isTransientRequestError(err) {
  if (!err) return false;
  const status = Number(err.status || 0);
  if ([408, 429, 502, 503, 504].includes(status)) return true;
  if (!status) {
    const msg = String(err.message || err.cause?.code || '').toLowerCase();
    if (
      msg.includes('fetch failed') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('etimedout') ||
      msg.includes('eai_again') ||
      msg.includes('socket') ||
      msg.includes('network')
    ) {
      return true;
    }
  }
  return false;
}

export async function requestWithRetry(
  fn,
  {
    maxAttempts = 12,
    baseDelayMs = 1500,
    maxDelayMs = 8000,
    sleepFn = (ms) =>
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
      }),
    onRetry = null,
  } = {}
) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientRequestError(err)) {
        throw err;
      }
      const delayMs = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(1.5, attempt - 1)));
      if (typeof onRetry === 'function') {
        onRetry({ attempt, maxAttempts: attempts, delayMs, error: err });
      }
      await sleepFn(delayMs);
    }
  }
  throw lastErr;
}
