import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function expandHomeWith(rawPath, homeDir = os.homedir()) {
  const str = String(rawPath || '').trim();
  if (!str) return '';
  if (str === '~') return homeDir;
  if (str.startsWith('~/') || str.startsWith('~\\')) {
    return path.join(homeDir, str.slice(2));
  }
  return str;
}

/**
 * Default host-level directory for managed QA Chromium + playwright-core.
 * Never lives inside `handoff/package.json` or target project repositories.
 */
export function getDefaultQaBrowserDir({ env = process.env, homeDir = os.homedir() } = {}) {
  const custom = String(env?.HANDOFF_QA_BROWSER_DIR || '').trim();
  if (custom) {
    return path.resolve(expandHomeWith(custom, homeDir));
  }
  return path.join(homeDir, '.handoff', 'qa-browser');
}

function findManagedChromiumDir(searchRoots, fsImpl) {
  for (const root of searchRoots) {
    if (!root || !fsImpl.existsSync(root)) continue;
    try {
      const entries = fsImpl.readdirSync(root);
      const match = entries.find((name) => /^chromium(?:_headless_shell)?-/i.test(name));
      if (match) {
        return path.join(root, match);
      }
    } catch {
      // ignore unreadable cache directory
    }
  }
  return '';
}

/**
 * Discover host-level Chromium / Playwright availability in priority order:
 * 1. `HANDOFF_QA_BROWSER_WS_ENDPOINT` (Docker sidecar / remote CDP/Playwright WS)
 * 2. Managed host dir (`HANDOFF_QA_BROWSER_DIR` or `~/.handoff/qa-browser`) with `playwright-core`
 *    + managed Chromium or `HANDOFF_QA_CHROMIUM_PATH`
 * 3. Graceful unavailable diagnostic with setup hint.
 */
export function discoverQaBrowser({
  env = process.env,
  homeDir = os.homedir(),
  fsImpl = fs,
} = {}) {
  const browserDir = getDefaultQaBrowserDir({ env, homeDir });
  const wsEndpoint = String(env?.HANDOFF_QA_BROWSER_WS_ENDPOINT || '').trim();

  if (wsEndpoint) {
    let validWs = false;
    try {
      const parsed = new URL(wsEndpoint);
      validWs = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
    } catch {
      validWs = false;
    }
    if (!validWs) {
      return {
        available: false,
        source: 'invalid-ws-endpoint',
        wsEndpoint,
        browserDir,
        playwrightCorePath: '',
        chromiumPath: '',
        browsersPath: '',
        detail: `Invalid HANDOFF_QA_BROWSER_WS_ENDPOINT "${wsEndpoint}" (must be ws:// or wss://)`,
        hint: 'Set HANDOFF_QA_BROWSER_WS_ENDPOINT to a valid ws:// or wss:// browser endpoint, or unset it and run `handoff setup-qa-browser`.',
      };
    }
    return {
      available: true,
      source: 'ws-endpoint',
      wsEndpoint,
      browserDir,
      playwrightCorePath: '',
      chromiumPath: '',
      browsersPath: '',
      detail: `Remote browser WS endpoint configured (${wsEndpoint})`,
      hint: '',
    };
  }

  const playwrightPkgPath = path.join(browserDir, 'node_modules', 'playwright-core', 'package.json');
  const hasPlaywrightCore = fsImpl.existsSync(playwrightPkgPath);
  const playwrightCorePath = hasPlaywrightCore ? path.dirname(playwrightPkgPath) : '';

  const customChromiumRaw = String(env?.HANDOFF_QA_CHROMIUM_PATH || '').trim();
  const customChromiumPath = customChromiumRaw
    ? path.resolve(expandHomeWith(customChromiumRaw, homeDir))
    : '';
  const hasCustomChromium = Boolean(customChromiumPath && fsImpl.existsSync(customChromiumPath));

  const managedBrowsersRoot = path.join(browserDir, 'browsers');
  const defaultCacheRoot = path.join(homeDir, '.cache', 'ms-playwright');
  const envBrowsersPath = String(env?.PLAYWRIGHT_BROWSERS_PATH || '').trim();
  const managedChromiumDir = findManagedChromiumDir(
    [
      ...(envBrowsersPath && envBrowsersPath !== '0' ? [path.resolve(expandHomeWith(envBrowsersPath, homeDir))] : []),
      managedBrowsersRoot,
      defaultCacheRoot,
    ],
    fsImpl
  );

  if (hasPlaywrightCore && hasCustomChromium) {
    return {
      available: true,
      source: 'custom-chromium',
      wsEndpoint: '',
      browserDir,
      playwrightCorePath,
      chromiumPath: customChromiumPath,
      browsersPath: managedBrowsersRoot,
      detail: `playwright-core (${browserDir}) + custom Chromium (${customChromiumPath})`,
      hint: '',
    };
  }

  if (hasPlaywrightCore && managedChromiumDir) {
    return {
      available: true,
      source: 'managed-dir',
      wsEndpoint: '',
      browserDir,
      playwrightCorePath,
      chromiumPath: managedChromiumDir,
      browsersPath: path.dirname(managedChromiumDir),
      detail: `Managed playwright-core + Chromium (${managedChromiumDir})`,
      hint: '',
    };
  }

  if (hasPlaywrightCore) {
    return {
      available: false,
      source: 'missing-chromium',
      wsEndpoint: '',
      browserDir,
      playwrightCorePath,
      chromiumPath: customChromiumPath,
      browsersPath: managedBrowsersRoot,
      detail: customChromiumPath
        ? `playwright-core installed in ${browserDir}, but HANDOFF_QA_CHROMIUM_PATH does not exist (${customChromiumPath})`
        : `playwright-core installed in ${browserDir}, but Chromium binary not found`,
      hint: 'Run `handoff setup-qa-browser` to install Chromium (or set HANDOFF_QA_CHROMIUM_PATH).',
    };
  }

  if (hasCustomChromium) {
    return {
      available: false,
      source: 'missing-playwright-core',
      wsEndpoint: '',
      browserDir,
      playwrightCorePath: '',
      chromiumPath: customChromiumPath,
      browsersPath: managedBrowsersRoot,
      detail: `Chromium found at ${customChromiumPath}, but playwright-core is not installed in ${browserDir}`,
      hint: 'Run `handoff setup-qa-browser` to install host-level playwright-core.',
    };
  }

  return {
    available: false,
    source: 'none',
    wsEndpoint: '',
    browserDir,
    playwrightCorePath: '',
    chromiumPath: '',
    browsersPath: managedBrowsersRoot,
    detail: `No host QA Chromium runtime found (checked ${browserDir})`,
    hint: 'Run `handoff setup-qa-browser` (or set HANDOFF_QA_BROWSER_WS_ENDPOINT for a Docker sidecar).',
  };
}

/**
 * Operator command `handoff setup-qa-browser [--with-deps] [--dir <path>]`.
 * Installs `playwright-core` and Chromium strictly inside an isolated host-level directory
 * using `shell: false` and injectable `execFileFn`. Never modifies repo `package.json`.
 */
export async function setupQaBrowser({
  dir = '',
  withDeps = false,
  env = process.env,
  homeDir = os.homedir(),
  fsImpl = fs,
  execFileFn = execFileAsync,
  nodeExecPath = process.execPath,
  timeoutMs = 300_000,
} = {}) {
  const targetDir = dir
    ? path.resolve(expandHomeWith(dir, homeDir))
    : getDefaultQaBrowserDir({ env, homeDir });
  const browsersPath = path.join(targetDir, 'browsers');

  fsImpl.mkdirSync(targetDir, { recursive: true });
  const pkgJsonPath = path.join(targetDir, 'package.json');
  if (!fsImpl.existsSync(pkgJsonPath)) {
    fsImpl.writeFileSync(
      pkgJsonPath,
      `${JSON.stringify({ name: 'handoff-qa-browser', private: true }, null, 2)}\n`,
      'utf8'
    );
  }

  const stepEnv = {
    ...env,
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
  };

  const steps = [];

  // Step 1: Install playwright-core inside isolated host dir
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npmArgs = ['install', '--no-audit', '--no-fund', '--prefix', targetDir, 'playwright-core'];
  try {
    const res = await execFileFn(npmCmd, npmArgs, {
      cwd: targetDir,
      env: stepEnv,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    steps.push({
      step: 'install-playwright-core',
      command: npmCmd,
      args: npmArgs,
      ok: true,
      stdout: String(res?.stdout || '').trim(),
    });
  } catch (err) {
    throw new Error(
      `Failed to install playwright-core in ${targetDir}: ${err?.stderr || err?.message || String(err)}`
    );
  }

  // Step 2: Install Chromium binary via the newly installed playwright-core CLI
  const playwrightCli = path.join(targetDir, 'node_modules', 'playwright-core', 'cli.js');
  const installArgs = withDeps
    ? [playwrightCli, 'install', '--with-deps', 'chromium']
    : [playwrightCli, 'install', 'chromium'];

  try {
    const res = await execFileFn(nodeExecPath, installArgs, {
      cwd: targetDir,
      env: stepEnv,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    steps.push({
      step: 'install-chromium',
      command: nodeExecPath,
      args: installArgs,
      ok: true,
      stdout: String(res?.stdout || '').trim(),
    });
  } catch (err) {
    throw new Error(
      `Failed to install Chromium via playwright-core in ${targetDir}: ${err?.stderr || err?.message || String(err)}`
    );
  }

  return {
    ok: true,
    dir: targetDir,
    browsersPath,
    withDeps: Boolean(withDeps),
    steps,
  };
}
