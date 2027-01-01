import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, getConfigPath, loadConfig, TOOL_ROOT } from './config.js';
import { createPool } from '../db/pool.js';
import { resolveProjectPath, getDefaultRunnerLogsDir } from './runner.js';
import { createDefaultHarnessRegistry, defaultExecCommand } from './harnesses/index.js';
import { normalizeServerUrl } from './pairing.js';
import { resolveSecurityProfile, MIN_HARDENED_SECRET_LENGTH } from './hardening.js';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_LOG_MAX_FILES,
  listPrunableBranches,
  inspectLogsHygiene,
  inspectLegacyDataDir,
} from './git-hygiene.js';
import { inspectRepoWorktrees } from './worktree-manager.js';
import { normalizeWorktreeSettings } from './worktree-policy.js';
import { QA_MANIFEST_REL_PATH, loadQaManifest } from './qa/manifest.js';
import { compileFunctionalityTree } from './qa/functionality-tree.js';
import { computeTreeCompleteness } from './qa/tree-discovery.js';
import { resolvePythonExecutable } from './qa/adapters.js';
import { discoverQaBrowser } from './qa/browser-setup.js';
import { buildQaCoverageMatrix, buildQaCoverageSummary } from './qa/coverage.js';

/**
 * `handoff doctor` Diagnostics Engine (FEAT-020).
 *
 * Verifies:
 * 1. Node.js runtime version (>= 22)
 * 2. Local config file & secret hygiene
 * 3. Server reachability & DB health (/api/health)
 * 4. Direct PostgreSQL reachability (when DATABASE_URL is configured locally)
 * 5. Runner Bearer token auth (/api/projects)
 * 6. Git CLI & author identity
 * 7. SSH key / GitHub SSH auth
 * 8. GitHub CLI (`gh`) installation & auth
 * 9. All detected AI harnesses (AGY, OpenCode, Gemini CLI, Claude Code, Codex CLI, custom)
 * 10. Mapped repository health (existence, valid git repo, branch, remote, cleanliness)
 */

const HARNESS_AUTH_HINTS = {
  agy: 'Run `agy auth login` or verify `~/.gemini/antigravity-cli/` credentials.',
  opencode: 'Run `opencode auth login` or export a provider API key (e.g. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`).',
  gemini: 'Run `gemini` to sign in interactively or export `GEMINI_API_KEY`.',
  claude: 'Run `claude` to sign in or export `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`.',
  codex: 'Run `codex login` or export `OPENAI_API_KEY` / `CODEX_API_KEY`.',
};

function parseMajorVersion(ver) {
  const m = String(ver || '').replace(/^v/i, '').match(/^(\d+)/);
  return m ? Number(m[1]) : 0;
}

function formatByteSize(bytes = 0) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchWithTimeout(fetchFn, url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function defaultDbCheck(databaseUrl) {
  const pool = createPool(databaseUrl);
  try {
    await pool.query('SELECT 1');
    return { ok: true };
  } finally {
    await pool.end().catch(() => {});
  }
}

export async function runDoctor({
  config = null,
  configPath = null,
  nodeVersion = process.versions.node,
  fetchFn = globalThis.fetch,
  execFn = defaultExecCommand,
  fsImpl = fs,
  env = process.env,
  homeDir = os.homedir(),
  dbCheckFn = defaultDbCheck,
  registry = null,
  skipSsh = false,
  timeoutMs = 5000,
  logsDir = null,
  toolRoot = TOOL_ROOT,
  nowFn = () => Date.now(),
} = {}) {
  const cfg = config || loadConfig();
  const cfgPath = configPath || getConfigPath();
  const checks = [];

  // 1. Node.js version
  const nodeMajor = parseMajorVersion(nodeVersion);
  checks.push({
    id: 'node',
    label: 'Node.js Runtime',
    status: nodeMajor >= 22 ? 'pass' : 'fail',
    detail: `v${String(nodeVersion || 'unknown').replace(/^v/i, '')}`,
    hint: nodeMajor >= 22 ? '' : 'Handoff v2 requires Node.js 22 or newer.',
  });

  // 2. Local config & permissions
  const serverUrl = normalizeServerUrl(cfg.serverUrl || '');
  const hasConfigFile = fsImpl.existsSync(cfgPath);
  let configStatus = 'pass';
  let configDetail = hasConfigFile ? `${cfgPath}` : `No local config file (using env/defaults)`;
  let configHint = '';

  if (hasConfigFile) {
    try {
      const stat = fsImpl.statSync(cfgPath);
      if (process.platform !== 'win32' && typeof stat.mode === 'number' && (stat.mode & 0o077) !== 0) {
        configStatus = 'warn';
        configDetail = `${cfgPath} (permissions too open)`;
        configHint = `Run \`chmod 600 ${cfgPath}\` so runner tokens are not readable by other local users.`;
      }
    } catch {
      // Ignore stat error on custom mock fs
    }
  }
  if (!serverUrl) {
    configStatus = 'fail';
    configDetail = 'HANDOFF_SERVER_URL is not configured';
    configHint = 'Run `handoff setup` or `handoff pair <token> --url <server-url>`.';
  }
  checks.push({
    id: 'config',
    label: 'Configuration',
    status: configStatus,
    detail: `${configDetail}${cfg.runnerToken ? ' · runner token set' : ' · runner token empty'}`,
    hint: configHint,
  });

  // 3. Server reachability & server-side DB health
  let serverReachable = false;
  let serverHealthData = null;
  if (!serverUrl) {
    checks.push({
      id: 'server',
      label: 'Server & DB Health',
      status: 'fail',
      detail: 'Skipped (serverUrl missing)',
      hint: 'Set HANDOFF_SERVER_URL or run `handoff setup`.',
    });
  } else {
    try {
      const res = await fetchWithTimeout(fetchFn, `${serverUrl}/api/health`, { method: 'GET' }, timeoutMs);
      const data = await res.json().catch(() => ({}));
      serverHealthData = data;
      if (res.ok && data.ok) {
        serverReachable = true;
        checks.push({
          id: 'server',
          label: 'Server & DB Health',
          status: 'pass',
          detail: `${serverUrl} reachable (v${data.version || '2.0.0'}, auth=${data.authEnabled ? 'on' : 'off'}, db=ok)`,
          hint: '',
        });
      } else {
        checks.push({
          id: 'server',
          label: 'Server & DB Health',
          status: 'fail',
          detail: `${serverUrl} returned HTTP ${res.status}${data.ok === false ? ' (database unhealthy)' : ''}`,
          hint: 'Verify the Handoff server and PostgreSQL container are running (`docker compose ps`).',
        });
      }
    } catch (err) {
      checks.push({
        id: 'server',
        label: 'Server & DB Health',
        status: 'fail',
        detail: `Cannot reach ${serverUrl}: ${err?.message || String(err)}`,
        hint: 'Check HANDOFF_SERVER_URL, firewall/Tailscale/Caddy routing, and server logs.',
      });
    }
  }

  // 4. Direct PostgreSQL reachability (when DATABASE_URL is configured locally)
  if (cfg.databaseUrl) {
    try {
      const dbRes = await dbCheckFn(cfg.databaseUrl);
      const ok = dbRes === true || dbRes?.ok === true;
      checks.push({
        id: 'database',
        label: 'Local Database (DATABASE_URL)',
        status: ok ? 'pass' : 'fail',
        detail: ok ? 'PostgreSQL SELECT 1 succeeded' : dbRes?.error || 'PostgreSQL probe failed',
        hint: ok ? '' : 'Verify DATABASE_URL credentials and PostgreSQL container health.',
      });
    } catch (err) {
      checks.push({
        id: 'database',
        label: 'Local Database (DATABASE_URL)',
        status: 'fail',
        detail: `PostgreSQL connection failed: ${err?.message || String(err)}`,
        hint: 'Ensure PostgreSQL is running and DATABASE_URL is valid.',
      });
    }
  } else {
    checks.push({
      id: 'database',
      label: 'Local Database (DATABASE_URL)',
      status: 'pass',
      detail: 'Not set locally (runner-only host; DB checked via server /api/health)',
      hint: '',
    });
  }

  // 5. Runner token authentication + fetch remote projects
  let remoteProjects = [];
  if (!serverReachable) {
    checks.push({
      id: 'runner_auth',
      label: 'Runner Token Auth',
      status: 'fail',
      detail: 'Skipped (server unreachable)',
      hint: 'Fix server reachability first, then re-run `handoff doctor`.',
    });
  } else {
    try {
      const headers = {};
      if (cfg.runnerToken) headers.Authorization = `Bearer ${cfg.runnerToken}`;
      // Strictly verify runner Bearer token via /api/runner/ping (gated even when web auth is off)
      const pingRes = await fetchWithTimeout(
        fetchFn,
        `${serverUrl}/api/runner/ping`,
        { method: 'GET', headers },
        timeoutMs
      );
      const pingData = await pingRes.json().catch(() => ({}));
      if (pingRes.status === 401 || pingRes.status === 403) {
        checks.push({
          id: 'runner_auth',
          label: 'Runner Token Auth',
          status: 'fail',
          detail: `Runner token rejected (HTTP ${pingRes.status}): ${pingData.error || 'Unauthorized'}`,
          hint: 'Generate a pairing token in Web UI -> Runners -> Pair Runner and run `handoff pair <token> --url <url>`.',
        });
      } else {
        const res = await fetchWithTimeout(
          fetchFn,
          `${serverUrl}/api/projects`,
          { method: 'GET', headers },
          timeoutMs
        );
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          remoteProjects = Array.isArray(data.projects) ? data.projects : [];
          const tokenRequired =
            pingRes.ok && typeof pingData.runnerTokenConfigured === 'boolean'
              ? pingData.runnerTokenConfigured
              : Boolean(serverHealthData?.authEnabled);
          checks.push({
            id: 'runner_auth',
            label: 'Runner Token Auth',
            status: cfg.runnerToken || !tokenRequired ? 'pass' : 'warn',
            detail: cfg.runnerToken
              ? `Authenticated (${remoteProjects.length} project(s) visible)`
              : 'Open dev mode (no runner token required)',
            hint:
              !cfg.runnerToken && tokenRequired
                ? 'Configure HANDOFF_RUNNER_TOKEN or pair this runner via `handoff pair`.'
                : '',
          });
        } else if (res.status === 401 || res.status === 403) {
          checks.push({
            id: 'runner_auth',
            label: 'Runner Token Auth',
            status: 'fail',
            detail: `Authentication rejected (HTTP ${res.status}): ${data.error || 'Unauthorized'}`,
            hint: 'Generate a pairing token in Web UI -> Runners -> Pair Runner and run `handoff pair <token> --url <url>`.',
          });
        } else {
          checks.push({
            id: 'runner_auth',
            label: 'Runner Token Auth',
            status: 'fail',
            detail: `Unexpected HTTP ${res.status} from /api/projects`,
            hint: 'Check Handoff server logs for errors.',
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'runner_auth',
        label: 'Runner Token Auth',
        status: 'fail',
        detail: `Auth probe failed: ${err?.message || String(err)}`,
        hint: 'Verify server connectivity and HANDOFF_RUNNER_TOKEN.',
      });
    }
  }

  // 5b. Fetch remote worktree settings, runner dashboard, and open items before repo scan
  let remoteWorktreeSettings = null;
  let remoteParallelWorktreesEnabled = null;
  let remoteMaxRunnerConcurrency = 0;
  let remoteOnlineRunnerCount = 0;
  let remoteDashboard = null;
  let remoteItems = [];
  if (serverReachable) {
    const authHeaders = {};
    if (cfg.runnerToken) authHeaders.Authorization = `Bearer ${cfg.runnerToken}`;
    const safeFetchJson = async (urlPath) => {
      try {
        const res = await fetchWithTimeout(
          fetchFn,
          `${serverUrl}${urlPath}`,
          { method: 'GET', headers: authHeaders },
          timeoutMs
        );
        if (!res.ok) return null;
        return await res.json().catch(() => null);
      } catch {
        return null;
      }
    };
    const [wtData, dashData, itemsData] = await Promise.all([
      safeFetchJson('/api/settings/worktrees'),
      safeFetchJson('/api/runners/dashboard'),
      safeFetchJson('/api/items'),
    ]);
    if (wtData && typeof wtData === 'object') {
      if (wtData.worktreeSettings && typeof wtData.worktreeSettings === 'object') {
        remoteWorktreeSettings = wtData.worktreeSettings;
      }
      if (typeof wtData.parallelWorktreesEnabled === 'boolean') {
        remoteParallelWorktreesEnabled = wtData.parallelWorktreesEnabled;
      }
      if (Number.isFinite(Number(wtData.maxRunnerConcurrency))) {
        remoteMaxRunnerConcurrency = Math.max(0, Math.floor(Number(wtData.maxRunnerConcurrency)));
      }
      if (Number.isFinite(Number(wtData.onlineRunnerCount))) {
        remoteOnlineRunnerCount = Math.max(0, Math.floor(Number(wtData.onlineRunnerCount)));
      }
    }
    if (dashData && typeof dashData === 'object') {
      remoteDashboard =
        dashData.runners && typeof dashData.runners === 'object' && !Array.isArray(dashData.runners)
          ? dashData.runners
          : dashData;
    }
    if (itemsData && Array.isArray(itemsData.items)) {
      remoteItems = itemsData.items;
    }
  }

  const activeSessionIdsByProject = new Map();
  const activeBranchesByProject = new Map();
  const openItemBranchesByProject = new Map();
  const openItemBranchById = new Map();
  const addToProjectSet = (map, slug, value) => {
    const cleanSlug = String(slug || '').trim();
    const cleanVal = String(value || '').trim();
    if (!cleanSlug || !cleanVal) return;
    if (!map.has(cleanSlug)) map.set(cleanSlug, new Set());
    map.get(cleanSlug).add(cleanVal);
  };
  for (const item of remoteItems) {
    const itemStatus = String(item?.status || '').trim().toLowerCase();
    if (itemStatus === 'done' || itemStatus === 'wont_fix') continue;
    const branch = String(item?.code_branch || '').trim();
    if (branch) {
      addToProjectSet(openItemBranchesByProject, item?.project, branch);
      if (item?.id) openItemBranchById.set(String(item.id), branch);
    }
  }
  const activeAndQueuedSessions = [
    ...(Array.isArray(remoteDashboard?.active) ? remoteDashboard.active : []),
    ...(Array.isArray(remoteDashboard?.queued) ? remoteDashboard.queued : []),
  ];
  for (const sess of activeAndQueuedSessions) {
    const projSlug = String(sess?.project || sess?.project_slug || '').trim();
    if (!projSlug) continue;
    if (sess?.id) addToProjectSet(activeSessionIdsByProject, projSlug, sess.id);
    const meta = sess?.metadata && typeof sess.metadata === 'object' ? sess.metadata : {};
    if (meta.worktree_branch) addToProjectSet(activeBranchesByProject, projSlug, meta.worktree_branch);
    if (meta.source_branch) addToProjectSet(activeBranchesByProject, projSlug, meta.source_branch);
    if (sess?.item_id && openItemBranchById.has(String(sess.item_id))) {
      addToProjectSet(activeBranchesByProject, projSlug, openItemBranchById.get(String(sess.item_id)));
    }
  }

  // 6. Git CLI & author identity
  const gitVer = await execFn('git', ['--version'], { timeoutMs, env });
  if (gitVer.code !== 0) {
    checks.push({
      id: 'git',
      label: 'Git CLI',
      status: 'fail',
      detail: 'git not found in PATH',
      hint: 'Install git (`sudo apt install git`) before running Handoff agents.',
    });
  } else {
    const [nameRes, emailRes] = await Promise.all([
      execFn('git', ['config', '--get', 'user.name'], { timeoutMs, env }),
      execFn('git', ['config', '--get', 'user.email'], { timeoutMs, env }),
    ]);
    const gitName = nameRes.code === 0 ? nameRes.stdout.trim() : '';
    const gitEmail = emailRes.code === 0 ? emailRes.stdout.trim() : '';
    const verText = (gitVer.stdout || '').trim().split('\n')[0] || 'git';
    const hasIdentity = Boolean(gitName && gitEmail);
    checks.push({
      id: 'git',
      label: 'Git CLI',
      status: hasIdentity ? 'pass' : 'warn',
      detail: hasIdentity ? `${verText} (${gitName} <${gitEmail}>)` : `${verText} (user.name/user.email not set)`,
      hint: hasIdentity
        ? ''
        : 'Set git identity: `git config --global user.name "Your Name" && git config --global user.email "you@example.com"`.',
    });
  }

  // 7. SSH key / GitHub SSH auth
  const sshDir = path.join(homeDir, '.ssh');
  const keyCandidates = ['id_ed25519', 'id_rsa', 'id_ecdsa'].map((f) => path.join(sshDir, f));
  const hasSshKey = keyCandidates.some((p) => fsImpl.existsSync(p));
  const hasAgent = Boolean(env.SSH_AUTH_SOCK);
  if (skipSsh) {
    checks.push({
      id: 'ssh',
      label: 'SSH Git Auth',
      status: hasSshKey || hasAgent ? 'pass' : 'warn',
      detail: hasSshKey || hasAgent ? 'SSH key/agent present (remote probe skipped)' : 'No SSH key found (remote probe skipped)',
      hint: hasSshKey || hasAgent ? '' : 'Generate a key with `ssh-keygen -t ed25519` or authenticate via `gh auth login`.',
    });
  } else if (!hasSshKey && !hasAgent) {
    checks.push({
      id: 'ssh',
      label: 'SSH Git Auth',
      status: 'warn',
      detail: 'No SSH key found in ~/.ssh and SSH_AUTH_SOCK is unset',
      hint: 'Optional if using `gh` HTTPS auth; otherwise run `ssh-keygen -t ed25519` and add key to GitHub.',
    });
  } else {
    const sshRes = await execFn(
      'ssh',
      ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=5', 'git@github.com'],
      { timeoutMs: Math.max(timeoutMs, 6000), env }
    );
    const combined = `${sshRes.stdout || ''}\n${sshRes.stderr || ''}`.trim();
    const sshAuthed = /successfully authenticated/i.test(combined);
    checks.push({
      id: 'ssh',
      label: 'SSH Git Auth',
      status: sshAuthed ? 'pass' : 'warn',
      detail: sshAuthed
        ? 'Authenticated to github.com via SSH'
        : `SSH key present, but github.com handshake did not authenticate${combined ? ` (${combined.split('\n')[0].slice(0, 80)})` : ''}`,
      hint: sshAuthed ? '' : 'Add your public key to GitHub or use `gh auth login` for HTTPS git operations.',
    });
  }

  // 8. GitHub CLI (`gh`) auth
  const ghVer = await execFn('gh', ['--version'], { timeoutMs, env });
  if (ghVer.code !== 0) {
    checks.push({
      id: 'gh',
      label: 'GitHub CLI (gh)',
      status: 'warn',
      detail: 'gh CLI not installed',
      hint: 'Install GitHub CLI (`https://cli.github.com`) for one-click repo provisioning & PR automation.',
    });
  } else {
    const ghAuth = await execFn('gh', ['auth', 'status'], { timeoutMs, env });
    const verLine = (ghVer.stdout || '').trim().split('\n')[0] || 'gh';
    checks.push({
      id: 'gh',
      label: 'GitHub CLI (gh)',
      status: ghAuth.code === 0 ? 'pass' : 'warn',
      detail: ghAuth.code === 0 ? `${verLine} (authenticated)` : `${verLine} (not logged in)`,
      hint: ghAuth.code === 0 ? '' : 'Run `gh auth login` to enable automated repo creation & PR workflows.',
    });
  }

  // 9. Detected AI Harnesses (all built-ins including Codex & Claude Code + custom harnesses)
  const harnessRegistry =
    registry || createDefaultHarnessRegistry({ overrides: cfg.runner?.harnesses || {} });
  const detectedHarnesses = await harnessRegistry.detectAll({
    overrides: cfg.runner?.harnesses || {},
    execFn,
    env,
    fsImpl,
    defaultHarness: cfg.runner?.harness || 'agy',
  });

  const harnesses = (detectedHarnesses.harnesses || []).map((h) => ({
    id: h.id,
    name: h.name || h.id,
    command: h.command || h.id,
    installed: Boolean(h.installed),
    authenticated: Boolean(h.authenticated),
    version: h.version || '',
    defaultTransport: h.defaultTransport || '',
    modelsCount: Array.isArray(h.models) ? h.models.length : 0,
    status: h.installed ? (h.authenticated ? 'pass' : 'warn') : 'missing',
    hint:
      h.installed && !h.authenticated
        ? HARNESS_AUTH_HINTS[h.id] || `Authenticate ${h.name || h.id} before dispatching runs.`
        : '',
  }));

  const installedHarnesses = harnesses.filter((h) => h.installed);
  const authedHarnesses = installedHarnesses.filter((h) => h.authenticated);
  let harnessCheckStatus = 'fail';
  let harnessDetail = 'No AI harnesses detected in PATH';
  let harnessHint =
    'Install at least one supported CLI harness (agy, claude, codex, opencode, or gemini) and authenticate it.';

  if (authedHarnesses.length > 0) {
    harnessCheckStatus = 'pass';
    harnessDetail = `${authedHarnesses.length} ready (${authedHarnesses.map((h) => h.id).join(', ')}); ${installedHarnesses.length}/${harnesses.length} installed`;
    harnessHint =
      installedHarnesses.length > authedHarnesses.length
        ? `Unauthenticated installed harness(es): ${installedHarnesses
            .filter((h) => !h.authenticated)
            .map((h) => h.id)
            .join(', ')}`
        : '';
  } else if (installedHarnesses.length > 0) {
    harnessCheckStatus = 'warn';
    harnessDetail = `${installedHarnesses.length} installed (${installedHarnesses.map((h) => h.id).join(', ')}), none authenticated`;
    harnessHint = installedHarnesses.map((h) => `${h.id}: ${h.hint}`).filter(Boolean).join(' | ');
  }

  checks.push({
    id: 'harnesses',
    label: 'AI Harnesses',
    status: harnessCheckStatus,
    detail: harnessDetail,
    hint: harnessHint,
  });

  // 10. Mapped Repository Health
  const repoEntriesMap = new Map();
  for (const [slug, mappedPath] of Object.entries(cfg.projectPaths || {})) {
    if (!slug || slug === 'general') continue;
    const expanded = mappedPath ? path.resolve(expandHome(String(mappedPath).trim())) : '';
    repoEntriesMap.set(slug, { slug, path: expanded, source: 'config', project: null });
  }
  for (const proj of remoteProjects) {
    if (!proj?.slug || proj.slug === 'general') continue;
    if (repoEntriesMap.has(proj.slug)) {
      repoEntriesMap.get(proj.slug).project = proj;
      continue;
    }
    const resolved = resolveProjectPath(proj.slug, proj, cfg);
    if (resolved) {
      repoEntriesMap.set(proj.slug, {
        slug: proj.slug,
        path: resolved.path,
        source: resolved.source,
        project: proj,
      });
    } else {
      repoEntriesMap.set(proj.slug, {
        slug: proj.slug,
        path: '',
        source: 'unmapped',
        project: proj,
      });
    }
  }

  const repos = [];
  const effectiveWorktreeRoot = String(
    remoteWorktreeSettings?.worktreeRoot || cfg.runner?.worktreeRoot || ''
  ).trim();
  const worktreesByRepo = [];
  let totalActiveWorktrees = 0;
  let totalStaleWorktrees = 0;
  let totalDirtyOrphanWorktrees = 0;
  for (const entry of repoEntriesMap.values()) {
    if (!entry.path) {
      repos.push({
        slug: entry.slug,
        path: '',
        source: 'unmapped',
        status: 'warn',
        detail: 'Not mapped to a local directory on this host',
        hint: `Run \`handoff map-project ${entry.slug} /path/to/repo\` or provision from the Web UI.`,
      });
      continue;
    }

    const exists = fsImpl.existsSync(entry.path);
    if (!exists) {
      repos.push({
        slug: entry.slug,
        path: entry.path,
        source: entry.source,
        status: 'fail',
        detail: 'Mapped directory does not exist',
        hint: `Create/clone ${entry.path} or update with \`handoff map-project ${entry.slug} <path>\`.`,
      });
      continue;
    }

    const isGitRes = await execFn('git', ['-C', entry.path, 'rev-parse', '--is-inside-work-tree'], {
      timeoutMs,
      env,
    });
    if (isGitRes.code !== 0 || !/^true$/i.test((isGitRes.stdout || '').trim())) {
      repos.push({
        slug: entry.slug,
        path: entry.path,
        source: entry.source,
        status: 'warn',
        detail: 'Directory exists but is not a git repository',
        hint: `Run \`git init\` inside ${entry.path} or map to a git checkout.`,
      });
      continue;
    }

    const [branchRes, statusRes, remoteRes, prunableRes, worktreeInspect] = await Promise.all([
      execFn('git', ['-C', entry.path, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs, env }),
      execFn('git', ['-C', entry.path, 'status', '--porcelain'], { timeoutMs, env }),
      execFn('git', ['-C', entry.path, 'remote', 'get-url', 'origin'], { timeoutMs, env }),
      listPrunableBranches({
        cwd: entry.path,
        targetBranch: entry.project?.default_branch || '',
        execFn,
        timeoutMs,
        env,
      }).catch(() => ({ ok: false, prunable: [] })),
      inspectRepoWorktrees({
        mainRepoCwd: entry.path,
        projectsDir: cfg.projectsDir || '',
        worktreeRoot: effectiveWorktreeRoot,
        projectSlug: entry.slug,
        targetBranch: entry.project?.default_branch || '',
        activeSessionIds: Array.from(activeSessionIdsByProject.get(entry.slug) || []),
        activeBranches: Array.from(activeBranchesByProject.get(entry.slug) || []),
        openItemBranches: Array.from(openItemBranchesByProject.get(entry.slug) || []),
        execFn,
        fsImpl,
        timeoutMs,
        env,
      }),
    ]);

    totalActiveWorktrees += worktreeInspect.activeCount;
    totalStaleWorktrees += worktreeInspect.staleCount;
    totalDirtyOrphanWorktrees += worktreeInspect.dirtyOrphanCount;
    if (
      worktreeInspect.activeCount > 0 ||
      worktreeInspect.staleCount > 0 ||
      worktreeInspect.dirtyOrphanCount > 0
    ) {
      worktreesByRepo.push({
        slug: entry.slug,
        path: entry.path,
        activeCount: worktreeInspect.activeCount,
        staleCount: worktreeInspect.staleCount,
        dirtyOrphanCount: worktreeInspect.dirtyOrphanCount,
        linkedWorktrees: worktreeInspect.linkedWorktrees,
      });
    }

    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : 'unknown';
    const dirtyCount =
      statusRes.code === 0 && statusRes.stdout.trim()
        ? statusRes.stdout.trim().split('\n').filter(Boolean).length
        : 0;
    const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : '';
    const staleMergedCount = prunableRes?.ok ? prunableRes.prunable.length : 0;
    const repoStatus = !remoteUrl ? 'warn' : 'pass';
    const detailParts = [`branch=${branch}`, dirtyCount > 0 ? `${dirtyCount} uncommitted change(s)` : 'clean'];
    if (staleMergedCount > 0) detailParts.push(`${staleMergedCount} stale merged branch(es)`);
    if (remoteUrl) detailParts.push(`origin=${remoteUrl}`);
    else detailParts.push('no origin remote');

    repos.push({
      slug: entry.slug,
      path: entry.path,
      source: entry.source,
      branch,
      dirtyCount,
      staleMergedCount,
      remoteUrl,
      status: repoStatus,
      detail: detailParts.join(' · '),
      hint: remoteUrl ? '' : `Add a git remote if agents should push branches (\`git -C ${entry.path} remote add origin <url>\`).`,
    });
  }

  const failedRepos = repos.filter((r) => r.status === 'fail');
  const warnRepos = repos.filter((r) => r.status === 'warn');
  checks.push({
    id: 'repos',
    label: 'Mapped Repositories',
    status: failedRepos.length > 0 ? 'fail' : warnRepos.length > 0 ? 'warn' : 'pass',
    detail:
      repos.length === 0
        ? 'No mapped repositories yet'
        : `${repos.filter((r) => r.status === 'pass').length}/${repos.length} healthy${warnRepos.length ? `, ${warnRepos.length} warning(s)` : ''}${failedRepos.length ? `, ${failedRepos.length} error(s)` : ''}`,
    hint:
      repos.length === 0
        ? 'Map an existing repo with `handoff map-project <slug> <path>` or create one with `handoff init-project`.'
        : '',
  });

  // 11. Workspace Hygiene (stale merged branches, runner log retention, untracked legacy data/)
  const effectiveLogsDir = logsDir || getDefaultRunnerLogsDir();
  const effectiveRetentionDays =
    cfg.runner?.logRetentionDays !== undefined
      ? cfg.runner.logRetentionDays
      : DEFAULT_LOG_RETENTION_DAYS;
  const effectiveMaxFiles =
    cfg.runner?.logMaxFiles !== undefined ? cfg.runner.logMaxFiles : DEFAULT_LOG_MAX_FILES;

  const logsHygiene = inspectLogsHygiene({
    logsDir: effectiveLogsDir,
    maxAgeDays: effectiveRetentionDays,
    maxFiles: effectiveMaxFiles,
    fsImpl,
    nowFn,
  });
  const legacyDataDir = await inspectLegacyDataDir({
    rootDir: toolRoot,
    execFn,
    fsImpl,
    timeoutMs,
    env,
  });
  const totalStaleMergedBranches = repos.reduce(
    (sum, r) => sum + (Number(r.staleMergedCount) || 0),
    0
  );

  const hygieneHints = [];
  if (totalStaleMergedBranches > 0) {
    hygieneHints.push(
      `Run \`handoff prune-branches --project <slug>\` to preview and \`--apply\` to remove ${totalStaleMergedBranches} stale merged branch(es).`
    );
  }
  if (logsHygiene.prunableCount > 0) {
    hygieneHints.push(
      `${logsHygiene.prunableCount} runner log(s) (${formatByteSize(logsHygiene.prunableBytes || 0)}) exceed retention (${effectiveRetentionDays}d / ${effectiveMaxFiles} files) and will be pruned on next runner tick.`
    );
  } else if (logsHygiene.totalBytes >= 50 * 1024 * 1024) {
    hygieneHints.push(
      `.handoff-logs/ is ${formatByteSize(logsHygiene.totalBytes)}; consider lowering HANDOFF_LOG_RETENTION_DAYS or HANDOFF_LOG_MAX_FILES.`
    );
  }
  if (legacyDataDir.exists && legacyDataDir.untracked) {
    hygieneHints.push(
      `Untracked legacy \`data/\` directory found at ${legacyDataDir.path} (${legacyDataDir.entryCount} item(s)); archive or remove manually once no longer needed.`
    );
  }

  const hygieneParts = [
    `${totalStaleMergedBranches} stale merged branch(es)`,
    `.handoff-logs: ${logsHygiene.sessionLogCount} session log(s) (${formatByteSize(logsHygiene.totalBytes)})`,
  ];
  if (legacyDataDir.exists && legacyDataDir.untracked) {
    hygieneParts.push(`untracked data/ (${legacyDataDir.entryCount} item(s))`);
  }

  checks.push({
    id: 'hygiene',
    label: 'Workspace Hygiene',
    status: hygieneHints.length > 0 ? 'warn' : 'pass',
    detail: hygieneParts.join(' · '),
    hint: hygieneHints.join(' | '),
  });

  // 12. Parallel Git Worktrees (active/stale linked worktrees + runner concurrency mismatch)
  const normalizedWorktreeSettings = normalizeWorktreeSettings(remoteWorktreeSettings || {});
  const dashRunners = Array.isArray(remoteDashboard?.runners) ? remoteDashboard.runners : [];
  const dashOnlineRunners = dashRunners.filter((r) => Boolean(r?.is_online));
  const dashMaxConcurrency =
    dashOnlineRunners.length > 0
      ? Math.max(
          ...dashOnlineRunners.map((r) => {
            const parsed = Number(r?.max_concurrency);
            return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
          })
        )
      : 0;
  const localRunnerConcurrency = Math.max(
    1,
    Math.floor(Number(cfg.runner?.maxConcurrency || 2)) || 2
  );
  const effectiveRunnerConcurrency =
    remoteOnlineRunnerCount > 0 && remoteMaxRunnerConcurrency > 0
      ? remoteMaxRunnerConcurrency
      : dashMaxConcurrency > 0
        ? dashMaxConcurrency
        : localRunnerConcurrency;

  const worktreeMismatches = [];
  for (const [slug, policy] of Object.entries(normalizedWorktreeSettings.byProject || {})) {
    if (policy?.enabled === true && policy.maxParallel >= 2 && policy.maxParallel > effectiveRunnerConcurrency) {
      worktreeMismatches.push({
        project: slug,
        maxParallel: policy.maxParallel,
        runnerConcurrency: effectiveRunnerConcurrency,
      });
    }
  }

  const worktreeDetailParts = [
    `${totalActiveWorktrees} active, ${totalStaleWorktrees} stale${
      totalDirtyOrphanWorktrees > 0 ? `, ${totalDirtyOrphanWorktrees} dirty orphan(s)` : ''
    } linked worktree(s)`,
  ];
  if (remoteParallelWorktreesEnabled === false) {
    worktreeDetailParts.push('server kill-switch disabled');
  }
  if (worktreeMismatches.length > 0) {
    worktreeDetailParts.push(`${worktreeMismatches.length} concurrency mismatch(es)`);
  }

  const worktreeHints = [];
  if (totalStaleWorktrees > 0) {
    worktreeHints.push(
      `${totalStaleWorktrees} stale linked worktree(s) can be cleaned automatically by the runner or removed via \`git worktree remove <path>\`.`
    );
  }
  if (totalDirtyOrphanWorktrees > 0) {
    worktreeHints.push(
      `${totalDirtyOrphanWorktrees} dirty orphaned worktree(s) were preserved; inspect and commit/stash changes before manual removal.`
    );
  }
  if (worktreeMismatches.length > 0) {
    const needed = Math.max(...worktreeMismatches.map((m) => m.maxParallel));
    const pairs = worktreeMismatches
      .map((m) => `${m.project}: maxParallel=${m.maxParallel} > runner=${m.runnerConcurrency}`)
      .join(', ');
    worktreeHints.push(
      `Project maxParallel exceeds runner concurrency (${pairs}). Set HANDOFF_CONCURRENCY or --concurrency >= ${needed} on your host runner.`
    );
  }

  checks.push({
    id: 'worktrees',
    label: 'Parallel Worktrees',
    status:
      totalStaleWorktrees > 0 || totalDirtyOrphanWorktrees > 0 || worktreeMismatches.length > 0
        ? 'warn'
        : 'pass',
    detail: worktreeDetailParts.join(' · '),
    hint: worktreeHints.join(' | '),
  });

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    total: checks.length,
  };
  const overallStatus = summary.fail > 0 ? 'fail' : summary.warn > 0 ? 'warn' : 'pass';

  return {
    ok: summary.fail === 0,
    status: overallStatus,
    timestamp: new Date().toISOString(),
    serverUrl,
    defaultHarness: detectedHarnesses.defaultHarness,
    summary,
    checks,
    harnesses,
    repos,
    hygiene: {
      totalStaleMergedBranches,
      logs: logsHygiene,
      legacyDataDir,
    },
    worktrees: {
      activeCount: totalActiveWorktrees,
      staleCount: totalStaleWorktrees,
      dirtyOrphanCount: totalDirtyOrphanWorktrees,
      mismatches: worktreeMismatches,
      byRepo: worktreesByRepo,
    },
  };
}

function statusIcon(status) {
  if (status === 'pass') return '✓';
  if (status === 'warn') return '!';
  if (status === 'missing') return '·';
  return '✗';
}

export function formatDoctorReport(report) {
  const lines = [
    'Handoff v2 Doctor — System & Runner Diagnostics',
    '===============================================',
    '',
  ];

  for (const check of report.checks || []) {
    lines.push(`  [${statusIcon(check.status)}] ${check.label.padEnd(28)} ${check.detail}`);
    if (check.hint) {
      lines.push(`      ↳ ${check.hint}`);
    }
  }

  if (Array.isArray(report.harnesses) && report.harnesses.length > 0) {
    lines.push('', 'Detected AI Harnesses:');
    for (const h of report.harnesses) {
      const state = !h.installed
        ? 'not installed'
        : h.authenticated
          ? `ready${h.version ? ` (${h.version})` : ''} · ${h.defaultTransport || 'stream-json'} · ${h.modelsCount} models`
          : `installed${h.version ? ` (${h.version})` : ''}, not authenticated`;
      lines.push(`  [${statusIcon(h.status)}] ${h.id.padEnd(12)} ${h.name.padEnd(16)} ${state}`);
      if (h.hint) {
        lines.push(`      ↳ ${h.hint}`);
      }
    }
  }

  if (Array.isArray(report.repos) && report.repos.length > 0) {
    lines.push('', 'Mapped Repositories:');
    for (const r of report.repos) {
      const loc = r.path ? `${r.path} (${r.source})` : '(unmapped)';
      lines.push(`  [${statusIcon(r.status)}] ${r.slug.padEnd(16)} ${loc}`);
      lines.push(`      ${r.detail}`);
      if (r.hint) {
        lines.push(`      ↳ ${r.hint}`);
      }
    }
  }

  const wt = report.worktrees;
  if (
    wt &&
    (wt.activeCount > 0 ||
      wt.staleCount > 0 ||
      wt.dirtyOrphanCount > 0 ||
      (Array.isArray(wt.mismatches) && wt.mismatches.length > 0))
  ) {
    lines.push('', 'Parallel Worktrees:');
    for (const entry of wt.byRepo || []) {
      const entryStatus = entry.staleCount > 0 || entry.dirtyOrphanCount > 0 ? 'warn' : 'pass';
      lines.push(
        `  [${statusIcon(entryStatus)}] ${entry.slug.padEnd(16)} ${entry.activeCount} active, ${entry.staleCount} stale${entry.dirtyOrphanCount > 0 ? `, ${entry.dirtyOrphanCount} dirty orphan(s)` : ''}`
      );
    }
    for (const m of wt.mismatches || []) {
      lines.push(
        `  [!] ${m.project.padEnd(16)} maxParallel=${m.maxParallel} exceeds runner concurrency=${m.runnerConcurrency}`
      );
    }
  }

  const s = report.summary || { pass: 0, warn: 0, fail: 0, total: 0 };
  lines.push(
    '',
    `Summary: ${s.pass} passed, ${s.warn} warning(s), ${s.fail} failed (${report.ok ? 'HEALTHY' : 'ACTION REQUIRED'})`
  );

  return lines.join('\n');
}

const PLACEHOLDER_SECRET_RE =
  /(?:change[_-]?me|handoff_change_me|replace[_-]?me|placeholder|changeme|your[_-]?(?:secret|token|password))/i;

const SCRYPT_HASH_RE = /^scrypt\$[^$]+\$[^$]+$/;

function isLoopbackHost(rawHost) {
  const clean = String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1') return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(clean)) {
    return true;
  }
  return false;
}

function inspectSecretStrength(name, rawValue) {
  const val = String(rawValue || '').trim();
  if (!val) return `${name} is not set`;
  if (PLACEHOLDER_SECRET_RE.test(val)) return `${name} uses an insecure placeholder value`;
  if (val.length < MIN_HARDENED_SECRET_LENGTH) {
    return `${name} is too short (${val.length} chars, minimum ${MIN_HARDENED_SECRET_LENGTH})`;
  }
  return '';
}

/**
 * Offline security posture audit for `handoff doctor --security [--json]` (FEAT-064).
 */
export function runSecurityDoctor({
  config = null,
  configPath = null,
  fsImpl = fs,
  env = null,
  platform = process.platform,
} = {}) {
  const cfg = config || loadConfig();
  const effectiveEnv = env !== null ? env : config ? {} : process.env;
  const cfgPath = configPath !== null ? configPath : getConfigPath();
  const security = resolveSecurityProfile(cfg, effectiveEnv);
  const checks = [];

  // 1. Config file permissions (0600)
  const hasConfigFile = Boolean(cfgPath && fsImpl.existsSync(cfgPath));
  if (!hasConfigFile) {
    checks.push({
      id: 'config_permissions',
      label: 'Config File Permissions',
      status: 'pass',
      detail: 'No local config file (using environment variables)',
      hint: '',
    });
  } else if (platform === 'win32') {
    checks.push({
      id: 'config_permissions',
      label: 'Config File Permissions',
      status: 'pass',
      detail: `${cfgPath} (POSIX mode check skipped on win32)`,
      hint: '',
    });
  } else {
    try {
      const stat = fsImpl.statSync(cfgPath);
      const mode = typeof stat.mode === 'number' ? stat.mode & 0o777 : null;
      if (mode === null) {
        checks.push({
          id: 'config_permissions',
          label: 'Config File Permissions',
          status: 'warn',
          detail: `${cfgPath} (unable to read file mode)`,
          hint: `Ensure ${cfgPath} is readable only by the owner (\`chmod 600 ${cfgPath}\`).`,
        });
      } else {
        const modeStr = `0${mode.toString(8).padStart(3, '0')}`;
        if ((mode & 0o077) !== 0) {
          checks.push({
            id: 'config_permissions',
            label: 'Config File Permissions',
            status: 'fail',
            detail: `${cfgPath} has mode ${modeStr} (group/other access permitted)`,
            hint: `Run \`chmod 600 ${cfgPath}\` to protect stored secrets and tokens.`,
          });
        } else {
          checks.push({
            id: 'config_permissions',
            label: 'Config File Permissions',
            status: 'pass',
            detail: `${cfgPath} (mode ${modeStr})`,
            hint: '',
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'config_permissions',
        label: 'Config File Permissions',
        status: 'warn',
        detail: `Could not stat ${cfgPath}: ${err?.message || String(err)}`,
        hint: `Verify ownership and permissions (\`chmod 600 ${cfgPath}\`).`,
      });
    }
  }

  // 2. Security Profile
  checks.push({
    id: 'profile',
    label: 'Security Profile',
    status: security.profile === 'hardened' ? 'pass' : 'warn',
    detail:
      security.profile === 'hardened'
        ? 'HANDOFF_PROFILE=hardened (fail-closed)'
        : 'HANDOFF_PROFILE=standard (permissive defaults)',
    hint:
      security.profile === 'hardened'
        ? ''
        : 'Set HANDOFF_PROFILE=hardened for work servers and shared/untrusted networks.',
  });

  // 3. Web Authentication
  const passwordHash = String(cfg.auth?.passwordHash || '').trim();
  const plaintextPassword = String(cfg.auth?.password || '').trim();
  if (!passwordHash && !plaintextPassword) {
    checks.push({
      id: 'web_auth',
      label: 'Web Authentication',
      status: 'fail',
      detail: 'Disabled (neither HANDOFF_AUTH_PASSWORD_HASH nor HANDOFF_AUTH_PASSWORD is set)',
      hint: 'Run `handoff set-password` and configure HANDOFF_AUTH_PASSWORD_HASH.',
    });
  } else if (passwordHash) {
    if (!SCRYPT_HASH_RE.test(passwordHash)) {
      checks.push({
        id: 'web_auth',
        label: 'Web Authentication',
        status: 'fail',
        detail: 'HANDOFF_AUTH_PASSWORD_HASH is not a valid scrypt$ hash',
        hint: 'Regenerate a valid scrypt hash with `handoff set-password`.',
      });
    } else if (plaintextPassword) {
      checks.push({
        id: 'web_auth',
        label: 'Web Authentication',
        status: 'warn',
        detail: 'scrypt hash configured, but plaintext HANDOFF_AUTH_PASSWORD is also set',
        hint: 'Unset plaintext HANDOFF_AUTH_PASSWORD and rely solely on HANDOFF_AUTH_PASSWORD_HASH.',
      });
    } else {
      checks.push({
        id: 'web_auth',
        label: 'Web Authentication',
        status: 'pass',
        detail: 'Enabled with scrypt$ password hash',
        hint: '',
      });
    }
  } else if (plaintextPassword.length < 8 || PLACEHOLDER_SECRET_RE.test(plaintextPassword)) {
    checks.push({
      id: 'web_auth',
      label: 'Web Authentication',
      status: 'fail',
      detail: 'Plaintext HANDOFF_AUTH_PASSWORD is weak or uses a placeholder',
      hint: 'Run `handoff set-password` with a strong password and switch to HANDOFF_AUTH_PASSWORD_HASH.',
    });
  } else {
    checks.push({
      id: 'web_auth',
      label: 'Web Authentication',
      status: 'warn',
      detail: 'Enabled with plaintext HANDOFF_AUTH_PASSWORD (scrypt$ hash recommended)',
      hint: 'Run `handoff set-password` and migrate to HANDOFF_AUTH_PASSWORD_HASH.',
    });
  }

  // 4. Session Secret & Runner Token Strength
  const sessionSecret = String(cfg.auth?.sessionSecret || '').trim();
  const runnerToken = String(cfg.runnerToken || '').trim();
  const secretIssues = [
    inspectSecretStrength('HANDOFF_SESSION_SECRET', sessionSecret),
    inspectSecretStrength('HANDOFF_RUNNER_TOKEN', runnerToken),
  ].filter(Boolean);
  if (sessionSecret && runnerToken && sessionSecret === runnerToken) {
    secretIssues.push('HANDOFF_SESSION_SECRET and HANDOFF_RUNNER_TOKEN must be distinct values');
  }
  checks.push({
    id: 'secrets',
    label: 'Session & Runner Secrets',
    status: secretIssues.length > 0 ? 'fail' : 'pass',
    detail:
      secretIssues.length > 0
        ? secretIssues.join('; ')
        : `Both set and >= ${MIN_HARDENED_SECRET_LENGTH} chars (session=${sessionSecret.length}, runner=${runnerToken.length})`,
    hint:
      secretIssues.length > 0
        ? 'Generate distinct random secrets with `openssl rand -hex 32` (minimum 32 chars each).'
        : '',
  });

  // 5. Trusted Proxy Policy
  const rawTrustProxy = cfg.trustProxy;
  if (rawTrustProxy === false || rawTrustProxy === null || rawTrustProxy === undefined) {
    checks.push({
      id: 'trust_proxy',
      label: 'Trusted Proxy Policy',
      status: 'pass',
      detail: 'Disabled (false — forwarded headers ignored)',
      hint: '',
    });
  } else if (rawTrustProxy === true) {
    checks.push({
      id: 'trust_proxy',
      label: 'Trusted Proxy Policy',
      status: 'fail',
      detail: 'HANDOFF_TRUST_PROXY=true trusts X-Forwarded-* from any client IP',
      hint: 'Set HANDOFF_TRUST_PROXY=false, loopback, or an explicit reverse-proxy IP/CIDR (e.g. 127.0.0.1/32).',
    });
  } else {
    const tokens = (Array.isArray(rawTrustProxy)
      ? rawTrustProxy
      : String(rawTrustProxy).split(',')
    )
      .map((t) => String(t || '').trim())
      .filter(Boolean);
    const lowerTokens = tokens.map((t) => t.toLowerCase());
    const joined = tokens.join(', ');

    if (
      tokens.length === 0 ||
      lowerTokens.every((t) => t === 'false' || t === '0' || t === 'off' || t === 'none')
    ) {
      checks.push({
        id: 'trust_proxy',
        label: 'Trusted Proxy Policy',
        status: 'pass',
        detail: 'Disabled (forwarded headers ignored)',
        hint: '',
      });
    } else if (lowerTokens.some((t) => t === 'true' || t === 'all' || t === '*')) {
      checks.push({
        id: 'trust_proxy',
        label: 'Trusted Proxy Policy',
        status: 'fail',
        detail: `HANDOFF_TRUST_PROXY="${joined}" trusts X-Forwarded-* from any client IP`,
        hint: 'Restrict HANDOFF_TRUST_PROXY to false, loopback, or your reverse proxy IP/CIDR.',
      });
    } else if (lowerTokens.includes('private')) {
      checks.push({
        id: 'trust_proxy',
        label: 'Trusted Proxy Policy',
        status: 'warn',
        detail: `HANDOFF_TRUST_PROXY="${joined}" trusts all RFC1918/private peers`,
        hint: 'Narrow HANDOFF_TRUST_PROXY to false (SSH tunnel), loopback, or an explicit proxy CIDR (e.g. 172.18.0.2/32).',
      });
    } else {
      checks.push({
        id: 'trust_proxy',
        label: 'Trusted Proxy Policy',
        status: 'pass',
        detail: `Restricted (${joined})`,
        hint: '',
      });
    }
  }

  // 6. High-Risk Feature Kill-Switches
  const enabledFeatures = [];
  for (const [featureName, enabled] of Object.entries(security.features || {})) {
    if (enabled) enabledFeatures.push(featureName);
  }
  if (cfg.terminal?.enabled && !enabledFeatures.includes('terminal')) {
    enabledFeatures.push('terminal.enabled (HANDOFF_ENABLE_TERMINAL)');
  }
  checks.push({
    id: 'features',
    label: 'High-Risk Features',
    status: enabledFeatures.length === 0 ? 'pass' : 'warn',
    detail:
      enabledFeatures.length === 0
        ? `All ${Object.keys(security.features || {}).length} high-risk features disabled`
        : `${enabledFeatures.length} enabled: ${enabledFeatures.join(', ')}`,
    hint:
      enabledFeatures.length === 0
        ? ''
        : 'Use HANDOFF_PROFILE=hardened or disable unused HANDOFF_FEATURE_* flags (and HANDOFF_ENABLE_TERMINAL=false).',
  });

  // 7. Network Binding & Transport TLS
  const bindHost = String(cfg.host || '').trim();
  const serverUrl = normalizeServerUrl(cfg.serverUrl || '');
  let isPlaintextRemote = false;
  let parsedUrlHostname = '';
  let parsedUrlProtocol = '';
  if (serverUrl) {
    try {
      const u = new URL(serverUrl);
      parsedUrlHostname = u.hostname;
      parsedUrlProtocol = u.protocol;
      if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
        isPlaintextRemote = true;
      }
    } catch {
      // Ignore unparseable serverUrl here; handled by standard doctor
    }
  }
  const isWildcardBind = !bindHost || bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '[::]';
  const isLoopbackBind = isLoopbackHost(bindHost);

  if (isPlaintextRemote) {
    checks.push({
      id: 'bind_tls',
      label: 'Bind & Transport TLS',
      status: 'fail',
      detail: `serverUrl (${serverUrl}) uses plaintext HTTP to non-loopback host "${parsedUrlHostname}"`,
      hint: 'Switch HANDOFF_SERVER_URL to https:// behind a TLS reverse proxy, or tunnel to http://127.0.0.1:3456 over SSH.',
    });
  } else if (isWildcardBind) {
    checks.push({
      id: 'bind_tls',
      label: 'Bind & Transport TLS',
      status: 'warn',
      detail: `Server binds all interfaces (${bindHost || '0.0.0.0'})${serverUrl ? ` · serverUrl=${serverUrl}` : ''}`,
      hint: 'Bind HANDOFF_HOST=127.0.0.1 on bare metal (or publish only 127.0.0.1:3456:3456 in Docker Compose) behind SSH/TLS.',
    });
  } else if (!isLoopbackBind) {
    checks.push({
      id: 'bind_tls',
      label: 'Bind & Transport TLS',
      status: 'warn',
      detail: `Server binds non-loopback address (${bindHost})${serverUrl ? ` · serverUrl=${serverUrl}` : ''}`,
      hint: 'Prefer HANDOFF_HOST=127.0.0.1 with an SSH tunnel or TLS-terminating reverse proxy.',
    });
  } else {
    checks.push({
      id: 'bind_tls',
      label: 'Bind & Transport TLS',
      status: 'pass',
      detail: `Loopback bind (${bindHost})${
        serverUrl
          ? ` · serverUrl=${serverUrl}${parsedUrlProtocol === 'https:' ? ' (TLS)' : ' (loopback)'}`
          : ''
      }`,
      hint: '',
    });
  }

  // 8. Session Hardening & Security Audit Log
  const cookieSameSite =
    cfg.auth?.cookieSameSite || (security.profile === 'hardened' ? 'Strict' : 'Lax');
  const sessionTtlHours =
    cfg.auth?.sessionTtlHours !== undefined
      ? Number(cfg.auth.sessionTtlHours)
      : security.profile === 'hardened'
        ? 12
        : 336;
  const requireCsrfHeaders =
    cfg.auth?.requireCsrfHeaders !== undefined
      ? Boolean(cfg.auth.requireCsrfHeaders)
      : security.profile === 'hardened';
  const auditLogOn = Boolean(security.securityAuditLog);

  const sessionGaps = [];
  if (cookieSameSite !== 'Strict') {
    sessionGaps.push(`cookieSameSite=${cookieSameSite} (recommend Strict)`);
  }
  if (!Number.isFinite(sessionTtlHours) || sessionTtlHours > 24) {
    sessionGaps.push(`sessionTtlHours=${sessionTtlHours}h (recommend <= 24h)`);
  }
  if (!requireCsrfHeaders) {
    sessionGaps.push('requireCsrfHeaders=false');
  }
  if (!auditLogOn) {
    sessionGaps.push('securityAuditLog=false');
  }

  checks.push({
    id: 'session_audit',
    label: 'Session & Audit Controls',
    status: sessionGaps.length === 0 ? 'pass' : 'warn',
    detail:
      sessionGaps.length === 0
        ? `SameSite=${cookieSameSite}, TTL=${sessionTtlHours}h, CSRF headers=on, audit log=on`
        : sessionGaps.join('; '),
    hint:
      sessionGaps.length === 0
        ? ''
        : 'Enable HANDOFF_PROFILE=hardened (or set HANDOFF_COOKIE_SAMESITE=Strict, HANDOFF_SESSION_TTL_HOURS=12, HANDOFF_REQUIRE_CSRF_HEADERS=true, HANDOFF_SECURITY_AUDIT_LOG=true).',
  });

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    total: checks.length,
  };
  const status = summary.fail > 0 ? 'fail' : summary.warn > 0 ? 'warn' : 'pass';

  return {
    ok: summary.fail === 0,
    mode: 'security',
    profile: security.profile,
    status,
    timestamp: new Date().toISOString(),
    summary,
    checks,
  };
}

export function formatSecurityDoctorReport(report) {
  const lines = [
    `Handoff v2 Security Doctor — Posture Audit (profile=${report.profile || 'standard'})`,
    '================================================================',
    '',
  ];

  for (const check of report.checks || []) {
    lines.push(`  [${statusIcon(check.status)}] ${check.label.padEnd(28)} ${check.detail}`);
    if (check.hint) {
      lines.push(`      ↳ ${check.hint}`);
    }
  }

  const s = report.summary || { pass: 0, warn: 0, fail: 0, total: 0 };
  const verdict = !report.ok
    ? 'ACTION REQUIRED'
    : s.warn > 0
      ? 'WARNINGS PRESENT'
      : 'HARDENED';
  lines.push(
    '',
    `Summary: ${s.pass} passed, ${s.warn} warning(s), ${s.fail} failed (${verdict})`
  );

  return lines.join('\n');
}

/**
 * QA capability & contract diagnostics for `handoff doctor --qa [--path <dir>] [--json]` (FEAT-082).
 * Checks Node.js >= 22, Python 3 + repo-local .venv, host-level Chromium discovery, and `.handoff/qa.json`.
 */
export async function runQaDoctor({
  cwd = process.cwd(),
  nodeVersion = process.versions.node,
  execFn = defaultExecCommand,
  fsImpl = fs,
  env = process.env,
  homeDir = os.homedir(),
  timeoutMs = 5000,
} = {}) {
  const targetCwd = path.resolve(cwd || process.cwd());
  const checks = [];

  // 1. Node.js Runtime
  const nodeMajor = parseMajorVersion(nodeVersion);
  checks.push({
    id: 'node',
    label: 'Node.js Runtime',
    status: nodeMajor >= 22 ? 'pass' : 'fail',
    detail: `v${String(nodeVersion || 'unknown').replace(/^v/i, '')}`,
    hint: nodeMajor >= 22 ? '' : 'Handoff QA sandboxes require Node.js 22 or newer.',
  });

  // 2. Project QA Contract (.handoff/qa.json)
  const manifestRes = loadQaManifest(targetCwd, { checkFilesExist: true, fsImpl });
  const adapter = manifestRes.ok ? manifestRes.manifest.runtime.adapter : '';
  const requiresPython =
    adapter === 'python-uvicorn' ||
    adapter === 'python-module' ||
    (adapter === 'mcp-stdio' &&
      (Boolean(manifestRes.manifest?.runtime?.module) ||
        /\.py$/i.test(manifestRes.manifest?.runtime?.entry || '')));

  let compiledTree = null;
  let treeCompleteness = null;
  if (!manifestRes.exists) {
    checks.push({
      id: 'manifest',
      label: 'QA Contract (.handoff/qa.json)',
      status: 'warn',
      detail: `Not found in ${targetCwd}`,
      hint: 'Run `handoff init-qa` to scaffold a declarative .handoff/qa.json manifest.',
    });
  } else if (!manifestRes.ok) {
    checks.push({
      id: 'manifest',
      label: 'QA Contract (.handoff/qa.json)',
      status: 'fail',
      detail: `Invalid ${QA_MANIFEST_REL_PATH}: ${(manifestRes.errors || []).join('; ')}`,
      hint: 'Fix the errors in .handoff/qa.json or re-scaffold with `handoff init-qa --force`.',
    });
  } else {
    const m = manifestRes.manifest;
    compiledTree = compileFunctionalityTree(m, {
      repoRoot: targetCwd,
      verifyCodePaths: true,
      fsImpl,
    });
    const parts = [`adapter=${m.runtime.adapter}`];
    if (m.runtime.adapter === 'python-uvicorn' && m.runtime.factory) parts.push('factory=true');
    if (m.readiness) parts.push(`readiness=${m.readiness.method} ${m.readiness.path}`);
    if (m.plugins.length > 0) parts.push(`plugins=${m.plugins.join(',')}`);
    if (!compiledTree.synthesized) {
      const c = compiledTree.counts;
      parts.push(`tree=${c.modules}m/${c.features}f/${c.behaviors}b`);
      try {
        treeCompleteness = computeTreeCompleteness({
          repoRoot: targetCwd,
          tree: compiledTree,
          fsImpl,
        });
      } catch {
        treeCompleteness = null;
      }
    }
    checks.push({
      id: 'manifest',
      label: 'QA Contract (.handoff/qa.json)',
      status: 'pass',
      detail: `Valid (${parts.join(', ')})`,
      hint: '',
    });

    const danglingCodePaths = Array.isArray(compiledTree.danglingCodePaths)
      ? compiledTree.danglingCodePaths
      : [];
    const danglingTestRefs = Array.isArray(compiledTree.danglingTestRefs)
      ? compiledTree.danglingTestRefs
      : [];
    if (danglingCodePaths.length > 0 || danglingTestRefs.length > 0) {
      const detailParts = [];
      if (danglingCodePaths.length > 0) {
        const preview = danglingCodePaths
          .slice(0, 3)
          .map((d) => `${d.nodeId || 'tree'}:${d.codePath} (${d.reason})`)
          .join(', ');
        const extra =
          danglingCodePaths.length > 3
            ? `, +${danglingCodePaths.length - 3} more`
            : '';
        detailParts.push(`${danglingCodePaths.length} dangling codePath(s): ${preview}${extra}`);
      }
      if (danglingTestRefs.length > 0) {
        const preview = danglingTestRefs
          .slice(0, 3)
          .map((d) => `${d.nodeId || 'tree'}:${d.testRef} (${d.reason})`)
          .join(', ');
        const extra =
          danglingTestRefs.length > 3
            ? `, +${danglingTestRefs.length - 3} more`
            : '';
        detailParts.push(`${danglingTestRefs.length} dangling testRef(s): ${preview}${extra}`);
      }
      checks.push({
        id: 'functionality_tree',
        label: 'Functionality Tree Paths',
        status: 'warn',
        detail: detailParts.join('; '),
        hint: 'Update or remove missing/escaped codePaths or testRefs in .handoff/qa.json tree.modules so TIA staleness and test coverage links stay accurate.',
      });
    }

    if (treeCompleteness && treeCompleteness.blindSpotCount > 0) {
      const t = treeCompleteness.totals || {};
      const blindParts = [];
      if (t.unmappedFiles > 0) blindParts.push(`${t.unmappedFiles} unmapped file(s)`);
      if (t.uncoveredRoutes > 0) blindParts.push(`${t.uncoveredRoutes} uncovered route(s)`);
      if (t.uncoveredUiSurfaces > 0) blindParts.push(`${t.uncoveredUiSurfaces} uncovered UI surface(s)`);
      if (t.uncoveredCliAndMcp > 0) blindParts.push(`${t.uncoveredCliAndMcp} uncovered CLI/MCP item(s)`);
      if (t.shallowCatchAllModules > 0) blindParts.push(`${t.shallowCatchAllModules} shallow/catch-all module(s)`);
      checks.push({
        id: 'tree_completeness',
        label: 'Tree Completeness',
        status: 'warn',
        detail: `${treeCompleteness.completenessPct}% (${blindParts.join(', ')})`,
        hint: 'Run `handoff qa-seed --json` and add missing L2/L3 behaviors with explicit `surface`, `routes`, and `codePaths` to close blind spots.',
      });
    }
  }

  // 3. Python 3 & Repo-Local .venv
  const pyInfo = resolvePythonExecutable(targetCwd, { fsImpl });
  const pyVerRes = await execFn(pyInfo.executable, ['--version'], { timeoutMs, env });
  const pyAvailable = pyVerRes.code === 0;
  const pyVersionText =
    `${pyVerRes.stdout || ''} ${pyVerRes.stderr || ''}`.trim().split('\n')[0] || '';
  const pythonInfo = {
    available: pyAvailable,
    executable: pyInfo.executable,
    source: pyInfo.source,
    version: pyVersionText,
    uvicornAvailable: null,
  };

  if (!pyAvailable) {
    checks.push({
      id: 'python',
      label: 'Python Runtime',
      status: requiresPython ? 'fail' : 'warn',
      detail: `Python interpreter not found (checked ${pyInfo.executable})`,
      hint: requiresPython
        ? 'Install Python 3 or create a repo-local .venv (`python3 -m venv .venv`) for this project.'
        : 'Optional unless testing Python projects (python-uvicorn / python-module).',
    });
  } else if (adapter === 'python-uvicorn') {
    const uvRes = await execFn(pyInfo.executable, ['-m', 'uvicorn', '--version'], { timeoutMs, env });
    pythonInfo.uvicornAvailable = uvRes.code === 0;
    const uvVer = (uvRes.stdout || uvRes.stderr || '').trim().split('\n')[0] || '';
    checks.push({
      id: 'python',
      label: 'Python Runtime',
      status: uvRes.code === 0 ? 'pass' : 'fail',
      detail:
        uvRes.code === 0
          ? `${pyVersionText} (${pyInfo.source}: ${pyInfo.executable}) · ${uvVer || 'uvicorn ready'}`
          : `${pyVersionText} (${pyInfo.source}: ${pyInfo.executable}) · uvicorn module missing`,
      hint:
        uvRes.code === 0
          ? ''
          : `Install uvicorn into ${pyInfo.source === 'repo-venv' ? '.venv' : 'your Python environment'} (\`${pyInfo.executable} -m pip install uvicorn\`).`,
    });
  } else {
    checks.push({
      id: 'python',
      label: 'Python Runtime',
      status: 'pass',
      detail: `${pyVersionText} (${pyInfo.source}: ${pyInfo.executable})`,
      hint: '',
    });
  }

  // 4. Host-Level Chromium / Playwright Discovery
  const browser = discoverQaBrowser({ env, homeDir, fsImpl });
  checks.push({
    id: 'browser',
    label: 'QA Browser (Chromium)',
    status: browser.available ? 'pass' : 'warn',
    detail: browser.detail,
    hint: browser.hint,
  });

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    total: checks.length,
  };
  const status = summary.fail > 0 ? 'fail' : summary.warn > 0 ? 'warn' : 'pass';

  const coverage = buildQaCoverageMatrix({
    manifest: manifestRes.ok ? manifestRes.manifest : null,
    browser,
    python: pythonInfo,
    activePlugins: manifestRes.ok ? manifestRes.manifest.plugins : [],
  });
  const coverageSummary = buildQaCoverageSummary(coverage);

  return {
    ok: summary.fail === 0,
    mode: 'qa',
    cwd: targetCwd,
    status,
    timestamp: new Date().toISOString(),
    summary,
    checks,
    python: pythonInfo,
    browser,
    manifest: {
      exists: manifestRes.exists,
      ok: manifestRes.ok,
      path: manifestRes.path,
      schemaVersion: manifestRes.ok ? manifestRes.manifest.schemaVersion : null,
      adapter,
      errors: manifestRes.errors || [],
    },
    tree: compiledTree
      ? {
          schemaVersion: compiledTree.schemaVersion,
          synthesized: compiledTree.synthesized,
          counts: compiledTree.counts,
          danglingCodePaths: compiledTree.danglingCodePaths,
          danglingTestRefs: compiledTree.danglingTestRefs || [],
          ...(treeCompleteness ? { completeness: treeCompleteness } : {}),
        }
      : null,
    coverage,
    coverageSummary,
  };
}

export function formatQaDoctorReport(report) {
  const lines = [
    `Handoff v2 QA Doctor — Runtime & Browser Diagnostics (${report.cwd || '.'})`,
    '========================================================================',
    '',
  ];

  for (const check of report.checks || []) {
    lines.push(`  [${statusIcon(check.status)}] ${check.label.padEnd(30)} ${check.detail}`);
    if (check.hint) {
      lines.push(`      ↳ ${check.hint}`);
    }
  }

  if (report.tree && !report.tree.synthesized) {
    const c = report.tree.counts || { modules: 0, features: 0, behaviors: 0 };
    const dangling = Array.isArray(report.tree.danglingCodePaths)
      ? report.tree.danglingCodePaths
      : [];
    const danglingTests = Array.isArray(report.tree.danglingTestRefs)
      ? report.tree.danglingTestRefs
      : [];
    lines.push(
      '',
      `Functionality Tree (schema v${report.tree.schemaVersion || 2}): ${c.modules} module(s), ${c.features} feature(s), ${c.behaviors} behavior(s)`
    );
    if (dangling.length > 0) {
      lines.push(`  Dangling codePaths (${dangling.length}):`);
      for (const item of dangling) {
        lines.push(`    • ${item.nodeId || 'tree'} -> ${item.codePath} (${item.reason})`);
      }
    }
    if (danglingTests.length > 0) {
      lines.push(`  Dangling testRefs (${danglingTests.length}):`);
      for (const item of danglingTests) {
        lines.push(`    • ${item.nodeId || 'tree'} -> ${item.testRef} (${item.reason})`);
      }
    }
    const comp = report.tree.completeness;
    if (comp && typeof comp === 'object') {
      const t = comp.totals || {};
      lines.push(
        `  Completeness: ${comp.completenessPct ?? 0}% (unmappedFiles=${t.unmappedFiles ?? 0}, uncoveredRoutes=${t.uncoveredRoutes ?? 0}, uncoveredUi=${t.uncoveredUiSurfaces ?? 0}, uncoveredCliMcp=${t.uncoveredCliAndMcp ?? 0}, shallowModules=${t.shallowCatchAllModules ?? 0})`
      );
    }
  }

  if (report.coverage) {
    const cov = report.coverage;
    const tested = Array.isArray(cov.tested) ? cov.tested : [];
    const stubbed = Array.isArray(cov.stubbed) ? cov.stubbed : [];
    const notTestable = Array.isArray(cov.notTestable) ? cov.notTestable : [];

    lines.push(
      '',
      'QA Coverage Preview (Testable / Stubbed / Cannot Be Tested)',
      '------------------------------------------------------------------------',
      `  Testable (${tested.length}):`
    );
    if (tested.length === 0) {
      lines.push(
        report.manifest?.ok
          ? '    • None (resolve blocking runtime prerequisite above first)'
          : '    • None (configure .handoff/qa.json first)'
      );
    } else {
      for (const item of tested) {
        lines.push(`    • ${item.area}`);
      }
    }

    lines.push(`  Stubbed (${stubbed.length}):`);
    if (stubbed.length === 0) {
      lines.push('    • None declared in .handoff/qa.json');
    } else {
      for (const item of stubbed) {
        lines.push(`    • ${item.area}`);
      }
    }

    lines.push(`  Cannot Be Tested (${notTestable.length}):`);
    if (notTestable.length === 0) {
      lines.push('    • None');
    } else {
      for (const item of notTestable) {
        lines.push(`    • ${item.area}${item.reason ? ` — ${item.reason}` : ''}`);
        if (item.remediation) {
          lines.push(`      ↳ ${item.remediation}`);
        }
      }
    }
  }

  const s = report.summary || { pass: 0, warn: 0, fail: 0, total: 0 };
  const verdict = !report.ok
    ? 'ACTION REQUIRED'
    : s.warn > 0
      ? 'PARTIAL (WARNINGS)'
      : 'QA READY';
  lines.push(
    '',
    `Summary: ${s.pass} passed, ${s.warn} warning(s), ${s.fail} failed (${verdict})`
  );

  return lines.join('\n');
}
