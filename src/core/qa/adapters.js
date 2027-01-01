import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  SUPPORTED_QA_ADAPTERS,
  isDeniedQaEnvVar,
  resolveConfinedPath,
  validateQaManifest,
} from './manifest.js';

const ADAPTER_SET = new Set(SUPPORTED_QA_ADAPTERS);

const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function isInsideDir(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

function resolveConfinedVenv(realRoot, { fsImpl = fs, source = 'repo-venv' } = {}) {
  const venvPath = path.join(realRoot, '.venv');
  if (!fsImpl.existsSync(venvPath)) {
    return null;
  }

  let realVenv;
  try {
    realVenv = fsImpl.realpathSync(venvPath);
  } catch {
    return null;
  }
  if (!isInsideDir(realRoot, realVenv)) {
    return null;
  }

  const venvBinPath = path.join(realVenv, 'bin');
  if (!fsImpl.existsSync(venvBinPath)) {
    return null;
  }

  let realVenvBin;
  try {
    realVenvBin = fsImpl.realpathSync(venvBinPath);
  } catch {
    return null;
  }
  if (!isInsideDir(realRoot, realVenvBin)) {
    return null;
  }

  for (const binName of ['python', 'python3']) {
    const candidate = path.join(realVenvBin, binName);
    if (!fsImpl.existsSync(candidate)) continue;
    try {
      const st = fsImpl.statSync(candidate);
      if (!st.isFile()) continue;
      if (process.platform !== 'win32' && typeof fsImpl.accessSync === 'function') {
        fsImpl.accessSync(candidate, fs.constants.X_OK);
      }
      return {
        executable: candidate,
        source,
        venvDir: realVenv,
        venvBinDir: realVenvBin,
      };
    } catch {
      // Try next candidate or fall back
    }
  }

  return null;
}

function resolveVerifiedGitCommonDir(realDir, { fsImpl = fs, execFileSyncFn = execFileSync } = {}) {
  if (!realDir || typeof execFileSyncFn !== 'function') return '';
  try {
    const raw = String(
      execFileSyncFn('git', ['-C', realDir, 'rev-parse', '--git-common-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }) || ''
    ).trim();
    if (!raw) return '';
    return fsImpl.realpathSync(path.resolve(realDir, raw));
  } catch {
    return '';
  }
}

/**
 * Safely resolve the Python interpreter for a repository.
 * Auto-detects repo-local `.venv/bin/python` (or `python3`) while confining `.venv` and `.venv/bin`
 * inside `repoRoot` via `realpathSync` (allowing the Python binary itself to symlink to system Python,
 * as standard Python venvs do).
 * When running inside a linked Git worktree without its own `.venv`, optionally checks `fallbackVenvRoot`
 * ONLY after verifying both roots share the exact same canonical `git rev-parse --git-common-dir`,
 * enforcing the same `realpathSync` confinement inside `fallbackVenvRoot`. Falls back to `python3`.
 */
export function resolvePythonExecutable(
  repoRoot,
  { fsImpl = fs, fallbackVenvRoot = '', execFileSyncFn = execFileSync } = {}
) {
  if (!repoRoot || typeof repoRoot !== 'string' || !fsImpl.existsSync(repoRoot)) {
    return { executable: 'python3', source: 'system', venvDir: '', venvBinDir: '' };
  }

  let realRoot;
  try {
    realRoot = fsImpl.realpathSync(path.resolve(repoRoot));
  } catch {
    return { executable: 'python3', source: 'system', venvDir: '', venvBinDir: '' };
  }

  const localVenv = resolveConfinedVenv(realRoot, { fsImpl, source: 'repo-venv' });
  if (localVenv) {
    return localVenv;
  }

  if (fallbackVenvRoot && typeof fallbackVenvRoot === 'string' && fsImpl.existsSync(fallbackVenvRoot)) {
    let realFallback = '';
    try {
      realFallback = fsImpl.realpathSync(path.resolve(fallbackVenvRoot));
    } catch {
      realFallback = '';
    }
    if (realFallback && realFallback !== realRoot) {
      const rootCommonDir = resolveVerifiedGitCommonDir(realRoot, { fsImpl, execFileSyncFn });
      const fallbackCommonDir = resolveVerifiedGitCommonDir(realFallback, { fsImpl, execFileSyncFn });
      if (rootCommonDir && fallbackCommonDir && rootCommonDir === fallbackCommonDir) {
        const fallbackVenv = resolveConfinedVenv(realFallback, {
          fsImpl,
          source: 'worktree-fallback-venv',
        });
        if (fallbackVenv) {
          return fallbackVenv;
        }
      }
    }
  }

  return { executable: 'python3', source: 'system', venvDir: '', venvBinDir: '' };
}

/**
 * Build an allowlist-only child environment stripped of host secrets and dangerous loader variables.
 */
export function buildSanitizedQaEnv({
  hostEnv = process.env,
  manifestEnv = {},
  port = 0,
  host = '127.0.0.1',
  tempDir = '',
  tempDataEnvVar = '',
  portEnvVar = 'PORT',
  hostEnvVar = 'HOST',
  venvBinDir = '',
} = {}) {
  const basePath = String(hostEnv?.PATH || '/usr/local/bin:/usr/bin:/bin');
  const effectivePath = venvBinDir ? `${venvBinDir}${path.delimiter}${basePath}` : basePath;

  // Apply manifest env first so sandbox-enforced binding and /tmp isolation vars can never be clobbered.
  const env = {};
  for (const [k, v] of Object.entries(manifestEnv || {})) {
    if (isDeniedQaEnvVar(k)) {
      throw new Error(`Manifest env var "${k}" is denied by QA sandbox policy.`);
    }
    env[k] = String(v);
  }

  env.PATH = effectivePath;
  env.LANG = String(hostEnv?.LANG || 'C.UTF-8');
  env.TZ = String(hostEnv?.TZ || 'UTC');
  env.TERM = 'dumb';
  env.NO_COLOR = '1';
  env.HANDOFF_QA_SANDBOX = '1';
  env.HOST = String(host || '127.0.0.1');
  env.PORT = String(port || 0);

  if (hostEnv?.LC_ALL) {
    env.LC_ALL = String(hostEnv.LC_ALL);
  }

  if (tempDir) {
    env.HOME = tempDir;
    env.TMPDIR = tempDir;
    env.TMP = tempDir;
    env.TEMP = tempDir;
    env.XDG_CONFIG_HOME = path.join(tempDir, '.xdg', 'config');
    env.XDG_CACHE_HOME = path.join(tempDir, '.xdg', 'cache');
    env.XDG_DATA_HOME = path.join(tempDir, '.xdg', 'data');
  }

  if (portEnvVar && portEnvVar !== 'PORT' && !isDeniedQaEnvVar(portEnvVar)) {
    env[portEnvVar] = String(port || 0);
  }
  if (hostEnvVar && hostEnvVar !== 'HOST' && !isDeniedQaEnvVar(hostEnvVar)) {
    env[hostEnvVar] = String(host || '127.0.0.1');
  }
  if (tempDataEnvVar && tempDir) {
    if (isDeniedQaEnvVar(tempDataEnvVar)) {
      throw new Error(`tempDataEnvVar "${tempDataEnvVar}" is denied by QA sandbox policy.`);
    }
    env[tempDataEnvVar] = tempDir;
  }

  return env;
}

/**
 * Build an allowlisted, `shell: false` launch specification for any supported QA adapter.
 */
export function buildAdapterLaunchSpec({
  manifest,
  repoRoot,
  fallbackVenvRoot = '',
  port = 0,
  host = '127.0.0.1',
  tempDir = '',
  hostEnv = process.env,
  fsImpl = fs,
  execFileSyncFn = execFileSync,
  checkFilesExist = true,
}) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    throw new Error('repoRoot is required to build a QA adapter launch spec.');
  }

  const realRoot = fsImpl.realpathSync(path.resolve(repoRoot));
  const validated = validateQaManifest(manifest, { repoRoot: realRoot, checkFilesExist, fsImpl });
  if (!validated.ok) {
    throw new Error(`Invalid QA manifest: ${validated.errors.join('; ')}`);
  }
  const m = validated.manifest;
  const adapter = m.runtime.adapter;
  if (!ADAPTER_SET.has(adapter)) {
    throw new Error(`Unsupported QA adapter: "${adapter}".`);
  }

  const loopbackHost = '127.0.0.1';
  if (host && host !== loopbackHost) {
    throw new Error(`QA sandbox must bind strictly to 127.0.0.1 (got "${host}").`);
  }

  if (adapter === 'node-http') {
    const confined = resolveConfinedPath(realRoot, m.runtime.entry, {
      mustExist: checkFilesExist,
      allowDirectory: false,
      allowFile: true,
      label: 'runtime.entry',
      fsImpl,
    });
    if (!confined.ok) throw new Error(confined.error);

    const env = buildSanitizedQaEnv({
      hostEnv,
      manifestEnv: m.env,
      port,
      host: loopbackHost,
      tempDir,
      tempDataEnvVar: m.tempDataEnvVar,
      portEnvVar: m.runtime.portEnvVar,
      hostEnvVar: m.runtime.hostEnvVar,
    });

    return {
      kind: 'process',
      adapter,
      command: process.execPath,
      args: [confined.resolvedPath],
      cwd: realRoot,
      env,
      shell: false,
      host: loopbackHost,
      port,
    };
  }

  if (adapter === 'python-uvicorn') {
    const py = resolvePythonExecutable(realRoot, { fsImpl, fallbackVenvRoot, execFileSyncFn });
    const args = ['-m', 'uvicorn', m.runtime.entry];
    if (m.runtime.factory === true) {
      args.push('--factory');
    }
    args.push('--host', loopbackHost, '--port', String(port));

    const env = buildSanitizedQaEnv({
      hostEnv,
      manifestEnv: m.env,
      port,
      host: loopbackHost,
      tempDir,
      tempDataEnvVar: m.tempDataEnvVar,
      portEnvVar: m.runtime.portEnvVar,
      hostEnvVar: m.runtime.hostEnvVar,
      venvBinDir: py.venvBinDir,
    });

    return {
      kind: 'process',
      adapter,
      command: py.executable,
      args,
      cwd: realRoot,
      env,
      shell: false,
      host: loopbackHost,
      port,
      pythonSource: py.source,
    };
  }

  if (adapter === 'python-module') {
    const py = resolvePythonExecutable(realRoot, { fsImpl, fallbackVenvRoot, execFileSyncFn });
    const args = ['-m', m.runtime.entry, '--host', loopbackHost, '--port', String(port)];

    const env = buildSanitizedQaEnv({
      hostEnv,
      manifestEnv: m.env,
      port,
      host: loopbackHost,
      tempDir,
      tempDataEnvVar: m.tempDataEnvVar,
      portEnvVar: m.runtime.portEnvVar,
      hostEnvVar: m.runtime.hostEnvVar,
      venvBinDir: py.venvBinDir,
    });

    return {
      kind: 'process',
      adapter,
      command: py.executable,
      args,
      cwd: realRoot,
      env,
      shell: false,
      host: loopbackHost,
      port,
      pythonSource: py.source,
    };
  }

  if (adapter === 'mcp-stdio') {
    let command;
    let args;
    let pythonSource = '';
    let venvBinDir = '';

    if (m.runtime.module) {
      const py = resolvePythonExecutable(realRoot, { fsImpl, fallbackVenvRoot, execFileSyncFn });
      command = py.executable;
      args = ['-m', m.runtime.module];
      pythonSource = py.source;
      venvBinDir = py.venvBinDir;
    } else {
      const confined = resolveConfinedPath(realRoot, m.runtime.entry, {
        mustExist: checkFilesExist,
        allowDirectory: false,
        allowFile: true,
        label: 'runtime.entry',
        fsImpl,
      });
      if (!confined.ok) throw new Error(confined.error);

      if (/\.py$/i.test(confined.resolvedPath)) {
        const py = resolvePythonExecutable(realRoot, { fsImpl, fallbackVenvRoot, execFileSyncFn });
        command = py.executable;
        args = [confined.resolvedPath];
        pythonSource = py.source;
        venvBinDir = py.venvBinDir;
      } else {
        command = process.execPath;
        args = [confined.resolvedPath];
      }
    }

    const env = buildSanitizedQaEnv({
      hostEnv,
      manifestEnv: m.env,
      port: 0,
      host: loopbackHost,
      tempDir,
      tempDataEnvVar: m.tempDataEnvVar,
      venvBinDir,
    });

    return {
      kind: 'mcp-stdio',
      adapter,
      command,
      args,
      cwd: realRoot,
      env,
      shell: false,
      ...(pythonSource ? { pythonSource } : {}),
    };
  }

  // static-dir
  const confinedDir = resolveConfinedPath(realRoot, m.runtime.dir, {
    mustExist: checkFilesExist,
    allowDirectory: true,
    allowFile: false,
    label: 'runtime.dir',
    fsImpl,
  });
  if (!confinedDir.ok) throw new Error(confinedDir.error);

  const env = buildSanitizedQaEnv({
    hostEnv,
    manifestEnv: m.env,
    port,
    host: loopbackHost,
    tempDir,
    tempDataEnvVar: m.tempDataEnvVar,
  });

  return {
    kind: 'in-process-static',
    adapter,
    dir: confinedDir.resolvedPath,
    cwd: realRoot,
    env,
    shell: false,
    host: loopbackHost,
    port,
  };
}

/**
 * Built-in loopback static file server for `static-dir` QA sandboxes.
 * Enforces per-request `fs.realpathSync` confinement inside `dir`.
 */
export async function createStaticDirServer({ dir, host = '127.0.0.1', port = 0 } = {}) {
  if (host !== '127.0.0.1') {
    throw new Error(`static-dir QA server must bind strictly to 127.0.0.1 (got "${host}").`);
  }
  const realDir = fs.realpathSync(path.resolve(dir));
  if (!fs.statSync(realDir).isDirectory()) {
    throw new Error(`static-dir target is not a directory: ${realDir}`);
  }

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname;
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relReq = pathname.replace(/^\/+/, '');
    const candidate = path.resolve(realDir, relReq || '.');
    if (!isInsideDir(realDir, candidate)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let targetPath = candidate;
    try {
      let realTarget = fs.realpathSync(targetPath);
      if (!isInsideDir(realDir, realTarget)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      let stat = fs.statSync(realTarget);
      if (stat.isDirectory()) {
        const idxCandidate = path.join(realTarget, 'index.html');
        if (fs.existsSync(idxCandidate)) {
          realTarget = fs.realpathSync(idxCandidate);
          if (!isInsideDir(realDir, realTarget)) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
            return;
          }
          stat = fs.statSync(realTarget);
        } else {
          // Directory exists without index.html (e.g., freshly scaffolded repo) -> 200 OK empty index
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
          });
          if (method === 'HEAD') res.end();
          else res.end('OK');
          return;
        }
      }

      const ext = path.extname(realTarget).toLowerCase();
      const contentType = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'X-Content-Type-Options': 'nosniff',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(realTarget);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end();
      });
      stream.pipe(res);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
    }
  });

  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    server.once('error', onErr);
    server.listen(port, host, () => {
      server.removeListener('error', onErr);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => resolve());
      }),
  };
}
