import {
  MAX_QA_OUTPUT_BYTES,
  resolvePinnedPath,
  sanitizeRequestHeaders,
  redactHeaders,
  redactAndBoundText,
} from './http-fuzzer.js';

const DEFAULT_SSE_TIMEOUT_MS = 4_000;
const MIN_SSE_TIMEOUT_MS = 200;
const MAX_SSE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_EVENTS = 3;
const MAX_ALLOWED_EVENTS = 20;
const MAX_STREAM_READ_BYTES = 32 * 1024;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseSseBlock(rawBlock) {
  const lines = rawBlock.split(/\r?\n/);
  let event = 'message';
  let id = '';
  let retry = '';
  const dataLines = [];
  const errors = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith(':')) continue; // SSE comment / keep-alive
    const colon = line.indexOf(':');
    if (colon === -1) {
      errors.push(`Line missing ":" separator: ${redactAndBoundText(line, 120).text}`);
      continue;
    }
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') event = value || 'message';
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id') id = value;
    else if (field === 'retry') retry = value;
    else errors.push(`Unknown SSE field "${field}"`);
  }

  const data = dataLines.join('\n');
  return {
    frame:
      dataLines.length > 0 || id || event !== 'message' || retry
        ? {
            event,
            ...(id ? { id } : {}),
            ...(retry ? { retry } : {}),
            data: redactAndBoundText(data, 512).text,
          }
        : null,
    errors,
  };
}

function getHeaderValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) return String(v ?? '');
  }
  return '';
}

async function collectSseAttempt({
  url,
  origin,
  headers,
  timeoutMs,
  maxEvents,
  fetchFn,
}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (timer.unref) timer.unref();

  const started = Date.now();
  const frames = [];
  const framingErrors = [];
  let bytesRead = 0;
  let abortedMidStream = false;

  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    const status = res.status;
    const contentType = getHeaderValue(res.headers, 'content-type');
    const isEventStream = contentType.toLowerCase().includes('text/event-stream');

    if (status >= 300 && status < 400) {
      const loc = getHeaderValue(res.headers, 'location');
      let crossOriginRedirect = false;
      if (loc) {
        try {
          crossOriginRedirect = new URL(loc, url).origin !== origin;
        } catch {
          crossOriginRedirect = true;
        }
      }
      await res.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status,
        contentType,
        isEventStream,
        headers: redactHeaders(res.headers),
        crossOriginRedirect,
        redirectLocation: redactAndBoundText(loc, 512).text,
        frames,
        framingErrors: ['SSE endpoint returned redirect (not followed).'],
        abortedMidStream: false,
        timedOut: false,
        elapsedMs: Date.now() - started,
      };
    }

    if (status !== 200 || !res.body) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status,
        contentType,
        isEventStream,
        headers: redactHeaders(res.headers),
        crossOriginRedirect: false,
        frames,
        framingErrors: status !== 200 ? [`Unexpected HTTP status ${status}`] : ['Empty SSE body'],
        abortedMidStream: false,
        timedOut: false,
        elapsedMs: Date.now() - started,
      };
    }

    let buf = '';
    const consumeBuffer = (flush = false) => {
      let sepMatch;
      while ((sepMatch = /\r?\n\r?\n/.exec(buf)) !== null) {
        const block = buf.slice(0, sepMatch.index);
        buf = buf.slice(sepMatch.index + sepMatch[0].length);
        if (!block.trim()) continue;
        const parsed = parseSseBlock(block);
        if (parsed.errors.length > 0) framingErrors.push(...parsed.errors);
        if (parsed.frame) frames.push(parsed.frame);
        if (frames.length >= maxEvents) {
          return true;
        }
      }
      if (flush && buf.trim()) {
        const parsed = parseSseBlock(buf);
        if (parsed.errors.length > 0) framingErrors.push(...parsed.errors);
        if (parsed.frame) frames.push(parsed.frame);
        framingErrors.push('Trailing SSE frame lacked blank-line delimiter before stream end/abort.');
        buf = '';
      }
      return false;
    };

    const reader =
      typeof res.body.getReader === 'function' ? res.body.getReader() : null;
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            consumeBuffer(true);
            break;
          }
          if (!value) continue;
          const chunkBuf = Buffer.isBuffer(value) ? value : Buffer.from(value);
          bytesRead += chunkBuf.length;
          buf += chunkBuf.toString('utf8');
          const reachedMax = consumeBuffer(false);
          if (reachedMax || bytesRead >= MAX_STREAM_READ_BYTES) {
            abortedMidStream = true;
            controller.abort();
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          abortedMidStream = true;
        } else {
          framingErrors.push(redactAndBoundText(err?.message || String(err), 256).text);
        }
      } finally {
        reader.releaseLock?.();
      }
    } else if (Symbol.asyncIterator in res.body) {
      try {
        for await (const chunk of res.body) {
          const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytesRead += chunkBuf.length;
          buf += chunkBuf.toString('utf8');
          if (consumeBuffer(false) || bytesRead >= MAX_STREAM_READ_BYTES) {
            abortedMidStream = true;
            controller.abort();
            break;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          abortedMidStream = true;
        } else {
          framingErrors.push(redactAndBoundText(err?.message || String(err), 256).text);
        }
      }
    }

    return {
      ok: status === 200 && isEventStream,
      status,
      contentType,
      isEventStream,
      headers: redactHeaders(res.headers),
      crossOriginRedirect: false,
      frames,
      framingErrors: framingErrors.slice(0, 20),
      abortedMidStream,
      timedOut,
      bytesRead,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      contentType: '',
      isEventStream: false,
      headers: {},
      crossOriginRedirect: false,
      frames,
      framingErrors: [redactAndBoundText(err?.message || String(err), 256).text],
      abortedMidStream: controller.signal.aborted,
      timedOut,
      bytesRead,
      elapsedMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe a pinned loopback SSE endpoint: verifies `text/event-stream`, framing, mid-stream abort,
 * and reconnect resilience.
 */
export async function runSseProbe({
  baseUrl,
  path: reqPath = '/api/events',
  headers = {},
  timeoutMs = DEFAULT_SSE_TIMEOUT_MS,
  maxEvents = DEFAULT_MAX_EVENTS,
  testReconnect = true,
  budget = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const resolved = resolvePinnedPath(baseUrl, reqPath);
  const remainingBudget =
    budget && typeof budget.consume === 'function' ? budget.consume('sse') : null;

  const effectiveTimeout = clampInt(timeoutMs, MIN_SSE_TIMEOUT_MS, MAX_SSE_TIMEOUT_MS, DEFAULT_SSE_TIMEOUT_MS);
  const effectiveMaxEvents = clampInt(maxEvents, 1, MAX_ALLOWED_EVENTS, DEFAULT_MAX_EVENTS);
  const baseHeaders = {
    ...sanitizeRequestHeaders(headers),
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
  };

  const first = await collectSseAttempt({
    url: resolved.url,
    origin: resolved.origin,
    headers: baseHeaders,
    timeoutMs: effectiveTimeout,
    maxEvents: effectiveMaxEvents,
    fetchFn,
  });

  let reconnect = { attempted: false, ok: false, status: 0, error: '' };
  if (testReconnect !== false && first.status === 200) {
    const lastId = [...first.frames].reverse().find((f) => f.id)?.id || '';
    const reconnectHeaders = {
      ...baseHeaders,
      ...(lastId ? { 'Last-Event-ID': lastId } : {}),
    };
    const second = await collectSseAttempt({
      url: resolved.url,
      origin: resolved.origin,
      headers: reconnectHeaders,
      timeoutMs: Math.min(effectiveTimeout, 2_500),
      maxEvents: 1,
      fetchFn,
    });
    reconnect = {
      attempted: true,
      ok: second.status === 200 && second.isEventStream,
      status: second.status,
      framesReceived: second.frames.length,
      error: second.ok ? '' : second.framingErrors[0] || `HTTP ${second.status}`,
    };
  }

  const boundedSampleFrames = first.frames.slice(0, 10);
  const sampleSerialized = redactAndBoundText(JSON.stringify(boundedSampleFrames), MAX_QA_OUTPUT_BYTES);

  return {
    ok: first.ok && (!reconnect.attempted || reconnect.ok),
    path: reqPath,
    url: resolved.url,
    status: first.status,
    contentType: first.contentType,
    isEventStream: first.isEventStream,
    crossOriginRedirect: Boolean(first.crossOriginRedirect),
    ...(first.redirectLocation ? { redirectLocation: first.redirectLocation } : {}),
    framesReceived: first.frames.length,
    sampleFrames: sampleSerialized.truncated ? boundedSampleFrames.slice(0, 3) : boundedSampleFrames,
    framingErrors: first.framingErrors,
    abortedMidStream: first.abortedMidStream,
    timedOut: first.timedOut,
    elapsedMs: first.elapsedMs,
    reconnect,
    ...(remainingBudget !== null ? { remainingSseProbes: remainingBudget } : {}),
  };
}
