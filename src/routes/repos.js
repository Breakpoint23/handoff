import path from 'node:path';
import { slugify } from '../core/markdown.js';
import {
  sanitizeGitRemoteUrl,
  normalizeRepoIdentity,
  computeDiscoveredReposCatalog,
} from '../core/repo-discovery.js';
import { requireOperatorSession } from '../core/security.js';
import { getClientIp } from '../core/auth.js';
import { isFeatureEnabled, sendFeatureDisabled } from '../core/hardening.js';

const IMPORT_COLOR_PALETTE = [
  '#6366f1',
  '#10b981',
  '#f59e0b',
  '#06b6d4',
  '#ec4899',
  '#8b5cf6',
  '#14b8a6',
  '#f97316',
];

function pickProjectColor(slug) {
  let hash = 0;
  const s = String(slug || 'project');
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return IMPORT_COLOR_PALETTE[hash % IMPORT_COLOR_PALETTE.length];
}

function resolveUniqueSlug(baseSlug, existingProjectsMap) {
  let candidate = slugify(baseSlug || 'project');
  if (!candidate || candidate === 'general') candidate = 'repo';
  if (!existingProjectsMap.has(candidate)) return candidate;
  for (let i = 2; i < 1000; i++) {
    const next = `${candidate}-${i}`;
    if (!existingProjectsMap.has(next)) return next;
  }
  return `${candidate}-${Date.now().toString(36)}`;
}

/**
 * Local Git Repo Auto-Discovery & 1-Click Import HTTP routes (FEAT-021).
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */
export function createRepoDiscoveryHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  auditLogger = console.log,
  nowFn = () => Date.now(),
}) {
  async function handleRepoRoutes(req, res, { method, pathname, cfg, authState }) {
    if (method === 'GET' && pathname === '/api/repos/discovered') {
      const [runners, projects] = await Promise.all([
        typeof store.listRunners === 'function' ? store.listRunners() : Promise.resolve([]),
        store.getProjects(),
      ]);
      const catalog = computeDiscoveredReposCatalog({ runners, projects });
      sendJson(res, 200, catalog);
      return true;
    }

    if (method === 'POST' && pathname === '/api/repos/import') {
      if (!isFeatureEnabled(cfg, 'provisioning')) {
        return sendFeatureDisabled(res, sendJson, 'provisioning', {
          cfg,
          req,
          authState,
          pathname,
          ip: getClientIp(req, { trustProxy: cfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Repository import & provisioning is disabled by server security profile.',
        });
      }
      if (
        !requireOperatorSession(authState, res, {
          sendJson,
          message: 'Runner bearer tokens cannot import discovered repositories.',
        })
      ) {
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = /too large/i.test(err?.message || '') ? 413 : 400;
        sendJson(res, status, { error: err?.message || 'Invalid JSON request body.' });
        return true;
      }

      const requestedRepos = Array.isArray(body?.repos) ? body.repos : [];
      if (requestedRepos.length === 0) {
        sendJson(res, 400, { error: 'Provide a non-empty "repos" array to import.' });
        return true;
      }
      if (requestedRepos.length > 50) {
        sendJson(res, 400, { error: 'Cannot import more than 50 repositories in a single request.' });
        return true;
      }

      const [existingProjects, runners] = await Promise.all([
        store.getProjects(),
        typeof store.listRunners === 'function' ? store.listRunners() : Promise.resolve([]),
      ]);
      const projectBySlug = new Map();
      const projectByIdentity = new Map();
      for (const p of existingProjects || []) {
        if (!p || !p.slug) continue;
        projectBySlug.set(p.slug, p);
        if (p.slug !== 'general') {
          const ident = normalizeRepoIdentity(p.repo);
          if (ident && !projectByIdentity.has(ident)) {
            projectByIdentity.set(ident, p);
          }
        }
      }
      const runnerById = new Map((runners || []).map((r) => [r.id, r]));

      const imported = [];
      const skipped = [];
      const errors = [];

      for (const raw of requestedRepos) {
        try {
          const runnerId = String(raw?.runnerId ?? raw?.runner_id ?? '').trim();
          const localPath = String(raw?.path ?? raw?.localPath ?? raw?.local_path ?? '').trim();
          if (!runnerId) {
            errors.push({ path: localPath, error: 'runnerId is required.' });
            continue;
          }
          if (!localPath) {
            errors.push({ runnerId, error: 'path is required.' });
            continue;
          }

          const resolvedLocalPath = path.resolve(localPath);
          const remoteUrl = sanitizeGitRemoteUrl(raw?.remoteUrl ?? raw?.remote_url ?? raw?.repo ?? '');
          const identity = normalizeRepoIdentity(remoteUrl);
          const defaultBranch =
            String(raw?.defaultBranch ?? raw?.default_branch ?? raw?.branch ?? 'main').trim() || 'main';
          const fallbackName = path.basename(resolvedLocalPath) || 'project';
          const name = String(raw?.name || fallbackName).trim() || fallbackName;
          const requestedExisting = slugify(raw?.existingProjectSlug || raw?.existing_project_slug || '');
          const desiredSlug = slugify(raw?.slug || name || fallbackName);
          const preferredRunnerId =
            raw?.pinRunner === true
              ? runnerId
              : String(raw?.preferredRunnerId ?? raw?.preferred_runner_id ?? '').trim();

          // Resolve whether we map onto an existing project or create a new one
          let targetProject = null;
          let createdNew = false;

          if (requestedExisting && requestedExisting !== 'general' && projectBySlug.has(requestedExisting)) {
            targetProject = projectBySlug.get(requestedExisting);
          } else if (identity && projectByIdentity.has(identity)) {
            targetProject = projectByIdentity.get(identity);
          } else if (desiredSlug && desiredSlug !== 'general' && projectBySlug.has(desiredSlug)) {
            const existing = projectBySlug.get(desiredSlug);
            const existingIdent = normalizeRepoIdentity(existing.repo);
            if (!existingIdent || !identity || existingIdent === identity) {
              targetProject = existing;
            }
          }

          // Check if already mapped to the exact same path on this runner
          const runnerRec = runnerById.get(runnerId);
          if (targetProject && runnerRec?.capabilities?.projectPaths?.[targetProject.slug]) {
            const currentMapped = path.resolve(String(runnerRec.capabilities.projectPaths[targetProject.slug]));
            if (currentMapped === resolvedLocalPath) {
              skipped.push({
                runnerId,
                path: resolvedLocalPath,
                projectSlug: targetProject.slug,
                reason: 'already_mapped',
              });
              continue;
            }
          }

          if (!targetProject) {
            const finalSlug = resolveUniqueSlug(desiredSlug || fallbackName, projectBySlug);
            const color =
              raw?.color && /^#[0-9a-f]{3,8}$/i.test(String(raw.color).trim())
                ? String(raw.color).trim()
                : pickProjectColor(finalSlug);
            targetProject = await store.createProject({
              name,
              slug: finalSlug,
              description: String(raw?.description || '').trim(),
              repo: remoteUrl,
              default_branch: defaultBranch,
              color,
              preferred_runner_id: preferredRunnerId,
            });
            createdNew = true;
            projectBySlug.set(targetProject.slug, targetProject);
            if (identity && !projectByIdentity.has(identity)) {
              projectByIdentity.set(identity, targetProject);
            }
          } else {
            const patch = {};
            if (remoteUrl && !targetProject.repo) patch.repo = remoteUrl;
            if (preferredRunnerId && !targetProject.preferred_runner_id) {
              patch.preferred_runner_id = preferredRunnerId;
            }
            if (Object.keys(patch).length > 0 && typeof store.updateProject === 'function') {
              targetProject = await store.updateProject(targetProject.slug, patch);
              projectBySlug.set(targetProject.slug, targetProject);
            }
          }

          let provision = null;
          if (typeof store.createProjectProvision === 'function') {
            const provRes = await store.createProjectProvision({
              projectSlug: targetProject.slug,
              targetRunnerId: runnerId,
              action: 'map',
              githubVisibility: 'none',
              repoUrl: remoteUrl || targetProject.repo || '',
              localPath: resolvedLocalPath,
              defaultBranch: defaultBranch || targetProject.default_branch || 'main',
              requestedBy: authState?.username || 'user',
            });
            provision = provRes.provision;
            targetProject = provRes.project || targetProject;
          }

          hub?.emitGlobal('projects_updated', { project: targetProject, provision });
          if (provision) {
            hub?.emitGlobal('runner_updated', {
              provisionId: provision.id,
              project: targetProject.slug,
              runnerId,
            });
          }

          imported.push({
            project: targetProject,
            provision,
            runnerId,
            path: resolvedLocalPath,
            createdNew,
          });
        } catch (err) {
          errors.push({
            runnerId: raw?.runnerId || '',
            path: raw?.path || '',
            error: err?.message || 'Import failed',
          });
        }
      }

      const statusCode = imported.length > 0 ? 201 : errors.length > 0 ? 400 : 200;
      sendJson(res, statusCode, {
        ok: errors.length === 0 || imported.length > 0,
        count: imported.length,
        imported,
        skipped,
        errors,
      });
      return true;
    }

    return false;
  }

  return {
    handleRepoRoutes,
  };
}
