import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  QA_MANIFEST_REL_PATH,
  loadQaManifest,
  detectStarterManifest,
} from './manifest.js';
import {
  compileFunctionalityTree,
  matchDiffPathsToTreeModules,
} from './functionality-tree.js';
import {
  discoverRepoFunctionalitySeed,
  computeTreeCompleteness,
} from './tree-discovery.js';

/**
 * Host Runner QA Snapshot Collector & Change-Gated Syncer (FEAT-095).
 *
 * Responsibilities:
 * - Inspects mapped local repositories read-only (git HEAD SHA, `.handoff/qa.json`,
 *   compiled Living Functionality Tree, dangling codePaths, and starter adapter hint for unconfigured repos).
 * - Computes ancestor-checked per-module TIA diffs (`git merge-base --is-ancestor <baseSha> HEAD`
 *   before `git diff --name-only <baseSha>..HEAD`), grouping modules by unique effective baseSha
 *   to avoid N+1 git calls and degrading cleanly to `staleUnknownBase = true` on pruned/rebased SHAs.
 * - Change-gates uploads to `POST /api/runner/qa-snapshots` by `(headSha, manifestHash, baselineKey)`
 *   so the 20s runner heartbeat stays lean.
 */

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const MAX_CHANGED_PATHS_PER_MODULE = 100;

function runGitSafe(cwd, args, execFileSyncFn = execFileSync) {
  try {
    const out = execFileSyncFn('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, stdout: String(out || '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function hashFileSafe(filePath, fsImpl = fs) {
  try {
    const buf = fsImpl.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return '';
  }
}

function buildBaselineKey(baseline) {
  const lastQaSha = String(baseline?.last_qa_sha || '').trim();
  const modShas =
    baseline?.module_qa_shas && typeof baseline.module_qa_shas === 'object'
      ? baseline.module_qa_shas
      : {};
  const sortedEntries = Object.keys(modShas)
    .sort()
    .map((k) => `${k}=${String(modShas[k] || '').trim()}`);
  return `${lastQaSha}|${sortedEntries.join(',')}`;
}

/**
 * Collect a single project's read-only QA snapshot from its local git clone.
 * Never throws; degrades cleanly when git or `.handoff/qa.json` is missing or invalid.
 */
export function collectProjectQaSnapshot({
  slug,
  cwd,
  defaultBranch = 'main',
  baseline = null,
  fsImpl = fs,
  execFileSyncFn = execFileSync,
} = {}) {
  const cleanSlug = String(slug || '').trim();
  const resolvedDefaultBranch = String(defaultBranch || baseline?.default_branch || 'main').trim() || 'main';

  const headRes = cwd ? runGitSafe(cwd, ['rev-parse', 'HEAD'], execFileSyncFn) : { ok: false, stdout: '' };
  const headSha = headRes.ok ? headRes.stdout.trim() : '';

  const manifestAbsPath = cwd ? path.join(cwd, QA_MANIFEST_REL_PATH) : '';
  const loaded = cwd
    ? loadQaManifest(cwd, { checkFilesExist: false, fsImpl })
    : { ok: false, exists: false, errors: ['No local repository path.'] };
  const manifestPresent = Boolean(loaded?.exists);
  const manifestHash = manifestPresent && manifestAbsPath ? hashFileSafe(manifestAbsPath, fsImpl) : '';

  if (!manifestPresent) {
    let detectedAdapter = '';
    if (cwd && fsImpl.existsSync(cwd)) {
      try {
        const starter = detectStarterManifest(cwd, { fsImpl });
        detectedAdapter = String(starter?.runtime?.adapter || '').trim();
      } catch {
        detectedAdapter = '';
      }
    }
    return {
      projectSlug: cleanSlug,
      headSha,
      defaultBranch: resolvedDefaultBranch,
      manifestPresent: false,
      manifestValid: false,
      schemaVersion: 0,
      detectedAdapter,
      manifestErrors: [],
      danglingCodePaths: [],
      treeSnapshot: {},
      changedPathsByModule: {},
      staleUnknownBase: false,
      manifestHash: '',
    };
  }

  if (!loaded.ok || !loaded.manifest) {
    let detectedAdapter = '';
    if (cwd && fsImpl.existsSync(cwd)) {
      try {
        const starter = detectStarterManifest(cwd, { fsImpl });
        detectedAdapter = String(starter?.runtime?.adapter || '').trim();
      } catch {
        detectedAdapter = '';
      }
    }
    return {
      projectSlug: cleanSlug,
      headSha,
      defaultBranch: resolvedDefaultBranch,
      manifestPresent: true,
      manifestValid: false,
      schemaVersion: 0,
      detectedAdapter,
      manifestErrors: Array.isArray(loaded.errors) ? loaded.errors.slice(0, 30) : ['Invalid .handoff/qa.json'],
      danglingCodePaths: [],
      treeSnapshot: {},
      changedPathsByModule: {},
      staleUnknownBase: false,
      manifestHash,
    };
  }

  const manifest = loaded.manifest;
  const detectedAdapter = String(manifest.runtime?.adapter || '').trim();
  const compiled = compileFunctionalityTree(manifest, {
    repoRoot: cwd,
    verifyCodePaths: true,
    fsImpl,
  });

  let completeness = null;
  if (cwd && !compiled.synthesized) {
    try {
      const seed = discoverRepoFunctionalitySeed(cwd, { fsImpl });
      completeness = computeTreeCompleteness({
        repoRoot: cwd,
        tree: compiled,
        seed,
        fsImpl,
      });
    } catch {
      completeness = null;
    }
  }

  // Keep treeSnapshot lean (omit duplicate byNodeId map)
  const treeSnapshot = {
    schemaVersion: compiled.schemaVersion,
    synthesized: Boolean(compiled.synthesized),
    adapter: detectedAdapter,
    plugins: Array.isArray(manifest.plugins) ? [...manifest.plugins] : [],
    counts: compiled.counts,
    modules: compiled.modules,
    ...(Array.isArray(compiled.danglingTestRefs) && compiled.danglingTestRefs.length > 0
      ? { danglingTestRefs: compiled.danglingTestRefs.slice(0, 100) }
      : {}),
    ...(completeness ? { completeness } : {}),
  };

  // Ancestor-checked TIA diff grouped by unique effective baseSha (zero N+1 git spawns)
  const changedPathsByModule = {};
  let staleUnknownBase = false;

  const lastQaSha = String(baseline?.last_qa_sha || '').trim();
  const moduleQaShas =
    baseline?.module_qa_shas && typeof baseline.module_qa_shas === 'object'
      ? baseline.module_qa_shas
      : {};

  const modulesByBaseSha = new Map();
  for (const mod of compiled.modules || []) {
    changedPathsByModule[mod.id] = [];
    const effectiveBase = String(moduleQaShas[mod.id] || lastQaSha || '').trim();
    if (!effectiveBase) continue;
    if (!modulesByBaseSha.has(effectiveBase)) {
      modulesByBaseSha.set(effectiveBase, []);
    }
    modulesByBaseSha.get(effectiveBase).push(mod);
  }

  if (headSha && modulesByBaseSha.size > 0) {
    for (const [baseSha, groupMods] of modulesByBaseSha.entries()) {
      if (baseSha === headSha) {
        continue;
      }
      if (!SHA_RE.test(baseSha)) {
        staleUnknownBase = true;
        continue;
      }
      const ancestorCheck = runGitSafe(
        cwd,
        ['merge-base', '--is-ancestor', baseSha, 'HEAD'],
        execFileSyncFn
      );
      if (!ancestorCheck.ok) {
        staleUnknownBase = true;
        continue;
      }
      const diffRes = runGitSafe(
        cwd,
        ['diff', '--name-only', `${baseSha}..HEAD`],
        execFileSyncFn
      );
      if (!diffRes.ok) {
        staleUnknownBase = true;
        continue;
      }
      const diffPaths = diffRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const matched = matchDiffPathsToTreeModules({ modules: groupMods }, diffPaths);
      for (const mod of groupMods) {
        const hits = matched.changedPathsByModule[mod.id] || [];
        changedPathsByModule[mod.id] = hits.slice(0, MAX_CHANGED_PATHS_PER_MODULE);
      }
    }
  } else if (!headSha && modulesByBaseSha.size > 0) {
    staleUnknownBase = true;
  }

  return {
    projectSlug: cleanSlug,
    headSha,
    defaultBranch: resolvedDefaultBranch,
    manifestPresent: true,
    manifestValid: true,
    schemaVersion: Number(manifest.schemaVersion || 1),
    detectedAdapter,
    manifestErrors: [],
    danglingCodePaths: Array.isArray(compiled.danglingCodePaths)
      ? compiled.danglingCodePaths.slice(0, 100)
      : [],
    treeSnapshot,
    changedPathsByModule,
    staleUnknownBase,
    manifestHash,
  };
}

/**
 * Create a change-gated QA snapshot syncer bound to a runner's API client.
 */
export function createQaSnapshotSyncer({
  client,
  runnerId,
  getCwdByProject = () => ({}),
  getProjects = () => [],
  fsImpl = fs,
  execFileSyncFn = execFileSync,
  logger = console,
} = {}) {
  const lastSyncKeyByProject = new Map();

  async function sync({ projectSlugs = null, force = false } = {}) {
    const cwdByProject = getCwdByProject() || {};
    const projectList = Array.isArray(getProjects()) ? getProjects() : [];
    const projectMap = new Map(projectList.map((p) => [p.slug, p]));

    const targetSlugs = Array.isArray(projectSlugs) && projectSlugs.length > 0
      ? projectSlugs.map((s) => String(s || '').trim()).filter((s) => s && s !== 'general')
      : Object.keys(cwdByProject).filter((s) => s && s !== 'general');

    if (targetSlugs.length === 0) {
      return { ok: true, synced: 0, skipped: 0, snapshots: [] };
    }

    let baselinesBySlug = {};
    try {
      const baseRes = await client.request('/api/runner/qa-baselines');
      if (!baseRes || typeof baseRes.baselines !== 'object' || baseRes.baselines === null) {
        throw new Error('Invalid /api/runner/qa-baselines response payload.');
      }
      baselinesBySlug = baseRes.baselines;
    } catch (err) {
      // Never upload snapshots without authoritative baselines; doing so would
      // overwrite persisted changed_paths_by_module / stale_unknown_base with empty state.
      if (err?.status !== 404) {
        logger?.error?.(`[runner][qa-sync] Failed to fetch QA baselines: ${err?.message || String(err)}`);
      }
      return {
        ok: false,
        synced: 0,
        skipped: 0,
        error: err?.message || String(err),
        snapshots: [],
      };
    }

    const toUpload = [];
    const pendingKeys = new Map();
    let skipped = 0;

    for (const slug of targetSlugs) {
      const cwd = cwdByProject[slug];
      if (!cwd) continue;
      const proj = projectMap.get(slug) || null;
      const baseline = baselinesBySlug[slug] || null;
      const snap = collectProjectQaSnapshot({
        slug,
        cwd,
        defaultBranch: proj?.default_branch || baseline?.default_branch || 'main',
        baseline,
        fsImpl,
        execFileSyncFn,
      });

      const syncKey = `${snap.headSha}:${snap.manifestHash}:${buildBaselineKey(baseline)}`;
      if (!force && lastSyncKeyByProject.get(slug) === syncKey) {
        skipped += 1;
        continue;
      }

      const { manifestHash: _ignoredHash, ...uploadPayload } = snap;
      toUpload.push(uploadPayload);
      pendingKeys.set(slug, syncKey);
    }

    if (toUpload.length === 0) {
      return { ok: true, synced: 0, skipped, snapshots: [] };
    }

    try {
      await client.request('/api/runner/qa-snapshots', {
        method: 'POST',
        body: {
          runnerId,
          snapshots: toUpload,
        },
      });
      for (const [slug, key] of pendingKeys.entries()) {
        lastSyncKeyByProject.set(slug, key);
      }
      return { ok: true, synced: toUpload.length, skipped, snapshots: toUpload };
    } catch (err) {
      if (err?.status !== 404) {
        logger?.error?.(`[runner][qa-sync] Snapshot upload failed: ${err?.message || String(err)}`);
      }
      return { ok: false, synced: 0, skipped, error: err?.message || String(err), snapshots: [] };
    }
  }

  return {
    sync,
    resetCache: () => lastSyncKeyByProject.clear(),
  };
}
