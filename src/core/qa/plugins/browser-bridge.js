import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { discoverQaBrowser } from '../browser-setup.js';
import { resolveConfinedPath } from '../manifest.js';
import {
  MAX_QA_OUTPUT_BYTES,
  parsePinnedBaseUrl,
  resolvePinnedPath,
  redactAndBoundText,
} from './http-fuzzer.js';

export const QA_VIEWPORT_PRESETS = Object.freeze({
  desktop: Object.freeze({ width: 1440, height: 900 }),
  tablet: Object.freeze({ width: 768, height: 1024 }),
  mobile: Object.freeze({ width: 390, height: 844 }),
});

const ALLOWED_COLOR_SCHEMES = new Set(['light', 'dark']);
const ALLOWED_BROWSER_ACTIONS = new Set([
  'click',
  'fill',
  'type',
  'press',
  'select',
  'check',
  'uncheck',
  'hover',
  'focus',
  'wait_for_selector',
  'set_viewport',
  'set_color_scheme',
  'reload',
  'back',
]);

const DEFAULT_BROWSER_TIMEOUT_MS = 15_000;
const MAX_TELEMETRY_ITEMS = 30;

function resolveViewportPreset(name = 'desktop') {
  const key = String(name || 'desktop').trim().toLowerCase();
  if (!Object.hasOwn(QA_VIEWPORT_PRESETS, key)) {
    throw new Error(
      `Unsupported viewport preset "${name}". Supported: ${Object.keys(QA_VIEWPORT_PRESETS).join(', ')}.`
    );
  }
  return { name: key, ...QA_VIEWPORT_PRESETS[key] };
}

function resolveColorScheme(scheme = 'light') {
  const key = String(scheme || 'light').trim().toLowerCase();
  if (!ALLOWED_COLOR_SCHEMES.has(key)) {
    throw new Error(`Unsupported colorScheme "${scheme}". Supported: light, dark.`);
  }
  return key;
}

function sanitizeScreenshotFilename(rawName, viewportName, colorScheme, seq) {
  const raw = String(rawName || '').trim();
  if (raw) {
    if (
      raw.includes('\0') ||
      raw.includes('/') ||
      raw.includes('\\') ||
      raw.includes('..') ||
      path.isAbsolute(raw)
    ) {
      throw new Error(
        `Invalid screenshot name "${raw}": path separators and traversal segments are forbidden.`
      );
    }
  }
  const stem = raw
    .replace(/\.png$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const safeStem = stem || `qa-${viewportName}-${colorScheme}-${seq}`;
  return `${safeStem}.png`;
}

async function defaultLoadPlaywright(playwrightCorePath, fsImpl = fs) {
  if (!playwrightCorePath || !fsImpl.existsSync(playwrightCorePath)) {
    return null;
  }
  const pkgPath = path.join(playwrightCorePath, 'package.json');
  try {
    const req = createRequire(fsImpl.existsSync(pkgPath) ? pkgPath : import.meta.url);
    return req(playwrightCorePath);
  } catch {
    const indexMjs = path.join(playwrightCorePath, 'index.mjs');
    const indexJs = path.join(playwrightCorePath, 'index.js');
    const entry = fsImpl.existsSync(indexMjs) ? indexMjs : indexJs;
    if (!fsImpl.existsSync(entry)) return null;
    return import(pathToFileURL(entry).href);
  }
}

/**
 * Origin-pinned Playwright/Chromium QA bridge.
 *
 * Security invariants:
 * - Pins every navigation and network request strictly to `HANDOFF_QA_BASE_URL` (`http://127.0.0.1:<port>`).
 * - Registers a catch-all `context.route(...)` interceptor before any navigation to hard-abort off-origin requests
 *   and inspect same-origin 3xx redirects (`route.fetch({ maxRedirects: 0 })`) to block off-origin redirects.
 * - Confines all PNG screenshots strictly inside `HANDOFF_QA_TEMP_DIR` via realpath verification.
 * - Degrades gracefully with a structured capability notice when Chromium or `playwright-core` is absent.
 */
export function createQaBrowserBridge({
  baseUrl = '',
  tempDir = '',
  env = process.env,
  loadPlaywrightFn = null,
  discoverBrowserFn = discoverQaBrowser,
  fsImpl = fs,
  budget = null,
  timeoutMs = DEFAULT_BROWSER_TIMEOUT_MS,
} = {}) {
  let browser = null;
  let context = null;
  let page = null;
  let activeOrigin = '';
  let screenshotSeq = 0;

  const telemetry = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedResponses: [],
    cspViolations: [],
    blockedRequests: [],
  };

  const pushBounded = (arr, item) => {
    if (arr.length < MAX_TELEMETRY_ITEMS) {
      arr.push(item);
    }
  };

  const drainTelemetry = async () => {
    if (page && typeof page.evaluate === 'function') {
      try {
        const csp = await page.evaluate(() => {
          const list = Array.isArray(globalThis.__handoffQaCspViolations)
            ? globalThis.__handoffQaCspViolations.splice(0, 30)
            : [];
          return list;
        });
        if (Array.isArray(csp)) {
          for (const entry of csp) {
            pushBounded(telemetry.cspViolations, {
              violatedDirective: redactAndBoundText(entry?.violatedDirective || '', 128).text,
              effectiveDirective: redactAndBoundText(entry?.effectiveDirective || '', 128).text,
              blockedURI: redactAndBoundText(entry?.blockedURI || '', 256).text,
            });
          }
        }
      } catch {
        // Page may be navigating or mock page may not implement evaluate
      }
    }

    const snapshot = {
      consoleErrors: telemetry.consoleErrors.splice(0),
      consoleWarnings: telemetry.consoleWarnings.splice(0),
      pageErrors: telemetry.pageErrors.splice(0),
      failedResponses: telemetry.failedResponses.splice(0),
      cspViolations: telemetry.cspViolations.splice(0),
      blockedRequests: telemetry.blockedRequests.splice(0),
    };
    return snapshot;
  };

  const close = async () => {
    const p = page;
    const ctx = context;
    const br = browser;
    page = null;
    context = null;
    browser = null;
    activeOrigin = '';

    for (const handle of [p, ctx, br]) {
      if (handle && typeof handle.close === 'function') {
        try {
          await handle.close();
        } catch {
          // Best-effort cleanup
        }
      }
    }
  };

  const ensureSession = async () => {
    const pinned = parsePinnedBaseUrl(baseUrl);
    if (page && context && browser && activeOrigin === pinned.origin) {
      return { available: true, pinned, page, context, browser };
    }

    const discovery = discoverBrowserFn({ env, fsImpl });
    if (!discovery || !discovery.available) {
      return {
        available: false,
        source: discovery?.source || 'none',
        reason: discovery?.detail || 'No host QA Chromium runtime found.',
        hint:
          discovery?.hint ||
          'Run `handoff setup-qa-browser` (or set HANDOFF_QA_BROWSER_WS_ENDPOINT for a Docker sidecar).',
      };
    }

    const pwPath =
      discovery.playwrightCorePath ||
      (discovery.browserDir
        ? path.join(discovery.browserDir, 'node_modules', 'playwright-core')
        : '');

    let pw;
    try {
      pw =
        typeof loadPlaywrightFn === 'function'
          ? await loadPlaywrightFn(pwPath, discovery)
          : await defaultLoadPlaywright(pwPath, fsImpl);
    } catch (err) {
      return {
        available: false,
        source: 'playwright-load-error',
        reason: `Failed to load playwright-core from ${pwPath || '(unset)'}: ${err?.message || err}`,
        hint: 'Run `handoff setup-qa-browser` to install host-level playwright-core.',
      };
    }

    const chromium = pw?.chromium || pw?.default?.chromium;
    if (!chromium) {
      return {
        available: false,
        source: 'missing-playwright-core',
        reason: `playwright-core is not available at ${pwPath || '(unset)'}.`,
        hint: 'Run `handoff setup-qa-browser` to install host-level playwright-core.',
      };
    }

    let launchedBrowser = null;
    let createdContext = null;
    let createdPage = null;
    try {
      if (discovery.source === 'ws-endpoint') {
        launchedBrowser = await chromium.connect(discovery.wsEndpoint);
      } else if (discovery.source === 'custom-chromium') {
        launchedBrowser = await chromium.launch({
          headless: true,
          executablePath: discovery.chromiumPath,
        });
      } else {
        // Managed Chromium directory: launch via PLAYWRIGHT_BROWSERS_PATH (never pass dir as executablePath)
        const launchEnv = {
          ...env,
          ...(discovery.browsersPath ? { PLAYWRIGHT_BROWSERS_PATH: discovery.browsersPath } : {}),
        };
        launchedBrowser = await chromium.launch({
          headless: true,
          env: launchEnv,
        });
      }

      createdContext = await launchedBrowser.newContext({
        viewport: { ...QA_VIEWPORT_PRESETS.desktop },
        colorScheme: 'light',
      });

      // Register origin-pinning route interceptor BEFORE any navigation or page creation
      await createdContext.route('**/*', async (route) => {
        const req = route.request();
        const reqUrl = String(req?.url?.() || '');
        if (reqUrl === 'about:blank') {
          await route.continue();
          return;
        }
        let parsedReq;
        try {
          parsedReq = new URL(reqUrl);
        } catch {
          pushBounded(telemetry.blockedRequests, {
            url: redactAndBoundText(reqUrl, 256).text,
            reason: 'invalid-url',
          });
          await route.abort('blockedbyclient');
          return;
        }

        if (parsedReq.origin !== pinned.origin) {
          pushBounded(telemetry.blockedRequests, {
            url: redactAndBoundText(reqUrl, 256).text,
            reason: 'off-origin-request',
          });
          await route.abort('blockedbyclient');
          return;
        }

        const headersObj = (typeof req.headers === 'function' ? req.headers() : {}) || {};
        const acceptHeader = String(headersObj.accept || headersObj.Accept || '').toLowerCase();
        if (acceptHeader.includes('text/event-stream')) {
          await route.continue();
          return;
        }

        if (typeof route.fetch === 'function') {
          try {
            const response = await route.fetch({ maxRedirects: 0 });
            const status = typeof response.status === 'function' ? response.status() : 0;
            if (status >= 300 && status < 400) {
              const resHeaders =
                (typeof response.headers === 'function' ? response.headers() : {}) || {};
              const location = String(resHeaders.location || resHeaders.Location || '');
              if (location) {
                let redirectTarget;
                try {
                  redirectTarget = new URL(location, reqUrl);
                } catch {
                  redirectTarget = null;
                }
                if (!redirectTarget || redirectTarget.origin !== pinned.origin) {
                  pushBounded(telemetry.blockedRequests, {
                    url: redactAndBoundText(reqUrl, 256).text,
                    location: redactAndBoundText(location, 256).text,
                    reason: 'cross-origin-redirect',
                  });
                  await route.abort('blockedbyclient');
                  return;
                }
              }
            }
            await route.fulfill({ response });
            return;
          } catch {
            await route.abort('failed');
            return;
          }
        }

        await route.continue();
      });

      if (typeof createdContext.addInitScript === 'function') {
        await createdContext.addInitScript(() => {
          globalThis.__handoffQaCspViolations = [];
          globalThis.addEventListener?.('securitypolicyviolation', (ev) => {
            if (globalThis.__handoffQaCspViolations.length < 50) {
              globalThis.__handoffQaCspViolations.push({
                violatedDirective: String(ev?.violatedDirective || ''),
                effectiveDirective: String(ev?.effectiveDirective || ''),
                blockedURI: String(ev?.blockedURI || ''),
              });
            }
          });
        });
      }

      createdPage = await createdContext.newPage();

      createdPage.on?.('console', (msg) => {
        const type = String(msg?.type?.() || '').toLowerCase();
        const text = redactAndBoundText(msg?.text?.() || '', 512).text;
        if (type === 'error') {
          pushBounded(telemetry.consoleErrors, text);
        } else if (type === 'warning') {
          pushBounded(telemetry.consoleWarnings, text);
        }
      });

      createdPage.on?.('pageerror', (err) => {
        pushBounded(telemetry.pageErrors, redactAndBoundText(err?.message || String(err), 512).text);
      });

      createdPage.on?.('response', (res) => {
        const status = typeof res?.status === 'function' ? res.status() : 0;
        if (status >= 400) {
          pushBounded(telemetry.failedResponses, {
            status,
            url: redactAndBoundText(res?.url?.() || '', 256).text,
          });
        }
      });

      browser = launchedBrowser;
      context = createdContext;
      page = createdPage;
      activeOrigin = pinned.origin;

      return { available: true, pinned, page, context, browser };
    } catch (err) {
      for (const handle of [createdPage, createdContext, launchedBrowser]) {
        if (handle && typeof handle.close === 'function') {
          await handle.close().catch(() => {});
        }
      }
      throw err;
    }
  };

  const navigate = async ({
    path: reqPath = '/',
    waitUntil = 'domcontentloaded',
    viewport = '',
    colorScheme = '',
  } = {}) => {
    const resolved = resolvePinnedPath(baseUrl, reqPath);
    const session = await ensureSession();
    if (!session.available) return session;

    if (viewport) {
      const preset = resolveViewportPreset(viewport);
      await session.page.setViewportSize({ width: preset.width, height: preset.height });
    }
    if (colorScheme) {
      const scheme = resolveColorScheme(colorScheme);
      await session.page.emulateMedia({ colorScheme: scheme });
    }

    const res = await session.page.goto(resolved.url, {
      waitUntil,
      timeout: timeoutMs,
    });
    const finalUrl = String(session.page.url?.() || resolved.url);
    if (finalUrl !== 'about:blank') {
      const parsedFinal = new URL(finalUrl);
      if (parsedFinal.origin !== session.pinned.origin) {
        throw new Error(`Navigation escaped pinned origin ${session.pinned.origin} -> ${parsedFinal.origin}`);
      }
    }

    const title = typeof session.page.title === 'function' ? await session.page.title() : '';
    const status = res && typeof res.status === 'function' ? res.status() : 0;
    const stepTelemetry = await drainTelemetry();

    return {
      available: true,
      ok: true,
      path: reqPath,
      url: resolved.url,
      finalUrl,
      status,
      title: redactAndBoundText(title, 256).text,
      telemetry: stepTelemetry,
    };
  };

  const snapshot = async ({ selector = 'body' } = {}) => {
    parsePinnedBaseUrl(baseUrl);
    const session = await ensureSession();
    if (!session.available) return session;

    const targetSelector = String(selector || 'body').trim() || 'body';
    const rawSnapshot = await session.page
      .locator(targetSelector)
      .ariaSnapshot({ timeout: timeoutMs });
    const bounded = redactAndBoundText(rawSnapshot, MAX_QA_OUTPUT_BYTES);
    const stepTelemetry = await drainTelemetry();

    return {
      available: true,
      ok: true,
      url: String(session.page.url?.() || ''),
      selector: targetSelector,
      snapshot: bounded.text,
      truncated: bounded.truncated,
      telemetry: stepTelemetry,
    };
  };

  const action = async ({
    type,
    selector = '',
    value = '',
    key = '',
    viewport = '',
    colorScheme = '',
  } = {}) => {
    parsePinnedBaseUrl(baseUrl);
    const normalizedType = String(type || '').trim().toLowerCase();
    if (!ALLOWED_BROWSER_ACTIONS.has(normalizedType)) {
      throw new Error(
        `Unsupported browser action "${type}". Allowed: ${Array.from(ALLOWED_BROWSER_ACTIONS).join(', ')}.`
      );
    }

    const session = await ensureSession();
    if (!session.available) return session;

    const remainingBudget =
      budget && typeof budget.consume === 'function' ? budget.consume('browserAction') : null;

    const requireSelector = () => {
      const sel = String(selector || '').trim();
      if (!sel) throw new Error(`Browser action "${normalizedType}" requires a CSS/ARIA selector.`);
      return sel;
    };

    switch (normalizedType) {
      case 'click':
        await session.page.locator(requireSelector()).click({ timeout: timeoutMs });
        break;
      case 'fill':
        await session.page.locator(requireSelector()).fill(String(value ?? ''), { timeout: timeoutMs });
        break;
      case 'type':
        await session.page.locator(requireSelector()).pressSequentially(String(value ?? ''), {
          timeout: timeoutMs,
        });
        break;
      case 'press':
        if (selector) {
          await session.page.locator(requireSelector()).press(String(key || value || 'Enter'), {
            timeout: timeoutMs,
          });
        } else {
          await session.page.keyboard.press(String(key || value || 'Enter'));
        }
        break;
      case 'select':
        await session.page.locator(requireSelector()).selectOption(String(value ?? ''), {
          timeout: timeoutMs,
        });
        break;
      case 'check':
        await session.page.locator(requireSelector()).check({ timeout: timeoutMs });
        break;
      case 'uncheck':
        await session.page.locator(requireSelector()).uncheck({ timeout: timeoutMs });
        break;
      case 'hover':
        await session.page.locator(requireSelector()).hover({ timeout: timeoutMs });
        break;
      case 'focus':
        await session.page.locator(requireSelector()).focus({ timeout: timeoutMs });
        break;
      case 'wait_for_selector':
        await session.page.locator(requireSelector()).waitFor({ timeout: timeoutMs });
        break;
      case 'set_viewport': {
        const preset = resolveViewportPreset(viewport || value || 'desktop');
        await session.page.setViewportSize({ width: preset.width, height: preset.height });
        break;
      }
      case 'set_color_scheme': {
        const scheme = resolveColorScheme(colorScheme || value || 'light');
        await session.page.emulateMedia({ colorScheme: scheme });
        break;
      }
      case 'reload':
        await session.page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
        break;
      case 'back':
        await session.page.goBack({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
        break;
      default:
        throw new Error(`Unsupported browser action "${normalizedType}".`);
    }

    const stepTelemetry = await drainTelemetry();
    return {
      available: true,
      ok: true,
      type: normalizedType,
      url: String(session.page.url?.() || ''),
      telemetry: stepTelemetry,
      ...(remainingBudget !== null ? { remainingBrowserActions: remainingBudget } : {}),
    };
  };

  const screenshot = async ({
    name = '',
    viewport = 'desktop',
    colorScheme = 'light',
    fullPage = false,
  } = {}) => {
    parsePinnedBaseUrl(baseUrl);
    if (!tempDir || typeof tempDir !== 'string') {
      throw new Error('HANDOFF_QA_TEMP_DIR is required for qa_browser_screenshot.');
    }

    const preset = resolveViewportPreset(viewport);
    const scheme = resolveColorScheme(colorScheme);
    const filename = sanitizeScreenshotFilename(name, preset.name, scheme, screenshotSeq + 1);

    const session = await ensureSession();
    if (!session.available) return session;

    const remainingBudget =
      budget && typeof budget.consume === 'function' ? budget.consume('screenshot') : null;

    screenshotSeq += 1;
    const confined = resolveConfinedPath(tempDir, filename, {
      mustExist: false,
      allowDirectory: false,
      allowFile: true,
      label: 'screenshot path',
      fsImpl,
    });
    if (!confined.ok) {
      throw new Error(confined.error);
    }

    await session.page.setViewportSize({ width: preset.width, height: preset.height });
    await session.page.emulateMedia({ colorScheme: scheme });
    await session.page.screenshot({
      path: confined.resolvedPath,
      fullPage: Boolean(fullPage),
      type: 'png',
      timeout: timeoutMs,
    });

    const stepTelemetry = await drainTelemetry();
    return {
      available: true,
      ok: true,
      path: confined.resolvedPath,
      filename,
      viewport: preset.name,
      dimensions: { width: preset.width, height: preset.height },
      colorScheme: scheme,
      fullPage: Boolean(fullPage),
      telemetry: stepTelemetry,
      ...(remainingBudget !== null ? { remainingScreenshots: remainingBudget } : {}),
    };
  };

  return {
    navigate,
    snapshot,
    action,
    screenshot,
    close,
  };
}
