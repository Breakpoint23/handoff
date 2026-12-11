import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TOOL_ROOT = path.resolve(__dirname, '../..');

export function getConfigPath() {
  if (process.env.HANDOFF_CONFIG_PATH) {
    return path.resolve(process.env.HANDOFF_CONFIG_PATH);
  }
  return path.join(TOOL_ROOT, '.handoff-config.json');
}

export function getDefaultConfig() {
  return {
    dataDir: process.env.HANDOFF_DATA_DIR
      ? path.resolve(process.env.HANDOFF_DATA_DIR)
      : path.join(TOOL_ROOT, 'data'),
    port: Number(process.env.HANDOFF_PORT || 3456),
    githubRepo: process.env.HANDOFF_GITHUB_REPO || '',
    githubToken: process.env.HANDOFF_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '',
    defaultBranch: process.env.HANDOFF_DEFAULT_BRANCH || 'main',
    autoCommit: true,
    autoPush: false,
    auth: {
      username: process.env.HANDOFF_AUTH_USER || 'admin',
      passwordHash: process.env.HANDOFF_AUTH_PASSWORD_HASH || '',
      sessionSecret: process.env.HANDOFF_SESSION_SECRET || '',
    },
    projectPaths: {},
    watcher: {
      intervalSeconds: 30,
      maxConcurrency: 2,
      mode: 'auto',
      model: '',
      researchModel: 'flash',
      reviewModel: 'flash',
      timeoutSeconds: 0,
    },
  };
}

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function loadConfig() {
  const defaults = getDefaultConfig();
  const cfgPath = getConfigPath();
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      fileCfg = {};
    }
  }
  const merged = {
    ...defaults,
    ...fileCfg,
    auth: {
      ...(defaults.auth || {}),
      ...(fileCfg.auth || {}),
    },
    projectPaths: {
      ...(defaults.projectPaths || {}),
      ...(fileCfg.projectPaths || {}),
    },
    watcher: {
      ...(defaults.watcher || {}),
      ...(fileCfg.watcher || {}),
    },
  };
  // Environment overrides take precedence when explicitly provided
  if (process.env.HANDOFF_DATA_DIR) merged.dataDir = path.resolve(expandHome(process.env.HANDOFF_DATA_DIR));
  else merged.dataDir = path.resolve(TOOL_ROOT, expandHome(merged.dataDir || 'data'));

  if (process.env.HANDOFF_GITHUB_REPO) merged.githubRepo = process.env.HANDOFF_GITHUB_REPO;
  if (process.env.HANDOFF_GITHUB_TOKEN || process.env.GITHUB_TOKEN) {
    merged.githubToken = process.env.HANDOFF_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  }
  if (process.env.HANDOFF_PORT) merged.port = Number(process.env.HANDOFF_PORT);
  if (process.env.HANDOFF_AUTH_USER) merged.auth.username = process.env.HANDOFF_AUTH_USER;
  if (process.env.HANDOFF_AUTH_PASSWORD_HASH) {
    merged.auth.passwordHash = process.env.HANDOFF_AUTH_PASSWORD_HASH;
  }
  if (process.env.HANDOFF_SESSION_SECRET) {
    merged.auth.sessionSecret = process.env.HANDOFF_SESSION_SECRET;
  }
  return merged;
}

export function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    ...current,
    ...partial,
    auth:
      partial.auth !== undefined
        ? { ...(current.auth || {}), ...(partial.auth || {}) }
        : { ...(current.auth || {}) },
    projectPaths:
      partial.projectPaths !== undefined
        ? { ...(partial.projectPaths || {}) }
        : { ...(current.projectPaths || {}) },
    watcher:
      partial.watcher !== undefined
        ? { ...(current.watcher || {}), ...(partial.watcher || {}) }
        : { ...(current.watcher || {}) },
  };
  if (partial.dataDir !== undefined) {
    next.dataDir = path.resolve(TOOL_ROOT, expandHome(partial.dataDir));
  }
  if (next.projectPaths && typeof next.projectPaths === 'object') {
    const normalizedPaths = {};
    for (const [slug, dirPath] of Object.entries(next.projectPaths)) {
      if (dirPath && String(dirPath).trim()) {
        normalizedPaths[slug] = path.resolve(expandHome(String(dirPath).trim()));
      }
    }
    next.projectPaths = normalizedPaths;
  }
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

export function sanitizeConfigForClient(cfg) {
  return {
    dataDir: cfg.dataDir,
    port: cfg.port,
    githubRepo: cfg.githubRepo || '',
    hasGithubToken: Boolean(cfg.githubToken),
    githubTokenPreview: cfg.githubToken
      ? `${cfg.githubToken.slice(0, 4)}...${cfg.githubToken.slice(-4)}`
      : '',
    defaultBranch: cfg.defaultBranch || 'main',
    autoCommit: Boolean(cfg.autoCommit),
    autoPush: Boolean(cfg.autoPush),
    authEnabled: Boolean(cfg.auth && cfg.auth.passwordHash),
    authUsername: (cfg.auth && cfg.auth.username) || 'admin',
    projectPaths: cfg.projectPaths || {},
    watcher: cfg.watcher || {
      intervalSeconds: 30,
      maxConcurrency: 2,
      mode: 'auto',
      model: '',
      researchModel: 'flash',
      reviewModel: 'flash',
      timeoutSeconds: 0,
    },
  };
}
