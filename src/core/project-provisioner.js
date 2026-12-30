import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expandHome, getDefaultProjectsDir, loadConfig, saveConfig } from './config.js';
import { slugify } from './markdown.js';
import { QA_MANIFEST_REL_PATH, scaffoldQaManifest } from './qa/manifest.js';

const execFileAsync = promisify(execFile);

const VALID_VISIBILITIES = ['none', 'private', 'public', 'internal'];

async function runCmd(cmd, args, { cwd, env, timeoutMs = 120000, execFileFn = execFileAsync } = {}) {
  try {
    const res = await execFileFn(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    });
    return {
      ok: true,
      stdout: String(res?.stdout || '').trim(),
      stderr: String(res?.stderr || '').trim(),
      code: 0,
    };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || '').trim(),
      stderr: String(err?.stderr || err?.message || '').trim(),
      code: typeof err?.code === 'number' ? err.code : 1,
      error: err,
    };
  }
}

export async function detectGhCli({ execFileFn = execFileAsync } = {}) {
  const ver = await runCmd('gh', ['--version'], { timeoutMs: 5000, execFileFn });
  if (!ver.ok) {
    return { installed: false, authenticated: false, version: '' };
  }
  const versionLine = ver.stdout.split('\n')[0] || '';
  const auth = await runCmd('gh', ['auth', 'status'], { timeoutMs: 8000, execFileFn });
  return {
    installed: true,
    authenticated: auth.ok,
    version: versionLine.trim(),
  };
}

export function classifyRepoInput(repo) {
  const raw = String(repo || '').trim();
  if (!raw) return { kind: 'none', raw: '' };
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    return { kind: 'github_shorthand', raw, cloneArg: raw };
  }
  if (/^(https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i.test(raw)) {
    return { kind: 'github_url', raw, cloneArg: raw };
  }
  if (/^(https?:\/\/|git@|ssh:\/\/)/i.test(raw)) {
    return { kind: 'git_url', raw, cloneArg: raw };
  }
  return { kind: 'local_path', raw, path: path.resolve(expandHome(raw)) };
}

export function resolveTargetProjectDir({ slug, localPath = '', projectsDir = '' }) {
  const cleanSlug = slugify(slug || '');
  if (!cleanSlug || cleanSlug === 'general') {
    throw new Error('A valid project slug (other than "general") is required.');
  }
  if (localPath && String(localPath).trim()) {
    return path.resolve(expandHome(String(localPath).trim()));
  }
  const root = getDefaultProjectsDir(projectsDir ? { projectsDir } : null);
  return path.join(root, cleanSlug);
}

function isDirEmpty(dirPath) {
  if (!fs.existsSync(dirPath)) return true;
  const entries = fs.readdirSync(dirPath).filter((name) => name !== '.git');
  return entries.length === 0;
}

function extractUrlFromText(text) {
  const m = String(text || '').match(/https:\/\/github\.com\/[^\s'")]+/i);
  return m ? m[0].replace(/\.git$/i, '') : '';
}

async function ensureGitInitialized(targetDir, defaultBranch, logs, execFileFn) {
  const check = await runCmd('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: targetDir,
    timeoutMs: 10000,
    execFileFn,
  });
  if (check.ok && check.stdout === 'true') {
    return false;
  }

  let initRes = await runCmd('git', ['init', '-b', defaultBranch], {
    cwd: targetDir,
    timeoutMs: 15000,
    execFileFn,
  });
  if (!initRes.ok) {
    initRes = await runCmd('git', ['init'], {
      cwd: targetDir,
      timeoutMs: 15000,
      execFileFn,
    });
    if (!initRes.ok) {
      throw new Error(`git init failed: ${initRes.stderr || 'unknown error'}`);
    }
    await runCmd('git', ['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`], {
      cwd: targetDir,
      timeoutMs: 10000,
      execFileFn,
    });
  }
  logs.push(`Initialized git repository on branch "${defaultBranch}".`);
  return true;
}

async function hasGitCommit(targetDir, execFileFn) {
  const res = await runCmd('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: targetDir,
    timeoutMs: 10000,
    execFileFn,
  });
  return res.ok;
}

async function getGitOriginUrl(targetDir, execFileFn) {
  const res = await runCmd('git', ['remote', 'get-url', 'origin'], {
    cwd: targetDir,
    timeoutMs: 10000,
    execFileFn,
  });
  return res.ok ? res.stdout.trim() : '';
}

async function getGitCurrentBranch(targetDir, fallback, execFileFn) {
  const res = await runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: targetDir,
    timeoutMs: 10000,
    execFileFn,
  });
  if (res.ok && res.stdout && res.stdout !== 'HEAD') {
    return res.stdout.trim();
  }
  return fallback;
}

async function ensureInitialCommit(
  targetDir,
  { name, description, initReadme = true, initQa = true },
  logs,
  execFileFn
) {
  if (await hasGitCommit(targetDir, execFileFn)) {
    return { committed: false, qaManifest: null };
  }

  if (initReadme && isDirEmpty(targetDir)) {
    const heading = String(name || path.basename(targetDir)).trim();
    const desc = String(description || '').trim();
    const readme = `# ${heading}\n${desc ? `\n${desc}\n` : ''}`;
    fs.writeFileSync(path.join(targetDir, 'README.md'), readme, 'utf8');
    fs.writeFileSync(path.join(targetDir, '.gitignore'), '.DS_Store\n.env\nnode_modules/\n', 'utf8');
    logs.push('Created starter README.md and .gitignore.');
  }

  let qaManifest = null;
  if (initQa) {
    qaManifest = scaffoldQaManifest(targetDir, { force: false });
    if (qaManifest.created) {
      logs.push(
        `Created starter ${QA_MANIFEST_REL_PATH} (adapter=${qaManifest.manifest?.runtime?.adapter || 'static-dir'}).`
      );
    }
  }

  const addRes = await runCmd('git', ['add', '-A'], {
    cwd: targetDir,
    timeoutMs: 15000,
    execFileFn,
  });
  if (!addRes.ok) {
    throw new Error(`git add failed: ${addRes.stderr || 'unknown error'}`);
  }

  const statusRes = await runCmd('git', ['status', '--porcelain'], {
    cwd: targetDir,
    timeoutMs: 10000,
    execFileFn,
  });
  if (!statusRes.stdout) {
    return { committed: false, qaManifest };
  }

  // Use existing git identity when configured; fall back safely for headless VPS environments
  const nameCfg = await runCmd('git', ['config', '--get', 'user.name'], {
    cwd: targetDir,
    timeoutMs: 5000,
    execFileFn,
  });
  const emailCfg = await runCmd('git', ['config', '--get', 'user.email'], {
    cwd: targetDir,
    timeoutMs: 5000,
    execFileFn,
  });
  const commitArgs = [];
  if (!nameCfg.ok || !nameCfg.stdout) commitArgs.push('-c', 'user.name=Handoff');
  if (!emailCfg.ok || !emailCfg.stdout) commitArgs.push('-c', 'user.email=handoff@local');
  commitArgs.push('commit', '-m', 'Initial commit');

  const commitRes = await runCmd('git', commitArgs, {
    cwd: targetDir,
    timeoutMs: 20000,
    execFileFn,
  });
  if (!commitRes.ok) {
    throw new Error(`git commit failed: ${commitRes.stderr || 'unknown error'}`);
  }
  logs.push('Created initial git commit.');
  return { committed: true, qaManifest };
}

/**
 * Provision (clone, create with gh/git, or reuse) a local project directory on the host/VPS
 * and save its mapping into `.handoff-config.json`.
 */
export async function provisionLocalProject({
  slug,
  name = '',
  description = '',
  repo = '',
  defaultBranch = 'main',
  localPath = '',
  projectsDir = '',
  action = '',
  githubVisibility = 'none',
  githubOwner = '',
  initReadme = true,
  initQa = true,
  skipGit = false,
  saveMapping = true,
  execFileFn = execFileAsync,
  logger = null,
}) {
  const cleanSlug = slugify(slug || name || '');
  if (!cleanSlug || cleanSlug === 'general') {
    throw new Error('A valid project slug (other than "general") is required.');
  }

  const branch = String(defaultBranch || 'main').trim() || 'main';
  const visibility = VALID_VISIBILITIES.includes(githubVisibility) ? githubVisibility : 'none';
  const repoInfo = classifyRepoInput(repo);
  const explicitLocalPath =
    localPath || (repoInfo.kind === 'local_path' ? repoInfo.path : '');
  const targetDir = resolveTargetProjectDir({
    slug: cleanSlug,
    localPath: explicitLocalPath,
    projectsDir,
  });

  const logs = [];
  const logStep = (msg) => {
    logs.push(msg);
    if (logger && typeof logger.log === 'function') logger.log(`[provision] ${msg}`);
  };

  let existed = fs.existsSync(targetDir);
  let cloned = false;
  let createdGithubRepo = false;
  let qaManifest = null;
  let resolvedRepoUrl =
    repoInfo.kind === 'github_url' || repoInfo.kind === 'git_url' ? repoInfo.raw : '';
  let resolvedBranch = branch;

  if (existed && !fs.statSync(targetDir).isDirectory()) {
    throw new Error(`Target path exists and is not a directory: ${targetDir}`);
  }

  const effectiveAction =
    action ||
    (repoInfo.kind === 'github_shorthand' || repoInfo.kind === 'github_url' || repoInfo.kind === 'git_url'
      ? 'clone'
      : 'create');

  const canCloneIntoTarget =
    !existed || (isDirEmpty(targetDir) && !fs.existsSync(path.join(targetDir, '.git')));

  if (effectiveAction === 'map') {
    if (!existed) {
      fs.mkdirSync(targetDir, { recursive: true });
      logStep(`Created directory ${targetDir}.`);
    } else {
      logStep(`Using existing directory ${targetDir}.`);
    }
    const existingOrigin = await getGitOriginUrl(targetDir, execFileFn);
    if (existingOrigin) resolvedRepoUrl = existingOrigin;
    resolvedBranch = await getGitCurrentBranch(targetDir, branch, execFileFn);
  } else if (
    canCloneIntoTarget &&
    (repoInfo.kind === 'github_shorthand' || repoInfo.kind === 'github_url' || repoInfo.kind === 'git_url')
  ) {
    // Clone existing remote repository (remove empty placeholder dir if present)
    if (existed) {
      fs.rmdirSync(targetDir);
    }
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const isGitHub = repoInfo.kind === 'github_shorthand' || repoInfo.kind === 'github_url';
    const ghStatus = isGitHub ? await detectGhCli({ execFileFn }) : { installed: false };

    if (isGitHub && ghStatus.installed) {
      logStep(`Cloning ${repoInfo.cloneArg} into ${targetDir} via gh CLI…`);
      const cloneRes = await runCmd('gh', ['repo', 'clone', repoInfo.cloneArg, targetDir], {
        cwd: path.dirname(targetDir),
        timeoutMs: 180000,
        execFileFn,
      });
      if (!cloneRes.ok) {
        throw new Error(`gh repo clone failed: ${cloneRes.stderr || cloneRes.stdout || 'unknown error'}`);
      }
      cloned = true;
    } else {
      const cloneUrl =
        repoInfo.kind === 'github_shorthand'
          ? `https://github.com/${repoInfo.cloneArg}.git`
          : repoInfo.cloneArg;
      logStep(`Cloning ${cloneUrl} into ${targetDir} via git…`);
      const cloneRes = await runCmd('git', ['clone', cloneUrl, targetDir], {
        cwd: path.dirname(targetDir),
        timeoutMs: 180000,
        execFileFn,
      });
      if (!cloneRes.ok) {
        throw new Error(`git clone failed: ${cloneRes.stderr || cloneRes.stdout || 'unknown error'}`);
      }
      cloned = true;
    }

    const originUrl = await getGitOriginUrl(targetDir, execFileFn);
    if (originUrl) resolvedRepoUrl = originUrl;
    else if (repoInfo.kind === 'github_shorthand') {
      resolvedRepoUrl = `https://github.com/${repoInfo.cloneArg}`;
    }
    resolvedBranch = await getGitCurrentBranch(targetDir, branch, execFileFn);
    logStep(`Cloned repository (branch: ${resolvedBranch}).`);
  } else {
    // Create or reuse local directory, initialize git, and optionally create GitHub repo via gh
    if (!existed) {
      fs.mkdirSync(targetDir, { recursive: true });
      logStep(`Created project directory ${targetDir}.`);
    } else {
      logStep(`Reusing existing directory ${targetDir}.`);
    }

    if (!skipGit) {
      await ensureGitInitialized(targetDir, branch, logs, execFileFn);
      if (visibility !== 'none' || !existed || isDirEmpty(targetDir)) {
        const initRes = await ensureInitialCommit(
          targetDir,
          { name: name || cleanSlug, description, initReadme, initQa },
          logs,
          execFileFn
        );
        if (initRes.qaManifest) {
          qaManifest = initRes.qaManifest;
        }
      }

      const existingOrigin = await getGitOriginUrl(targetDir, execFileFn);
      if (existingOrigin) {
        resolvedRepoUrl = existingOrigin;
        logStep(`Detected existing git origin: ${existingOrigin}`);
      } else if (visibility !== 'none') {
        const ghStatus = await detectGhCli({ execFileFn });
        if (!ghStatus.installed) {
          throw new Error(
            'gh CLI is not installed or not in PATH on this host. Install GitHub CLI (gh) or choose local-only mode.'
          );
        }
        const repoSpec = githubOwner
          ? `${String(githubOwner).trim().replace(/\/+$/, '')}/${cleanSlug}`
          : cleanSlug;
        const ghArgs = [
          'repo',
          'create',
          repoSpec,
          `--${visibility}`,
          '--source',
          targetDir,
          '--remote',
          'origin',
          '--push',
        ];
        if (description && String(description).trim()) {
          ghArgs.push('--description', String(description).trim());
        }
        logStep(`Creating ${visibility} GitHub repository "${repoSpec}" via gh CLI…`);
        const createRes = await runCmd('gh', ghArgs, {
          cwd: targetDir,
          timeoutMs: 120000,
          execFileFn,
        });
        if (!createRes.ok) {
          throw new Error(
            `gh repo create failed: ${createRes.stderr || createRes.stdout || 'unknown error'}`
          );
        }
        createdGithubRepo = true;

        const originAfter = await getGitOriginUrl(targetDir, execFileFn);
        let ghUrl = extractUrlFromText(createRes.stdout) || extractUrlFromText(createRes.stderr);
        if (!ghUrl && originAfter && /^https?:\/\//i.test(originAfter)) {
          ghUrl = originAfter.replace(/\.git$/i, '');
        }
        if (!ghUrl) {
          const viewRes = await runCmd('gh', ['repo', 'view', '--json', 'url', '-q', '.url'], {
            cwd: targetDir,
            timeoutMs: 15000,
            execFileFn,
          });
          if (viewRes.ok && viewRes.stdout) {
            ghUrl = viewRes.stdout.trim();
          }
        }
        resolvedRepoUrl = ghUrl || originAfter || resolvedRepoUrl;
        logStep(`Created and pushed GitHub repository: ${resolvedRepoUrl || repoSpec}`);
      }

      resolvedBranch = await getGitCurrentBranch(targetDir, branch, execFileFn);
    }
  }

  if (initQa && !qaManifest && fs.existsSync(targetDir)) {
    qaManifest = scaffoldQaManifest(targetDir, { force: false });
    if (qaManifest.created) {
      logStep(
        `Created starter ${QA_MANIFEST_REL_PATH} (adapter=${qaManifest.manifest?.runtime?.adapter || 'static-dir'}).`
      );
    } else if (qaManifest.skipped) {
      logStep(`Preserved existing ${QA_MANIFEST_REL_PATH}.`);
    }
  } else if (!initQa) {
    qaManifest = {
      created: false,
      skipped: true,
      reason: 'disabled',
      path: path.join(targetDir, QA_MANIFEST_REL_PATH),
    };
  }

  let mapped = false;
  if (saveMapping) {
    const currentCfg = loadConfig();
    const nextPaths = { ...(currentCfg.projectPaths || {}), [cleanSlug]: targetDir };
    saveConfig({ projectPaths: nextPaths });
    mapped = true;
    logStep(`Mapped "${cleanSlug}" -> ${targetDir} in Handoff config.`);
  }

  return {
    slug: cleanSlug,
    path: targetDir,
    repoUrl: resolvedRepoUrl,
    defaultBranch: resolvedBranch,
    createdGithubRepo,
    cloned,
    existed,
    mapped,
    qaManifest,
    log: logs.join('\n'),
  };
}
